import { ActivePlot, Point } from "../../shared/types.js";
import { PlotProgress } from "./plotter.js";

/**
 * The page-mm point the operator must line the pen up over to resume at
 * `nextIndex`: the last inked point before it — the END of the previous stroke,
 * or the START of the first stroke when resuming from 0. This mirrors the
 * resume-from-pin reference used by set-origin-at, so a resumed plot registers
 * with what's already on the paper.
 */
export function referencePointFor(baked: Point[][], nextIndex: number): Point | null {
  if (baked.length === 0) return null;
  if (nextIndex > 0) {
    const prev = baked[nextIndex - 1];
    if (prev && prev.length > 0) return prev[prev.length - 1];
  }
  const first = baked[Math.min(Math.max(nextIndex, 0), baked.length - 1)];
  return first && first.length > 0 ? first[0] : null;
}

/**
 * Fold a plot-progress event into the active-plot snapshot. Pure and
 * deterministic (the timestamp is passed in), so the transition is unit-testable
 * without hardware. Returns the next snapshot, or null when the plot reached a
 * terminal phase (done/cancelled) and the active plot should be cleared.
 *
 * `nextIndex` is the resume anchor — the first polyline not yet fully drawn:
 *   - while drawing polyline i → nextIndex = i (a crash mid-i re-draws i)
 *   - paused after polyline i completes → nextIndex = i + 1
 * `referencePoint` is recomputed from `nextIndex` so a resume always has an
 * exact page-mm alignment target without re-planning.
 */
export function advanceActivePlot(
  current: ActivePlot | null,
  p: PlotProgress,
  now: string,
): ActivePlot | null {
  if (p.phase === "done" || p.phase === "cancelled") return null;
  if (!current) return current;
  const next: ActivePlot = { ...current, updatedAt: now };
  switch (p.phase) {
    case "preparing":
    case "drawing":
      next.status = "drawing";
      next.nextIndex = p.polylineIndex;
      next.referencePoint = referencePointFor(current.baked, next.nextIndex);
      break;
    case "paused":
      next.status = "paused";
      next.nextIndex = Math.min(p.polylineIndex + 1, current.baked.length);
      next.referencePoint = referencePointFor(current.baked, next.nextIndex);
      break;
    case "error":
      next.status = "error";
      break;
  }
  return next;
}
