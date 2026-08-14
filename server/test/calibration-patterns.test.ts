import { describe, it, expect } from "vitest";

import { flattenSvg } from "../src/svg.js";
import { planPolylines, toMachineCoords } from "../src/plotter.js";
import { DEFAULT_PLOT_OPTIONS, PlotOptions } from "../../shared/types.js";
import type { Polyline } from "../src/svg.js";
import { PROTOCOLS, capturePlot } from "../src/testing/harness.js";
import { rerenderEbb, compareGeometry } from "../src/testing/rerender.js";
import { buildAccuracyProbe, buildDriftTrail } from "../../web/src/patterns.js";

// Software gate for the AxiDraw drift investigation.
//
// The two diagnostic patterns measure the machine, so before a single one is
// plotted this proves the HOST is not the thing being measured: what the EBB
// driver emits for these patterns must re-render back to the geometry the engine
// intended, and the draw order the measurement depends on must survive the whole
// pipeline. If both hold, any offset that shows up on paper is the machine.
//
// The order assertions are the load-bearing ones. Both patterns read out drift as
// the offset between a registration mark drawn FIRST and one drawn LAST at the
// same point. Reorder those two strokes and the pattern still looks right while
// measuring nothing, which is why the plot path forces optimization and reverse
// off whenever a calibration pattern is active.

const PAGE_W = 210;
const PAGE_H = 297;

// Same canonical settings as the capture harness: no flips, so machine
// coordinates equal page coordinates. Optimization and reverse are off, matching
// what the app now forces for a calibration plot.
const OPTS: PlotOptions = {
  ...DEFAULT_PLOT_OPTIONS,
  pageWidthMm: PAGE_W,
  pageHeightMm: PAGE_H,
  svgUnitsToMm: 1,
  flipX: false,
  flipY: false,
  swapXY: false,
  optimizePaths: false,
  reversePaths: false,
};

// The EBB rounds to whole motor steps (1/2032 inch, about 12µm), so a few µm of
// re-render deviation is expected. Same 50µm gate the card suite uses.
const FIDELITY_TOLERANCE_MM = 0.05;

const PATTERNS = [
  { name: "accuracy probe", build: buildAccuracyProbe },
  { name: "drift trail", build: buildDriftTrail },
];

const ebb = PROTOCOLS.find((p) => p.id === "ebb")!;

/** The geometry the engine intends to plot, in machine coordinates (mm). */
function expectedGeometry(polylines: Polyline[]): Polyline[] {
  return planPolylines({ polylines, viewBox: { x: 0, y: 0, width: 0, height: 0 } }, OPTS)
    .map((pl) => pl.map((p) => {
      const [x, y] = toMachineCoords(p.x, p.y, OPTS);
      return { x, y };
    }))
    .filter((pl) => pl.length >= 2);
}

/** Midpoint of a polyline's endpoints — where a registration stroke is centred. */
function centre(pl: Polyline): { x: number; y: number } {
  const a = pl[0];
  const b = pl[pl.length - 1];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

describe("AxiDraw diagnostic calibration patterns", () => {
  for (const pattern of PATTERNS) {
    describe(pattern.name, () => {
      it("emits a command stream that re-renders to the intended geometry", async () => {
        const svg = pattern.build(PAGE_W, PAGE_H);
        const { polylines } = await flattenSvg(svg, { mmPerUnit: 1 });
        const flat = { polylines, viewBox: { x: 0, y: 0, width: 0, height: 0 } };

        const { commands } = await capturePlot(ebb, flat, OPTS);
        const result = compareGeometry(expectedGeometry(polylines), rerenderEbb(commands), FIDELITY_TOLERANCE_MM);

        expect(result.countMismatch, `stroke count ${result.actualCount} ≠ expected ${result.expectedCount}`).toBe(false);
        expect(result.maxDeviation, `worst deviation ${result.maxDeviation.toFixed(4)}mm`).toBeLessThanOrEqual(
          FIDELITY_TOLERANCE_MM,
        );
      });

      it("plots the first and last registration marks at the same point", async () => {
        // Both patterns close with an "x" drawn over a "+" from the start of the
        // run, and the two marks share a centre — so the offset measured on paper
        // is the machine's drift and nothing else. Each mark is two crossing
        // strokes. The closing "x" is always the final pair; the opening "+" is
        // the first pair sharing its centre (the accuracy probe draws it first,
        // the drift trail draws its reference line and notches ahead of it).
        const svg = pattern.build(PAGE_W, PAGE_H);
        const { polylines } = await flattenSvg(svg, { mmPerUnit: 1 });
        const planned = expectedGeometry(polylines);

        expect(planned.length).toBeGreaterThan(8);
        const closing = [centre(planned[planned.length - 2]), centre(planned[planned.length - 1])];
        expect(dist(closing[0], closing[1])).toBeLessThan(0.01);

        const opening = planned.findIndex((pl, i) =>
          i + 1 < planned.length &&
          dist(centre(pl), closing[0]) < 0.01 &&
          dist(centre(planned[i + 1]), closing[0]) < 0.01);

        expect(opening, "no opening registration mark shares the closing mark's centre").toBeGreaterThanOrEqual(0);
        // Drawn early, while the machine is still on-position — otherwise it is
        // not a reference the rest of the run can be measured against.
        expect(opening).toBeLessThan(planned.length / 3);
      });
    });
  }

  it("keeps the registration marks first and last through the plot pipeline", async () => {
    // The guard that makes the measurement trustworthy: with optimization on,
    // the planner is free to reorder these strokes, and the app therefore forces
    // it off for calibration plots. This asserts the failure it prevents is real
    // — if optimization ever stops moving them, the guard can be revisited.
    const svg = buildAccuracyProbe(PAGE_W, PAGE_H);
    const { polylines } = await flattenSvg(svg, { mmPerUnit: 1 });
    const flat = { polylines, viewBox: { x: 0, y: 0, width: 0, height: 0 } };

    const asAuthored = planPolylines(flat, OPTS);
    const optimized = planPolylines(flat, { ...OPTS, optimizePaths: true });

    const lastAuthored = asAuthored[asAuthored.length - 1];
    const lastOptimized = optimized[optimized.length - 1];
    expect(dist(centre(lastAuthored), centre(lastOptimized))).toBeGreaterThan(0.01);
  });
});
