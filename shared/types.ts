// Single source of truth for the types and defaults that cross the
// server <-> web-client boundary. Both build targets import from here:
//   - the server via relative paths (e.g. "../../shared/types.js"), because
//     tsc emits the import as-is and resolves it at runtime;
//   - the web client via the "@shared/*" path alias (see vite.config.ts and
//     web/tsconfig.json), because Vite bundles it.
//
// Keep this file free of runtime dependencies — it is pure types plus one
// constant so it can be pulled into either bundle without side effects.

export interface PortInfo {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  productId?: string;
  vendorId?: string;
  /** True if some registered driver recognizes this port by VID/PID. */
  likelyPlotter?: boolean;
}

export interface PlotOptions {
  pageWidthMm: number;
  pageHeightMm: number;
  offsetXMm: number;
  offsetYMm: number;
  /** Scale from SVG user units to mm. */
  svgUnitsToMm: number;
  /** Pen-down drawing speed in mm/s. Converted to mm/min for G-code feed. */
  drawSpeedMmPerSec: number;
  /** Pen-up travel speed in mm/s. */
  travelSpeedMmPerSec: number;
  /** Delay after raising pen (ms). */
  penUpDelayMs: number;
  /** Delay after lowering pen (ms). */
  penDownDelayMs: number;
  /** Max segment length in mm. */
  maxSegmentMm: number;
  /** Pen "up" Z position (firmware units, 0–10). Smaller = more raised.
   *  DrawCore/iDraw only — the AxiDraw/EBB family lifts with a servo (see
   *  penUpPercent), so this field is ignored when an EBB driver is active. */
  penUpZ: number;
  /** Pen "down" Z position. Larger = more pressure. DrawCore/iDraw only. */
  penDownZ: number;
  /** Feed rate (mm/min) used when raising/lowering the pen. DrawCore/iDraw only. */
  penSpeedMmPerMin: number;
  /** Pen "up" servo height, 0–100% (0 = fully lowered, 100 = fully raised).
   *  AxiDraw/EBB family only — ignored when a DrawCore driver is active. */
  penUpPercent: number;
  /** Pen "down" servo height, 0–100%. AxiDraw/EBB family only. */
  penDownPercent: number;
  /** Invert X axis (toggle if +X in software moves pen LEFT on your plotter). */
  flipX: boolean;
  /** Invert Y axis (toggle if +Y moves pen UP on your plotter — fixes upside-down plots). */
  flipY: boolean;
  /** Swap X and Y (toggle if axes are rotated 90° in hardware). */
  swapXY: boolean;
  /** Reorder / reverse / merge polylines before plotting to cut pen-up travel. */
  optimizePaths: boolean;
  /** Play the entire plot back-to-front: reverse polyline order AND each polyline's direction. */
  reversePaths: boolean;
  /** Skip polylines before this index — used to "rewind" and resume mid-plot. */
  startPolylineIndex: number;
}

// Canonical defaults shared by server and client. These match the values the
// web UI has always shipped (flipX/flipY on, no settle delay), so this
// consolidation does not change the behavior users already experience. Both
// sides start from these and override only the fields the user has set.
export const DEFAULT_PLOT_OPTIONS: PlotOptions = {
  pageWidthMm: 210,
  pageHeightMm: 297,
  offsetXMm: 0,
  offsetYMm: 0,
  svgUnitsToMm: 1,
  drawSpeedMmPerSec: 40,
  travelSpeedMmPerSec: 80,
  penUpDelayMs: 0,
  penDownDelayMs: 0,
  maxSegmentMm: 1.5,
  penUpZ: 0,
  penDownZ: 5,
  penSpeedMmPerMin: 4000,
  // AxiDraw/EBB servo defaults mirror the stock AxiDraw values (up 60%, down
  // 30%); they only take effect when an EBB driver is connected.
  penUpPercent: 60,
  penDownPercent: 30,
  flipX: true,
  flipY: true,
  swapXY: false,
  optimizePaths: false,
  reversePaths: false,
  startPolylineIndex: 0,
};

export interface OptimizeStats {
  originalCount: number;
  optimizedCount: number;
  reversed: number;
  merged: number;
  /** Pen-up travel distance (sum of gaps between polylines). */
  originalTravel: number;
  optimizedTravel: number;
  /** Total draw distance (unchanged by optimization). */
  drawDistance: number;
}

// `driverId`/`driverName` identify the driver bound to the current (or most
// recently selected) port — e.g. "drawcore" / "ebb". The UI uses driverId to
// enable only the settings relevant to the connected machine (Z depth for
// DrawCore, servo height for the AxiDraw/EBB family).
export type WsEvent =
  | { type: "hello"; connected: boolean; path?: string | null; version?: string | null; driverId?: string; driverName?: string }
  | { type: "connection"; connected: boolean; path?: string; version?: string; driverId?: string; driverName?: string }
  // Out-of-band messages surfaced in the status area — e.g. an auto-connect
  // happened, or the origin was preserved/re-zeroed on (re)connect.
  | { type: "notice"; level: "info" | "warn"; message: string }
  | {
      type: "progress";
      phase: "preparing" | "drawing" | "paused" | "done" | "error" | "cancelled";
      polylineIndex: number;
      polylineCount: number;
      segmentIndex: number;
      segmentCount: number;
      message?: string;
    }
  | {
      type: "plot-start";
      polylines: { x: number; y: number }[][];
      startIndex: number;
    };

// ---------------------------------------------------------------------------
// Plotfiles (durable setups + active-plot state). See docs/tasks/47..52.
// These types are the on-disk contract shared by the OSS server's store module
// (server/src/store) and the sibling Electron app, so they live here with the
// rest of the cross-boundary types. Kept dependency-free; the matching runtime
// validators are in shared/schema.ts.
// ---------------------------------------------------------------------------

/** A 2-D point in page millimetres. Structurally identical to svg.ts's Point. */
export type Point = { x: number; y: number };

/**
 * Version stamped into every plotfile and the state file. Bump when the on-disk
 * shape changes so a future load can migrate rather than mis-parse.
 */
export const PLOTFILE_FORMAT_VERSION = 1;

/**
 * A saved plot "document": the source SVG, the settings, and the baked page-mm
 * instruction list derived from them. Self-contained, so a single setup file is
 * also the unit of export/share. `baked` is the output of `planPolylines` —
 * transform → optimize → reverse → clamp, matching what the plot loop draws
 * (subdivision is applied per-segment at plot time and is deliberately not
 * baked in). `contentHash` is a stable hash over `svg + options` used to skip
 * re-baking when nothing relevant changed.
 */
export interface PlotSetup {
  formatVersion: number;
  id: string;
  name: string;
  sourceFilename: string;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
  svg: string;
  options: PlotOptions;
  baked: Point[][];
  contentHash: string;
}

/** Lightweight setup listing (no svg/baked payload) for a browser UI. */
export interface PlotSetupSummary {
  id: string;
  name: string;
  sourceFilename: string;
  createdAt: string;
  updatedAt: string;
  /** Number of baked polylines (strokes) — cheap to surface, useful in a list. */
  polylineCount: number;
  /** Page dimensions so a thumbnail can set its viewBox without fetching baked. */
  pageWidthMm: number;
  pageHeightMm: number;
}

export type ActivePlotStatus = "drawing" | "paused" | "done" | "cancelled" | "error";

/**
 * The single plot the server is currently driving (or last drove). It snapshots
 * the setup's `options` + `baked` at run-start, so editing or deleting the
 * underlying setup can never shift stroke indices under a plot in flight. The
 * in-memory copy is the source of truth; this shape is what gets persisted to
 * state.json as the durable backup that survives a process restart/crash.
 */
export interface ActivePlot {
  setupId: string;
  options: PlotOptions;
  baked: Point[][];
  status: ActivePlotStatus;
  /** Index of the next polyline to draw — the resume anchor. */
  nextIndex: number;
  /** Page-mm point the pen should be re-aligned over to resume, or null. */
  referencePoint: Point | null;
  startedAt: string;
  updatedAt: string;
}

/** Contents of the singleton state.json. */
export interface ActivePlotState {
  formatVersion: number;
  activePlot: ActivePlot | null;
}
