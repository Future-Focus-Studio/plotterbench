import { PlotterDriver } from "./drivers/types.js";
import { FlattenResult, Point, Polyline } from "./svg.js";
import { optimizePolylines, OptimizeStats } from "./optimize.js";
import { DEFAULT_PLOT_OPTIONS, PlotOptions } from "../../shared/types.js";

// `PlotOptions` and `DEFAULT_PLOT_OPTIONS` are defined once in shared/types.ts.
// Re-export them so existing importers (index.ts, etc.) keep working.
export { DEFAULT_PLOT_OPTIONS };
export type { PlotOptions };

// The pure geometry helpers below (toMachineCoords, transformPolylines,
// clampToPage, subdivide) are exported for unit testing (plotter.test.ts).
export function toMachineCoords(xMm: number, yMm: number, opts: PlotOptions): [number, number] {
  let x = opts.flipX ? -xMm : xMm;
  let y = opts.flipY ? -yMm : yMm;
  if (opts.swapXY) [x, y] = [y, x];
  return [x, y];
}

export interface PlotProgress {
  phase: "preparing" | "drawing" | "paused" | "done" | "error" | "cancelled";
  polylineIndex: number;
  polylineCount: number;
  segmentIndex: number;
  segmentCount: number;
  message?: string;
}

type ProgressCb = (p: PlotProgress) => void;
type StartCb = (polylines: Polyline[], startIndex: number) => void;

export function transformPolylines(polylines: Polyline[], opts: PlotOptions): Polyline[] {
  const s = opts.svgUnitsToMm;
  const dx = opts.offsetXMm;
  const dy = opts.offsetYMm;
  return polylines.map((pl) => pl.map((p) => ({ x: p.x * s + dx, y: p.y * s + dy })));
}

export function clampToPage(p: Point, opts: PlotOptions): Point {
  return {
    x: Math.max(0, Math.min(opts.pageWidthMm, p.x)),
    y: Math.max(0, Math.min(opts.pageHeightMm, p.y)),
  };
}

/**
 * Compute the page-mm polylines the plotter would draw for `flat` under `opts`,
 * applying the same transform → optimize → reverse → clamp pipeline as the live
 * plot, but without sending any motion to the device. Used to preview the
 * instruction list before clicking Plot.
 */
export function planPolylines(flat: FlattenResult, opts: PlotOptions): Polyline[] {
  let polylines = transformPolylines(flat.polylines, opts);
  if (opts.optimizePaths) polylines = optimizePolylines(polylines).polylines;
  if (opts.reversePaths) polylines = polylines.map((pl) => [...pl].reverse()).reverse();
  return polylines.map((pl) => pl.map((p) => clampToPage(p, opts)));
}

export function subdivide(a: Point, b: Point, maxLen: number): Point[] {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy);
  if (d <= maxLen) return [b];
  const n = Math.ceil(d / maxLen);
  const out: Point[] = [];
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    out.push({ x: a.x + dx * t, y: a.y + dy * t });
  }
  return out;
}

export class Plotter {
  private cancelling = false;
  private pausing = false;
  private paused = false;
  private resumeResolve: (() => void) | null = null;
  private running = false;
  private currentXmm = 0;
  private currentYmm = 0;
  private currentFeedMmPerMin: number | null = null;

  constructor(private device: PlotterDriver) {}

  isRunning() { return this.running; }
  isPaused() { return this.paused; }

  cancel() {
    if (this.running) {
      this.cancelling = true;
      // If paused, unblock the wait so the cancel is processed immediately.
      if (this.paused) {
        this.paused = false;
        this.resumeResolve?.();
        this.resumeResolve = null;
      }
    }
  }

  pause() {
    if (this.running && !this.paused) this.pausing = true;
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.pausing = false;
    this.resumeResolve?.();
    this.resumeResolve = null;
  }

  // `opts` is deliberately required on penUp/penDown/home. These three used to
  // default to DEFAULT_PLOT_OPTIONS, which meant a caller that forgot to pass
  // the operator's settings silently ran the machine on stock values — the pen
  // lifted to the wrong servo height and travel ran at the default speed.
  async penUp(opts: PlotOptions) {
    // Pass the whole options object; the driver reads the fields its hardware
    // uses (Z depth for DrawCore, servo height for the AxiDraw/EBB family).
    await this.device.penUp(opts);
    this.currentFeedMmPerMin = opts.penSpeedMmPerMin;
    if (opts.penUpDelayMs > 0) await this.device.dwellSeconds(opts.penUpDelayMs / 1000);
  }

  async penDown(opts: PlotOptions) {
    await this.device.penDown(opts);
    this.currentFeedMmPerMin = opts.penSpeedMmPerMin;
    if (opts.penDownDelayMs > 0) await this.device.dwellSeconds(opts.penDownDelayMs / 1000);
  }

  async home(opts: PlotOptions) {
    await this.penUp(opts);
    await this.setFeed(opts.travelSpeedMmPerSec * 60);
    // Homing is a standalone travel too: at rest at both ends, and historically
    // the move that stalled the machine outright.
    await this.moveToPage(0, 0, opts, "ramped");
  }

  private async moveToPage(
    xMm: number,
    yMm: number,
    opts: PlotOptions,
    profile: "continuous" | "ramped" = "continuous",
  ) {
    const [mx, my] = toMachineCoords(xMm, yMm, opts);
    await this.device.moveTo(mx, my, undefined, profile);
    this.currentXmm = xMm;
    this.currentYmm = yMm;
  }

  async sleep() {
    await this.device.sleep();
  }

  /** Zero the plotter's coordinate system at its current physical position. */
  async zeroHere() {
    await this.device.setAbsoluteMode();
    await this.device.zeroPosition();
    this.currentXmm = 0;
    this.currentYmm = 0;
    this.currentFeedMmPerMin = null;
  }

  /**
   * Declare the pen to be physically at page coordinate (xMm, yMm) — the resume
   * primitive. Parallels zeroHere but re-establishes the frame at an arbitrary
   * point instead of the origin: the caller has lined the pen up over (xMm, yMm)
   * by eye, and we tell the device its current position is that page point (in
   * machine coordinates, mirroring how moveToPage maps page → machine). A
   * subsequent moveToPage(xMm, yMm) is then a no-op, so a plot can continue from
   * this stroke without homing or re-zeroing. Moves nothing.
   */
  async setPositionHere(xMm: number, yMm: number, opts: PlotOptions) {
    await this.device.setAbsoluteMode();
    const [mx, my] = toMachineCoords(xMm, yMm, opts);
    await this.device.setPosition(mx, my);
    this.currentXmm = xMm;
    this.currentYmm = yMm;
    this.currentFeedMmPerMin = null;
  }

  /**
   * Draw `baked` — page-mm polylines already run through the planPolylines
   * pipeline (transform → optimize → reverse → clamp). The caller owns planning
   * and, for a real plot, snapshots this exact `baked` into the durable
   * active-plot state, so the plot draws precisely the instruction list it was
   * handed — no re-planning here. Per-segment subdivision by maxSegmentMm is
   * still applied in the loop below.
   */
  async plot(baked: Polyline[], opts: PlotOptions, onProgress?: ProgressCb, onStart?: StartCb): Promise<void> {
    if (this.running) throw new Error("Plot already in progress");
    this.running = true;
    this.cancelling = false;
    try {
      const polylines = baked;
      const count = polylines.length;
      const startIndex = Math.max(0, Math.min(opts.startPolylineIndex | 0, count));

      // `baked` is already clamped by planPolylines, so it can be broadcast as-is.
      onStart?.(polylines, startIndex);

      onProgress?.({
        phase: "preparing",
        polylineIndex: startIndex,
        polylineCount: count,
        segmentIndex: 0,
        segmentCount: 0,
      });

      // Ensure absolute mode and start with pen up.
      await this.device.setAbsoluteMode();
      await this.penUp(opts);

      for (let i = startIndex; i < polylines.length; i++) {
        if (this.cancelling) break;
        const pl = polylines[i];
        if (pl.length < 2) continue;

        const start = clampToPage(pl[0], opts);
        await this.setFeed(opts.travelSpeedMmPerSec * 60);
        // A travel stands alone: the pen is up, the carriage is at rest, and it
        // comes to rest again before the pen drops. Drivers without firmware
        // acceleration planning need to ramp it, or they lose steps getting up
        // to travel speed. Drawn segments below stay continuous — the engine has
        // already subdivided them and they flow into one another.
        await this.moveToPage(start.x, start.y, opts, "ramped");

        await this.penDown(opts);
        await this.setFeed(opts.drawSpeedMmPerSec * 60);

        let prev = start;
        const segCount = pl.length - 1;
        for (let j = 1; j < pl.length; j++) {
          if (this.cancelling) break;
          const target = clampToPage(pl[j], opts);
          const sub = subdivide(prev, target, opts.maxSegmentMm);
          for (const s of sub) {
            await this.moveToPage(s.x, s.y, opts);
          }
          prev = target;
          onProgress?.({
            phase: "drawing",
            polylineIndex: i,
            polylineCount: count,
            segmentIndex: j,
            segmentCount: segCount,
          });
        }

        await this.penUp(opts);

        if (this.pausing && !this.cancelling) {
          this.pausing = false;
          this.paused = true;
          onProgress?.({
            phase: "paused",
            polylineIndex: i,
            polylineCount: count,
            segmentIndex: 0,
            segmentCount: segCount,
          });
          await new Promise<void>((resolve) => { this.resumeResolve = resolve; });
          if (this.cancelling) break;
        }
      }

      if (this.cancelling) {
        await this.penUp(opts);
        onProgress?.({
          phase: "cancelled",
          polylineIndex: startIndex,
          polylineCount: count,
          segmentIndex: 0,
          segmentCount: 0,
        });
        return;
      }

      await this.home(opts);
      onProgress?.({
        phase: "done",
        polylineIndex: count,
        polylineCount: count,
        segmentIndex: 0,
        segmentCount: 0,
      });
    } catch (err) {
      onProgress?.({
        phase: "error",
        polylineIndex: 0,
        polylineCount: 0,
        segmentIndex: 0,
        segmentCount: 0,
        message: (err as Error).message,
      });
      throw err;
    } finally {
      this.running = false;
      this.cancelling = false;
      this.pausing = false;
      this.paused = false;
      this.resumeResolve = null;
    }
  }

  private async setFeed(feedMmPerMin: number) {
    if (this.currentFeedMmPerMin === feedMmPerMin) return;
    await this.device.setFeed(feedMmPerMin);
    this.currentFeedMmPerMin = feedMmPerMin;
  }
}
