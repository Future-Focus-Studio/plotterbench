import { describe, it, expect } from "vitest";
import { advanceActivePlot, referencePointFor } from "../src/active-plot.js";
import { ActivePlot, DEFAULT_PLOT_OPTIONS, PlotProgress } from "@shared/types.js";

const NOW = "2026-07-13T12:00:00.000Z";

function base(): ActivePlot {
  return {
    projectId: "s1",
    options: DEFAULT_PLOT_OPTIONS,
    baked: [
      [{ x: 0, y: 0 }, { x: 1, y: 0 }],
      [{ x: 2, y: 0 }, { x: 3, y: 0 }],
      [{ x: 4, y: 0 }, { x: 5, y: 0 }],
    ],
    status: "drawing",
    nextIndex: 0,
    referencePoint: null,
    startedAt: NOW,
    updatedAt: NOW,
  };
}

function progress(phase: PlotProgress["phase"], polylineIndex = 0): PlotProgress {
  return { phase, polylineIndex, polylineCount: 3, segmentIndex: 0, segmentCount: 1 };
}

describe("advanceActivePlot", () => {
  it("tracks the in-progress polyline while drawing", () => {
    const next = advanceActivePlot(base(), progress("drawing", 1), NOW);
    expect(next).not.toBeNull();
    expect(next!.status).toBe("drawing");
    expect(next!.nextIndex).toBe(1);
    expect(next!.updatedAt).toBe(NOW);
  });

  it("resumes from the NEXT polyline when paused (i completed → i+1)", () => {
    const next = advanceActivePlot(base(), progress("paused", 1), NOW);
    expect(next!.status).toBe("paused");
    expect(next!.nextIndex).toBe(2);
    // referencePoint = end of the just-completed stroke (baked[1] last point).
    expect(next!.referencePoint).toEqual({ x: 3, y: 0 });
  });

  it("sets referencePoint to the start of stroke 0 while drawing the first", () => {
    const next = advanceActivePlot(base(), progress("drawing", 0), NOW);
    expect(next!.referencePoint).toEqual({ x: 0, y: 0 });
  });

  it("clamps the paused resume index to the polyline count", () => {
    const next = advanceActivePlot(base(), progress("paused", 2), NOW);
    expect(next!.nextIndex).toBe(3); // min(2+1, 3)
  });

  it("clears the active plot on done", () => {
    expect(advanceActivePlot(base(), progress("done", 3), NOW)).toBeNull();
  });

  it("clears the active plot on cancelled", () => {
    expect(advanceActivePlot(base(), progress("cancelled", 0), NOW)).toBeNull();
  });

  it("marks error but keeps the snapshot", () => {
    const next = advanceActivePlot(base(), progress("error", 0), NOW);
    expect(next).not.toBeNull();
    expect(next!.status).toBe("error");
  });

  it("does not mutate the input snapshot", () => {
    const cur = base();
    advanceActivePlot(cur, progress("paused", 1), NOW);
    expect(cur.status).toBe("drawing");
    expect(cur.nextIndex).toBe(0);
  });

  it("stays null when there is no active plot", () => {
    expect(advanceActivePlot(null, progress("drawing", 0), NOW)).toBeNull();
  });
});

describe("referencePointFor", () => {
  const baked = [
    [{ x: 0, y: 0 }, { x: 1, y: 0 }],
    [{ x: 2, y: 0 }, { x: 3, y: 0 }],
  ];
  it("uses the end of the previous stroke for nextIndex > 0", () => {
    expect(referencePointFor(baked, 1)).toEqual({ x: 1, y: 0 }); // end of stroke 0
    expect(referencePointFor(baked, 2)).toEqual({ x: 3, y: 0 }); // end of stroke 1
  });
  it("uses the start of the first stroke for nextIndex 0", () => {
    expect(referencePointFor(baked, 0)).toEqual({ x: 0, y: 0 });
  });
  it("returns null for empty geometry", () => {
    expect(referencePointFor([], 0)).toBeNull();
  });
});
