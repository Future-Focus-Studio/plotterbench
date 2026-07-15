import { describe, it, expect } from "vitest";
import { DrawCoreDriver } from "../src/drivers/drawcore.js";
import { EBBDriver, STEP_SCALE } from "../src/drivers/ebb.js";
import { Plotter, planPolylines, toMachineCoords } from "../src/plotter.js";
import { attachCapture } from "../src/testing/virtual-device.js";
import { DEFAULT_PLOT_OPTIONS, PlotOptions } from "../../shared/types.js";

// setPosition / setPositionHere: the resume-from-pin primitive (task 41). It
// re-establishes the coordinate frame at an operator-placed pen position without
// moving the carriage, so a plot can continue mid-drawing from a chosen stroke.

const opts = (o: Partial<PlotOptions> = {}): PlotOptions => ({ ...DEFAULT_PLOT_OPTIONS, ...o });

const DRAWCORE_FW = { version: "DrawCore V2.17 (Uunatek)" };
const EBB_FW = { version: "EBB Firmware Version 3.0.1" };

describe("DrawCore.setPosition", () => {
  it("emits a G92 offset to the given machine coordinate", async () => {
    const d = new DrawCoreDriver();
    const cap = attachCapture(d, DRAWCORE_FW);
    await d.open("virtual");
    await d.setPosition(12.5, -30);
    await d.close();
    expect(cap.commands).toContain("G92 X12.500 Y-30.000");
  });
});

describe("EBB.setPosition", () => {
  it("resets host tracking without any wire command", async () => {
    const d = new EBBDriver();
    const cap = attachCapture(d, EBB_FW);
    await d.open("virtual");
    const before = cap.commands.length;
    await d.setPosition(10, 10);
    expect(cap.commands.length).toBe(before); // host-side only; nothing sent
    await d.close();
  });

  it("makes a move back to the declared point a no-op, and moves relatively from it", async () => {
    const d = new EBBDriver();
    const cap = attachCapture(d, EBB_FW);
    await d.open("virtual");
    await d.setPosition(50, 20);

    const before = cap.commands.length;
    await d.moveTo(50, 20); // same point → zero step delta → no SM emitted
    expect(cap.commands.length).toBe(before);

    // +1 inch in X from the declared point turns both H-bot motors by STEP_SCALE.
    await d.moveTo(50 + 25.4, 20);
    const sm = cap.commands[cap.commands.length - 1];
    expect(sm).toMatch(new RegExp(`^SM,\\d+,${STEP_SCALE},${STEP_SCALE}$`));
    await d.close();
  });
});

describe("Plotter.setPositionHere", () => {
  it("declares the pen position in machine coordinates (applies axis flips)", async () => {
    const d = new DrawCoreDriver();
    const cap = attachCapture(d, DRAWCORE_FW);
    await d.open("virtual");
    const p = new Plotter(d);
    // page (10, 20) → machine (-10, -20) under flipX/flipY.
    await p.setPositionHere(10, 20, opts({ flipX: true, flipY: true, swapXY: false }));
    await d.close();
    expect(cap.commands).toContain("G90"); // absolute mode first
    expect(cap.commands).toContain("G92 X-10.000 Y-20.000");
  });

  it("passes coordinates straight through when no flips are set", async () => {
    const d = new DrawCoreDriver();
    const cap = attachCapture(d, DRAWCORE_FW);
    await d.open("virtual");
    const p = new Plotter(d);
    await p.setPositionHere(10, 20, opts({ flipX: false, flipY: false, swapXY: false }));
    await d.close();
    expect(cap.commands).toContain("G92 X10.000 Y20.000");
  });
});

// End-to-end: prove the resume mechanic composes. The server recomputes the END
// of segment N-1 (the last inked point, where the operator lines the pen up) with
// the SAME planPolylines pipeline the plot loop uses, declares the pen there, then
// plots from N. The plot's first move is the pen-up travel to N's start, so the
// resumed strokes must land in the exact same machine frame as a full plot — no
// global offset — which is the whole point.
describe("resume-from-pin (setPositionHere + plot(startPolylineIndex))", () => {
  const drawTargets = (cmds: string[]): string[] => {
    const out: string[] = [];
    for (const c of cmds) {
      const m = c.match(/G90 G1 X(-?\d+\.\d+) Y(-?\d+\.\d+)/);
      if (m) out.push(`${m[1]},${m[2]}`);
    }
    return out;
  };

  it("resumed strokes register with the full plot's frame (no offset)", async () => {
    const flat = {
      // First stroke starts at (5,5) — distinct from the origin so the "skipped
      // stroke isn't redrawn" check below doesn't collide with home()'s return to (0,0).
      polylines: [
        [{ x: 5, y: 5 }, { x: 15, y: 5 }],
        [{ x: 25, y: 20 }, { x: 35, y: 20 }],
        [{ x: 45, y: 35 }, { x: 55, y: 35 }],
      ],
      viewBox: { x: 0, y: 0, width: 100, height: 100 },
    };
    const o = opts({ flipX: false, flipY: false, svgUnitsToMm: 1, offsetXMm: 0, offsetYMm: 0 });
    const N = 1;
    const planned = planPolylines(flat, o);
    const start = planned[N][0];
    // The operator lines the pen up over the END of the previous segment (N-1).
    const prevEnd = planned[N - 1][planned[N - 1].length - 1];

    // Full plot from the origin.
    const dFull = new DrawCoreDriver();
    const capFull = attachCapture(dFull, DRAWCORE_FW);
    await dFull.open("virtual");
    await new Plotter(dFull).plot(planned, o);
    await dFull.close();

    // Resume from N after declaring the pen at segment N-1's end.
    const dRes = new DrawCoreDriver();
    const capRes = attachCapture(dRes, DRAWCORE_FW);
    await dRes.open("virtual");
    const pRes = new Plotter(dRes);
    await pRes.setPositionHere(prevEnd.x, prevEnd.y, o);
    await pRes.plot(planned, { ...o, startPolylineIndex: N });
    await dRes.close();

    const full = drawTargets(capFull.commands);
    const res = drawTargets(capRes.commands);
    // Every coordinate the resumed plot draws also appears in the full plot: same
    // absolute frame, no accumulated offset from resuming.
    for (const c of res) expect(full).toContain(c);
    // And it actually visits segment N's start coordinate.
    const [mx, my] = toMachineCoords(start.x, start.y, o);
    expect(res).toContain(`${mx.toFixed(3)},${my.toFixed(3)}`);
    // It must NOT redraw the skipped first stroke's start.
    const skipped = toMachineCoords(planPolylines(flat, o)[0][0].x, planPolylines(flat, o)[0][0].y, o);
    expect(res).not.toContain(`${skipped[0].toFixed(3)},${skipped[1].toFixed(3)}`);
  });
});
