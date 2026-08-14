import { describe, it, expect } from "vitest";
import { EBBDriver } from "../src/drivers/ebb.js";
import { DrawCoreDriver } from "../src/drivers/drawcore.js";
import { Plotter } from "../src/plotter.js";
import { attachCapture } from "../src/testing/virtual-device.js";
import { DEFAULT_PLOT_OPTIONS, PlotOptions } from "../../shared/types.js";

// "Go to origin" (POST /api/home → Plotter.home) lifts the pen and travels, so
// it must run on the operator's settings. It used to take no options and fall
// back to DEFAULT_PLOT_OPTIONS, which on an AxiDraw lifted the servo to the
// default 60 % instead of the configured height and commanded the default
// 80 mm/s travel — a speed the un-ramped EBB driver cannot start from a
// standstill, so the carriage never reached the origin.

const DRAWCORE_FW = { version: "DrawCore V2.17 (Uunatek)" };
const EBB_FW = { version: "EBB Firmware Version 3.0.1" };

const opts = (o: Partial<PlotOptions> = {}): PlotOptions => ({ ...DEFAULT_PLOT_OPTIONS, ...o });

// Deliberately unlike the defaults on every field homing touches.
const operatorOpts = opts({
  penUpPercent: 95,
  penDownPercent: 20,
  travelSpeedMmPerSec: 25,
  penSpeedMmPerMin: 1200,
});

describe("Plotter.home on an EBB", () => {
  it("lifts the pen to the operator's servo height, not the default", async () => {
    const d = new EBBDriver();
    const cap = attachCapture(d, EBB_FW);
    await d.open("virtual");
    const p = new Plotter(d);
    await p.zeroHere();
    await p.home(operatorOpts);
    await d.close();

    // SC,4 carries the pen-up servo target. 95 % and 60 % map to different units.
    const upTargets = cap.commands.filter((c) => c.startsWith("SC,4,"));
    expect(upTargets.length).toBeGreaterThan(0);

    const defaultRun = new EBBDriver();
    const defaultCap = attachCapture(defaultRun, EBB_FW);
    await defaultRun.open("virtual");
    const dp = new Plotter(defaultRun);
    await dp.zeroHere();
    await dp.home(opts());
    await defaultRun.close();

    const defaultTargets = defaultCap.commands.filter((c) => c.startsWith("SC,4,"));
    expect(upTargets).not.toEqual(defaultTargets);
  });

  it("travels to the origin at the operator's travel speed", async () => {
    const d = new EBBDriver();
    const cap = attachCapture(d, EBB_FW);
    await d.open("virtual");
    const p = new Plotter(d);
    await p.zeroHere();
    // Put the carriage 100 mm from the origin, then home from there.
    await p.setPositionHere(100, 0, opts({ flipX: false, flipY: false }));
    const before = cap.commands.length;
    await p.home(opts({ ...operatorOpts, flipX: false, flipY: false }));
    await d.close();

    const moves = cap.commands
      .slice(before)
      .filter((c) => c.startsWith("SM,"))
      .map((c) => c.split(",").map(Number).slice(1))
      .filter(([, m1, m2]) => m1 !== 0 || m2 !== 0);

    // Homing is a standalone travel, so it ramps: it is emitted as several SM
    // segments (accelerate, cruise, decelerate), not one constant-velocity move.
    expect(moves.length).toBeGreaterThan(1);

    // 100 mm back along +X: every segment turns both motors by the same signed
    // amount, and every segment travels in the same direction.
    for (const [, m1, m2] of moves) {
      expect(m1).toBe(m2);
      expect(m1).toBeLessThan(0);
    }

    // The ramp changes how the distance is delivered, not how far it goes.
    const totalM1 = moves.reduce((sum, [, m1]) => sum + m1, 0);
    expect(totalM1).toBe(-100 * (2032 / 25.4));

    // 100 mm at 25 mm/s is 4 s. At the default 80 mm/s it would be 1.25 s. The
    // ramp only adds time, because its stages run slower than the cruise.
    const totalMs = moves.reduce((sum, [ms]) => sum + ms, 0);
    expect(totalMs).toBeGreaterThan(3_500);
    expect(totalMs).toBeLessThan(6_000);

    // No segment may exceed the operator's speed. Steps are 1/80 mm each.
    for (const [ms, m1] of moves) {
      const mmPerSec = (Math.abs(m1) / (2032 / 25.4)) / (ms / 1000);
      expect(mmPerSec).toBeLessThanOrEqual(25 + 0.5);
    }
  });
});

describe("Plotter.home on a DrawCore", () => {
  it("travels to the origin at the operator's travel speed", async () => {
    const d = new DrawCoreDriver();
    const cap = attachCapture(d, DRAWCORE_FW);
    await d.open("virtual");
    const p = new Plotter(d);
    await p.zeroHere();
    await p.home(operatorOpts);
    await d.close();

    // 25 mm/s = 1500 mm/min, versus the default 80 mm/s = 4800 mm/min.
    expect(cap.commands).toContain("G1 F1500");
    expect(cap.commands).toContain("G90 G1 X0.000 Y0.000");
  });
});
