import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import InstructionList from "./InstructionList.js";
import Modal from "./Modal.js";
import NumberInput from "./NumberInput.js";
import PageCanvas from "./PageCanvas.js";
import SetupsBrowser from "./SetupsPanel.js";
import SvgTree, { applyLayerColors, buildSvgTree, filterSvgByHidden, SvgTreeNode } from "./SvgTree.js";
import { api, openWs, OptimizeStats, PlotOptions, PlotSetup, PlotSetupSummary, PortInfo, WsEvent } from "./api.js";
import { DEFAULT_PLOT_OPTIONS } from "@shared/types.js";
import { lengthToMm } from "@shared/svg-units.js";

type ConnectionState = {
  connected: boolean;
  path?: string;
  version?: string;
  /** Active driver id, e.g. "drawcore" or "ebb". Drives which pen settings are
   *  relevant (Z depth vs. servo height). */
  driverId?: string;
  driverName?: string;
};

type ProgressState = Extract<WsEvent, { type: "progress" }> | null;

const inToMm = (n: number) => n * 25.4;
const mmToIn = (n: number) => n / 25.4;

// ---- Persistence ----
const SETTINGS_KEY = "plotterbench-settings";

interface SavedSettings {
  selectedPort: string;
  pageW: number;
  pageH: number;
  pageBackground: string;
  parsed: ParsedSvg | null;
  fileName: string;
  widthMm: number;
  heightMm: number;
  lockCenter: boolean;
  offsetX: number;
  offsetY: number;
  drawSpeed: number;
  travelSpeed: number;
  penDownDelayMs: number;
  penUpDelayMs: number;
  penUpZ: number;
  penDownZ: number;
  penSpeedMmPerMin: number;
  penUpPercent: number;
  penDownPercent: number;
  flipX: boolean;
  flipY: boolean;
  swapXY: boolean;
  optimizePaths: boolean;
  reversePaths: boolean;
  previewThinLines: boolean;
  /** Active calibration pattern: "none" (show the loaded SVG) or a pattern id
   *  like "corners". Add more pattern ids here as they're implemented. */
  testPattern: string;
  hiddenKeys: string[];
  layerLabels: Record<string, string>;
  layerColors: Record<string, string>;
}

const DEFAULTS: SavedSettings = {
  selectedPort: "",
  pageW: inToMm(11),
  pageH: inToMm(8.5),
  pageBackground: "#ffffff",
  parsed: null,
  fileName: "",
  widthMm: 100,
  heightMm: 100,
  lockCenter: false,
  offsetX: 10,
  offsetY: 10,
  drawSpeed: 40,
  travelSpeed: 80,
  penDownDelayMs: 0,
  penUpDelayMs: 0,
  penUpZ: 0,
  penDownZ: 5,
  penSpeedMmPerMin: 4000,
  penUpPercent: 60,
  penDownPercent: 30,
  flipX: true,
  flipY: true,
  swapXY: false,
  optimizePaths: false,
  reversePaths: false,
  previewThinLines: true,
  testPattern: "none",
  hiddenKeys: [],
  layerLabels: {},
  layerColors: {},
};

// SVGs larger than this aren't persisted to localStorage or inlined as a
// thumbnail data URL: a multi-megabyte SVG (e.g. 100k+ dithered <line>s) blows
// the ~5MB localStorage quota and re-freezes the UI on every refresh when
// restored. Such files are simply re-loaded by hand instead.
const MAX_INLINE_SVG_BYTES = 1_500_000;

function loadSettings(): SavedSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULTS;
    const saved: SavedSettings = { ...DEFAULTS, ...JSON.parse(raw) };
    // Drop an oversized restored SVG so it doesn't re-freeze the app on load.
    if (saved.parsed && saved.parsed.text.length > MAX_INLINE_SVG_BYTES) {
      saved.parsed = null;
      saved.fileName = "";
    }
    return saved;
  } catch { return DEFAULTS; }
}

/** A setter argument: a new value, or an updater of the previous value. */
type SetArg<T> = T | ((prev: T) => T);
type SetSetting = <K extends keyof SavedSettings>(key: K, value: SetArg<SavedSettings[K]>) => void;

/**
 * Single source of truth for all persisted settings. Holds the whole
 * `SavedSettings` object as one state and persists it with one debounced
 * effect, so there is no hand-maintained persistence literal or dependency
 * array to keep in sync (the old source of silent persistence bugs).
 */
function useSettings(): [SavedSettings, SetSetting] {
  const [settings, setSettings] = useState<SavedSettings>(loadSettings);

  useEffect(() => {
    const t = setTimeout(() => {
      try {
        // Don't persist an oversized SVG — it overflows the quota (which would
        // throw and drop ALL settings) and slows refresh. Save it minus `parsed`.
        const toSave =
          settings.parsed && settings.parsed.text.length > MAX_INLINE_SVG_BYTES
            ? { ...settings, parsed: null }
            : settings;
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(toSave));
      } catch {
        /* quota or serialization error — skip this save */
      }
    }, 300);
    return () => clearTimeout(t);
  }, [settings]);

  const set = useCallback<SetSetting>((key, value) => {
    setSettings((prev) => {
      const next = typeof value === "function"
        ? (value as (p: SavedSettings[typeof key]) => SavedSettings[typeof key])(prev[key])
        : value;
      return Object.is(prev[key], next) ? prev : { ...prev, [key]: next };
    });
  }, []);

  return [settings, set];
}

interface ParsedSvg {
  text: string;
  viewBoxWidth: number;
  viewBoxHeight: number;
  /** Natural width in mm if declared, else guessed. */
  naturalWidthMm: number;
  naturalHeightMm: number;
  /** Factor that converts 1 source user-unit to mm. */
  svgUnitsToMm: number;
}

function parseSvg(text: string): ParsedSvg | null {
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const root = doc.querySelector("svg");
  if (!root) return null;
  if (doc.querySelector("parsererror")) return null;

  const vbAttr = root.getAttribute("viewBox");
  let vbW = 0,
    vbH = 0;
  if (vbAttr) {
    const parts = vbAttr.split(/[\s,]+/).map((n) => parseFloat(n));
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
      vbW = parts[2];
      vbH = parts[3];
    }
  }

  const wMm = lengthToMm(root.getAttribute("width"));
  const hMm = lengthToMm(root.getAttribute("height"));

  if (!vbW || !vbH) {
    vbW = wMm ? (wMm / 25.4) * 96 : 100;
    vbH = hMm ? (hMm / 25.4) * 96 : 100;
  }

  const naturalWidthMm = wMm ?? (vbW / 96) * 25.4;
  const naturalHeightMm = hMm ?? (vbH / 96) * 25.4;
  const svgUnitsToMm = naturalWidthMm / vbW;

  return { text, viewBoxWidth: vbW, viewBoxHeight: vbH, naturalWidthMm, naturalHeightMm, svgUnitsToMm };
}

function rotateSvg90(prev: ParsedSvg): ParsedSvg {
  const doc = new DOMParser().parseFromString(prev.text, "image/svg+xml");
  const root = doc.querySelector("svg");
  if (!root) return prev;

  const vbW = prev.viewBoxWidth;
  const vbH = prev.viewBoxHeight;

  const g = doc.createElementNS("http://www.w3.org/2000/svg", "g");
  g.setAttribute("transform", `translate(${vbH} 0) rotate(90)`);
  while (root.firstChild) g.appendChild(root.firstChild);
  root.appendChild(g);

  root.setAttribute("viewBox", `0 0 ${vbH} ${vbW}`);
  root.setAttribute("width", `${prev.naturalHeightMm}mm`);
  root.setAttribute("height", `${prev.naturalWidthMm}mm`);

  const newText = new XMLSerializer().serializeToString(root);
  return {
    text: newText,
    viewBoxWidth: vbH,
    viewBoxHeight: vbW,
    naturalWidthMm: prev.naturalHeightMm,
    naturalHeightMm: prev.naturalWidthMm,
    svgUnitsToMm: prev.naturalHeightMm / vbH,
  };
}

function buildCornerNumbers(w: number, h: number): string {
  const sq = 12;
  const inset = 5;

  // Single-stroke digit glyphs on a 2×4 unit grid, drawn as polylines.
  // No <text> — the flattener can't convert fonts to paths.
  const GLYPHS: Record<string, [number, number][][]> = {
    "1": [[[1,0],[1,4]]],
    "2": [[[0,0],[2,0],[2,2],[0,2],[0,4],[2,4]]],
    "3": [[[0,0],[2,0],[2,4],[0,4]], [[0,2],[2,2]]],
    "4": [[[1.5,0],[0,2.5],[2,2.5]], [[1.5,0],[1.5,4]]],
  };

  const digitSvg = (digit: string, cx: number, cy: number, gw: number, gh: number) => {
    const strokes = GLYPHS[digit] ?? [];
    const sx = gw / 2, sy = gh / 4;
    return strokes.map((pts) => {
      const points = pts.map(([gx, gy]) =>
        `${(cx - gw / 2 + gx * sx).toFixed(2)},${(cy - gh / 2 + gy * sy).toFixed(2)}`
      ).join(" ");
      return `<polyline points="${points}" fill="none" stroke="black" stroke-width="0.4"/>`;
    }).join("\n");
  };

  const rectSvg = (x: number, y: number) =>
    `<rect x="${x}" y="${y}" width="${sq}" height="${sq}" fill="none" stroke="black" stroke-width="0.5"/>`;

  const corners = [
    { x: inset, y: inset, label: "1" },
    { x: w - inset - sq, y: inset, label: "2" },
    { x: inset, y: h - inset - sq, label: "3" },
    { x: w - inset - sq, y: h - inset - sq, label: "4" },
  ];

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">\n` +
    corners.map((c) =>
      rectSvg(c.x, c.y) + "\n" + digitSvg(c.label, c.x + sq / 2, c.y + sq / 2, 4, 6)
    ).join("\n") +
    `\n</svg>`
  );
}

// Minimal single-stroke font for plot labels (no <text> — the flattener can't
// outline fonts). Each glyph is one or more polylines on a 0..1 box, y down.
const STROKE_GLYPHS: Record<string, [number, number][][]> = {
  "0": [[[0,0],[1,0],[1,1],[0,1],[0,0]]],
  "1": [[[0.5,0],[0.5,1]]],
  "2": [[[0,0],[1,0],[1,0.5],[0,0.5],[0,1],[1,1]]],
  "3": [[[0,0],[1,0],[1,1],[0,1]],[[0,0.5],[1,0.5]]],
  "4": [[[0,0],[0,0.5],[1,0.5]],[[1,0],[1,1]]],
  "5": [[[1,0],[0,0],[0,0.5],[1,0.5],[1,1],[0,1]]],
  "6": [[[1,0],[0,0],[0,1],[1,1],[1,0.5],[0,0.5]]],
  "7": [[[0,0],[1,0],[1,1]]],
  "8": [[[0,0],[1,0],[1,1],[0,1],[0,0]],[[0,0.5],[1,0.5]]],
  "9": [[[1,1],[1,0],[0,0],[0,0.5],[1,0.5]]],
  ".": [[[0.4,1],[0.6,1]]],
  "\"": [[[0.25,0],[0.25,0.3]],[[0.55,0],[0.55,0.3]]],
  "U": [[[0,0],[0,1],[1,1],[1,0]]],
  "P": [[[0,1],[0,0],[1,0],[1,0.5],[0,0.5]]],
  "D": [[[0,1],[0,0],[0.6,0],[1,0.4],[1,0.6],[0.6,1],[0,1]]],
  "O": [[[0,0],[1,0],[1,1],[0,1],[0,0]]],
  "W": [[[0,0],[0.25,1],[0.5,0.4],[0.75,1],[1,0]]],
  "N": [[[0,1],[0,0],[1,1],[1,0]]],
  "M": [[[0,1],[0,0],[0.5,0.6],[1,0],[1,1]]],
  "X": [[[0,0],[1,1]],[[1,0],[0,1]]],
  "Y": [[[0,0],[0.5,0.55]],[[1,0],[0.5,0.55]],[[0.5,0.55],[0.5,1]]],
  "A": [[[0,1],[0.5,0],[1,1]],[[0.2,0.6],[0.8,0.6]]],
};

/**
 * Render `text` as single-stroke polylines. (x, y) is the top of the text; with
 * anchor "middle" the run is horizontally centered on x. `size` is the glyph
 * height in mm; glyphs are 0.6× as wide.
 */
function strokeText(
  text: string,
  x: number,
  y: number,
  size: number,
  anchor: "start" | "middle" = "start",
): string {
  const charW = size * 0.6;
  const advance = charW + size * 0.25;
  const totalW = text.length * advance - size * 0.25;
  const startX = anchor === "middle" ? x - totalW / 2 : x;
  const out: string[] = [];
  text.split("").forEach((ch, i) => {
    const glyph = STROKE_GLYPHS[ch.toUpperCase()];
    if (!glyph) return;
    const ox = startX + i * advance;
    for (const pl of glyph) {
      const pts = pl
        .map(([gx, gy]) => `${(ox + gx * charW).toFixed(2)},${(y + gy * size).toFixed(2)}`)
        .join(" ");
      out.push(`<polyline points="${pts}" fill="none" stroke="black" stroke-width="0.3"/>`);
    }
  });
  return out.join("\n");
}

/**
 * Size-measurement calibration pattern: a centered whole-inch square (sized to
 * fit the page) with a numbered 1/8" ruler, up/down orientation arrows, and a
 * page-perimeter rectangle whose dimensions are labelled in inches. All geometry
 * is derived from page size.
 */
function buildSizeMeasurement(w: number, h: number): string {
  const IN = 25.4;
  const cx = w / 2, cy = h / 2;
  const els: string[] = [];

  const rect = (x: number, y: number, rw: number, rh: number, sw = 0.4) =>
    `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${rw.toFixed(2)}" height="${rh.toFixed(2)}" fill="none" stroke="black" stroke-width="${sw}"/>`;
  const line = (x1: number, y1: number, x2: number, y2: number, sw = 0.3) =>
    `<polyline points="${x1.toFixed(2)},${y1.toFixed(2)} ${x2.toFixed(2)},${y2.toFixed(2)}" fill="none" stroke="black" stroke-width="${sw}"/>`;

  // Perimeter rectangle is 1" inset from the page edges; the reference square is
  // the largest whole-inch square that fits inside it while leaving a side gap
  // for the orientation arrows.
  const inset = 1 * IN;
  const innerW = w - 2 * inset, innerH = h - 2 * inset;
  const sideGap = 0.7 * IN; // breathing room between the square and the perimeter
  const maxSide = Math.min(innerW - 2 * sideGap, innerH - 0.5 * IN);
  const sqIn = Math.max(1, Math.floor(maxSide / IN));
  const sq = sqIn * IN;
  const sx = cx - sq / 2, sy = cy - sq / 2;
  els.push(rect(sx, sy, sq, sq));

  // 1/8" ruler ticks inward along the top and left edges of the square (longer
  // tick every full inch, labelled with its inch count).
  const step = IN / 8;
  const tickSize = 0.1 * IN;
  for (let i = 0; i <= sqIn * 8; i++) {
    const major = i % 8 === 0;
    const len = major ? 4 : 2;
    els.push(line(sx + i * step, sy, sx + i * step, sy + len));
    els.push(line(sx, sy + i * step, sx + len, sy + i * step));
    // Number each full-inch tick just inside the edge (skip the shared corner).
    if (major && i > 0) {
      const inch = (i / 8).toString();
      els.push(strokeText(inch, sx + i * step, sy + len + 1, tickSize, "middle"));
      els.push(strokeText(inch, sx + len + 1, sy + i * step - tickSize / 2, tickSize, "start"));
    }
  }

  // Orientation arrows stacked in the outer right margin (between the perimeter
  // rectangle and the page edge): UP near the top, DOWN near the bottom.
  const arrLen = 2 * IN, headW = 2, headL = 4;
  const rax = w - inset / 2; // centered in the outer right margin
  const upCy = inset + arrLen, downCy = h - inset - arrLen; // near top / bottom
  // UP arrow (points up)
  els.push(line(rax, upCy + arrLen / 2, rax, upCy - arrLen / 2, 0.4));
  els.push(line(rax, upCy - arrLen / 2, rax - headW, upCy - arrLen / 2 + headL, 0.4));
  els.push(line(rax, upCy - arrLen / 2, rax + headW, upCy - arrLen / 2 + headL, 0.4));
  els.push(strokeText("UP", rax, upCy + arrLen / 2 + 0.1 * IN, 0.2 * IN, "middle"));
  // DOWN arrow (points down)
  els.push(line(rax, downCy - arrLen / 2, rax, downCy + arrLen / 2, 0.4));
  els.push(line(rax, downCy + arrLen / 2, rax - headW, downCy + arrLen / 2 - headL, 0.4));
  els.push(line(rax, downCy + arrLen / 2, rax + headW, downCy + arrLen / 2 - headL, 0.4));
  els.push(strokeText("DOWN", rax, downCy - arrLen / 2 - 0.3 * IN, 0.2 * IN, "middle"));

  // Perimeter rectangle, with its width/height labelled in inches in the top
  // and left margins.
  els.push(rect(inset, inset, innerW, innerH, 0.5));
  // Whole-inch ruler ticks inward along the top and left edges of the perimeter.
  for (let i = 0; i <= Math.floor(innerW / IN); i++)
    els.push(line(inset + i * IN, inset, inset + i * IN, inset + 3));
  for (let i = 0; i <= Math.floor(innerH / IN); i++)
    els.push(line(inset, inset + i * IN, inset + 3, inset + i * IN));
  const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString() + "\"";
  els.push(strokeText(fmt(w / IN - 2), cx, inset / 2 - 0.15 * IN, 0.3 * IN, "middle"));
  // Rotate the left label to read bottom-to-top so it always fits the narrow
  // margin regardless of how many digits the height has.
  const leftLabel = strokeText(fmt(h / IN - 2), inset / 2, cy - 0.15 * IN, 0.3 * IN, "middle");
  els.push(`<g transform="rotate(-90 ${(inset / 2).toFixed(2)} ${cy.toFixed(2)})">\n${leftLabel}\n</g>`);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">\n${els.join("\n")}\n</svg>`;
}

/**
 * Metric scale-calibration pattern: a precise millimetre ruler along each axis,
 * sharing a common origin corner. Lay a physical ruler/calipers against the
 * drawn X ruler and the Y ruler separately to confirm that "100 mm drawn =
 * 100 mm measured" — i.e. that steps-per-mm is correct AND that the X and Y
 * scales match (an H-bot can be right on one axis and wrong on the other). A
 * square + inscribed circle give an at-a-glance cross-check: if the scales agree
 * the square stays square and the circle stays round. Minor tick every 5 mm,
 * major (labelled) tick every 10 mm; the ruler span is rounded down to a whole
 * centimetre so the last mark is a clean number to measure to. All geometry is
 * derived from the page size, so it adapts to any bed.
 */
function buildCalibrationRuler(w: number, h: number): string {
  const els: string[] = [];
  const line = (x1: number, y1: number, x2: number, y2: number, sw = 0.3) =>
    `<polyline points="${x1.toFixed(2)},${y1.toFixed(2)} ${x2.toFixed(2)},${y2.toFixed(2)}" fill="none" stroke="black" stroke-width="${sw}"/>`;
  const rect = (x: number, y: number, rw: number, rh: number, sw = 0.4) =>
    `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${rw.toFixed(2)}" height="${rh.toFixed(2)}" fill="none" stroke="black" stroke-width="${sw}"/>`;

  const margin = Math.min(12, w * 0.08, h * 0.08);
  const ox = margin, oy = margin; // shared origin corner for both rulers
  // Round each span down to a whole 10 mm so the final labelled mark is a clean
  // decade (e.g. 130, not 134) for the eye to land a ruler on.
  const spanX = Math.max(10, Math.floor((w - 2 * margin) / 10) * 10);
  const spanY = Math.max(10, Math.floor((h - 2 * margin) / 10) * 10);

  const MAJOR = 3.5, MINOR = 1.5; // tick lengths, mm
  const GLYPH = 2; // label glyph height, mm

  // Horizontal (X) ruler, ticks pointing down, labels beneath.
  els.push(line(ox, oy, ox + spanX, oy, 0.5));
  for (let mm = 0; mm <= spanX; mm += 5) {
    const x = ox + mm;
    const major = mm % 10 === 0;
    els.push(line(x, oy, x, oy + (major ? MAJOR : MINOR)));
    if (major) els.push(strokeText(String(mm), x, oy + MAJOR + 1, GLYPH, "middle"));
  }
  els.push(strokeText("X", ox + spanX + 3, oy - GLYPH / 2, GLYPH + 1, "start"));

  // Vertical (Y) ruler, ticks pointing right, labels to their right. Skip the
  // "0" mark — the X ruler already prints it at the shared origin.
  els.push(line(ox, oy, ox, oy + spanY, 0.5));
  for (let mm = 0; mm <= spanY; mm += 5) {
    const y = oy + mm;
    const major = mm % 10 === 0;
    els.push(line(ox, y, ox + (major ? MAJOR : MINOR), y));
    if (major && mm > 0) els.push(strokeText(String(mm), ox + MAJOR + 1.5, y - GLYPH / 2, GLYPH, "start"));
  }
  els.push(strokeText("Y", ox - GLYPH, oy + spanY + 3, GLYPH + 1, "middle"));

  // Cross-scale check: a clean-decade square + inscribed circle, placed clear of
  // the L-shaped rulers (which occupy a ~8 mm band along the top and left).
  const clearX0 = ox + 9, clearY0 = oy + 9;
  const clearW = ox + spanX - clearX0;
  const clearH = oy + spanY - clearY0;
  const s = Math.min(50, Math.floor(Math.min(clearW, clearH) / 10) * 10);
  if (s >= 10) {
    const bx = clearX0 + (clearW - s) / 2;
    const by = clearY0 + (clearH - s) / 2;
    els.push(rect(bx, by, s, s, 0.4));
    els.push(`<circle cx="${(bx + s / 2).toFixed(2)}" cy="${(by + s / 2).toFixed(2)}" r="${(s / 2).toFixed(2)}" fill="none" stroke="black" stroke-width="0.4"/>`);
    els.push(strokeText(`${s}MM`, bx + s / 2, by + s / 2 - GLYPH / 2, GLYPH, "middle"));
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">\n${els.join("\n")}\n</svg>`;
}

/**
 * Accuracy-probe pattern — built to diagnose the AxiDraw/EBB "lines land
 * slightly off" bug. It provokes
 * and makes visible the missed-step failure mode the EBB driver's un-ramped,
 * constant-velocity moves can cause:
 *   - Concentric closed squares: every corner is a direction reversal — where a
 *     stepper commanded to full speed with no acceleration ramp is most likely
 *     to slip. Lost steps show as corners that gap/overshoot or squares that
 *     drift out of concentricity.
 *   - Overtrace squares: one square retraced many times without lifting the pen.
 *     Perfect overlap = repeatable; a fan of offset lines = accumulating slip.
 *     The second square alternates lap direction, so direction-dependent
 *     backlash shows as a split between the two travel directions.
 *   - Registration marks: a "+" drawn FIRST and an "x" drawn LAST at the same
 *     point. If the machine loses steps during the run, the x lands offset from
 *     the +, reading out net accumulated drift over the whole plot.
 *
 * Because an SVG plots at a single global speed, the *speed ladder* is a
 * procedure, not geometry: plot this at increasing Draw speeds and watch for the
 * speed at which the squares stop closing. Missed steps worsen with speed;
 * mechanical backlash does not — that is how the two causes are told apart, and
 * the last clean speed is a usable stop-gap ceiling. Run with Optimize paths and
 * Reverse OFF so draw order (hence the first/last registration marks) is
 * preserved. Run the same pattern on a DrawCore machine as a control. All
 * geometry derives from the page size.
 */
function buildAccuracyProbe(w: number, h: number): string {
  const els: string[] = [];
  const pt = (x: number, y: number) => `${x.toFixed(2)},${y.toFixed(2)}`;
  const poly = (pts: [number, number][], sw = 0.4) =>
    `<polyline points="${pts.map(([x, y]) => pt(x, y)).join(" ")}" fill="none" stroke="black" stroke-width="${sw}"/>`;
  const line = (x1: number, y1: number, x2: number, y2: number, sw = 0.3) =>
    poly([[x1, y1], [x2, y2]], sw);
  const square = (cx: number, cy: number, hs: number, sw = 0.4) =>
    poly([[cx - hs, cy - hs], [cx + hs, cy - hs], [cx + hs, cy + hs], [cx - hs, cy + hs], [cx - hs, cy - hs]], sw);

  const m = Math.min(15, w * 0.06, h * 0.06);
  const innerW = w - 2 * m, innerH = h - 2 * m;
  const cx = w / 2;

  // Registration "+" drawn FIRST, before any corner-stress geometry, at a fixed
  // reference point near the origin corner. Its matching "x" is drawn LAST.
  const rpx = m + 10, rpy = m + 10, arm = 6;
  els.push(line(rpx - arm, rpy, rpx + arm, rpy, 0.4));
  els.push(line(rpx, rpy - arm, rpx, rpy + arm, 0.4));

  // Page frame.
  els.push(`<rect x="${m.toFixed(2)}" y="${m.toFixed(2)}" width="${innerW.toFixed(2)}" height="${innerH.toFixed(2)}" fill="none" stroke="black" stroke-width="0.4"/>`);

  // Concentric closed squares — the corner-reversal stress test.
  const csY = m + innerH * 0.4;
  const maxHalf = Math.min(innerW * 0.38, innerH * 0.26);
  let outer = 0;
  for (let hs = 6; hs <= maxHalf; hs += 6) {
    els.push(square(cx, csY, hs));
    outer = hs;
  }
  if (outer >= 6) els.push(strokeText(`${Math.round(outer * 2)}MM`, cx, csY - outer - 4, 3, "middle"));

  // Overtrace repeatability — retrace a square many times without a pen lift.
  const ovY = m + innerH * 0.82;
  const ovH = Math.min(innerW * 0.1, innerH * 0.1, 18);
  const LAPS = 10;
  const corners = (x: number, y: number): [number, number][] => [
    [x - ovH, y - ovH], [x + ovH, y - ovH], [x + ovH, y + ovH], [x - ovH, y + ovH],
  ];
  // Unidirectional (left): every lap traced the same way.
  const lx = w * 0.37;
  {
    const c = corners(lx, ovY);
    const pts: [number, number][] = [c[0]];
    for (let i = 0; i < LAPS; i++) pts.push(c[1], c[2], c[3], c[0]);
    els.push(poly(pts, 0.35));
    // "1 WAY" = every lap traced the same direction (repeatability only).
    els.push(strokeText(`X${LAPS}`, lx, ovY - ovH - 9, 3, "middle"));
    els.push(strokeText("1 WAY", lx, ovY - ovH - 4, 3, "middle"));
  }
  // Bidirectional (right): alternate CW/CCW each lap to expose backlash.
  const rx = w * 0.63;
  {
    const c = corners(rx, ovY);
    const pts: [number, number][] = [c[0]];
    for (let i = 0; i < LAPS; i++) {
      if (i % 2 === 0) pts.push(c[1], c[2], c[3], c[0]);
      else pts.push(c[3], c[2], c[1], c[0]);
    }
    els.push(poly(pts, 0.35));
    // "2 WAY" = laps alternate direction, so backlash splits the two directions.
    els.push(strokeText(`X${LAPS}`, rx, ovY - ovH - 9, 3, "middle"));
    els.push(strokeText("2 WAY", rx, ovY - ovH - 4, 3, "middle"));
  }

  // Registration "x" drawn LAST, over the "+" from the start of the run.
  els.push(line(rpx - arm, rpy - arm, rpx + arm, rpy + arm, 0.4));
  els.push(line(rpx - arm, rpy + arm, rpx + arm, rpy - arm, 0.4));

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">\n${els.join("\n")}\n</svg>`;
}

/**
 * Drift-localization pattern — a companion to the accuracy probe, built to find
 * WHERE net position drift accumulates on the AxiDraw/EBB, where some strokes
 * land slightly off their intended start/end positions. The accuracy probe
 * answers "how much did the machine drift over the whole run?"; this answers
 * "how fast, and from what?".
 *
 * A vertical reference line with a ground-truth notch at each rung height is
 * drawn FIRST, while the machine is still on-position. Then, rung by rung top to
 * bottom, a batch of full-width fast pen-up travels is run (the moves most likely
 * to lose steps on an un-ramped driver) and only then is that rung drawn out from
 * the reference line. Because each rung is drawn later in the run, the gap
 * between a rung's left end and its ground-truth notch grows down the ladder if
 * the machine is drifting — so the ladder reads as a drift-vs-progress trail, and
 * the growth is dominated by the travel batches between rungs. A start "+" and a
 * final "x" over it give the same net-drift-at-origin reading as the probe. Run
 * with Optimize and Reverse OFF (draw order is the measurement). All geometry
 * derives from the page size.
 */
function buildDriftTrail(w: number, h: number): string {
  const els: string[] = [];
  const pt = (x: number, y: number) => `${x.toFixed(2)},${y.toFixed(2)}`;
  const poly = (pts: [number, number][], sw = 0.4) =>
    `<polyline points="${pts.map(([x, y]) => pt(x, y)).join(" ")}" fill="none" stroke="black" stroke-width="${sw}"/>`;
  const line = (x1: number, y1: number, x2: number, y2: number, sw = 0.3) =>
    poly([[x1, y1], [x2, y2]], sw);
  const vtick = (x: number, y: number, len = 3, sw = 0.35) => line(x, y - len / 2, x, y + len / 2, sw);

  const m = Math.min(15, w * 0.06, h * 0.06);
  const xRef = m + 8;
  const topY = m + 12, botY = h - m - 12;
  const usableH = botY - topY;
  const N = Math.max(4, Math.min(12, Math.floor(usableH / 24)));
  const rungGap = usableH / (N + 1);
  const rungLen = Math.max(25, Math.min(70, (w - 2 * m) * 0.35));
  const xR = w - m - 8; // far-right ping-pong point (full-width travel)
  const arm = 5;
  const rungY = (k: number) => topY + k * rungGap;

  // Ground truth, drawn FIRST (machine still on-position): the reference line
  // and a left-pointing notch at each rung height.
  els.push(line(xRef, topY, xRef, botY, 0.5));
  for (let k = 1; k <= N; k++) els.push(line(xRef - 3, rungY(k), xRef, rungY(k), 0.4));
  // Start "+".
  els.push(line(xRef - arm, topY, xRef + arm, topY, 0.4));
  els.push(line(xRef, topY - arm, xRef, topY + arm, 0.4));

  // For each rung: a full-width fast-travel batch, then draw the rung. Its left
  // end nominally sits at (xRef, rungY) — drift detaches it from its notch, by
  // more for later (lower) rungs.
  for (let k = 1; k <= N; k++) {
    const yk = rungY(k);
    const ys = yk - rungGap * 0.45; // stress batch sits in the gap above the rung
    // Ping-pong across the full width: left point on the reference line, right
    // point at the far edge, a few times, at travel speed with the pen up.
    els.push(vtick(xR, ys - 1.5));
    els.push(vtick(xRef, ys));
    els.push(vtick(xR, ys + 1.5));
    els.push(vtick(xRef, ys + 3));
    // The rung.
    els.push(line(xRef, yk, xRef + rungLen, yk, 0.4));
    els.push(strokeText(String(k), xRef + rungLen + 3, yk - 1.5, 3, "start"));
  }

  // Final "x" over the start "+": total net drift after the whole run.
  els.push(line(xRef - arm, topY - arm, xRef + arm, topY + arm, 0.4));
  els.push(line(xRef - arm, topY + arm, xRef + arm, topY - arm, 0.4));

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">\n${els.join("\n")}\n</svg>`;
}

/**
 * Registry of calibration test patterns. Each entry is a label for the dropdown
 * and a builder that turns the current page size (mm) into an SVG string. To add
 * a pattern, write a builder above and add one entry here.
 */
const TEST_PATTERNS: Record<string, { label: string; build: (w: number, h: number) => string }> = {
  corners: { label: "Corner numbers", build: buildCornerNumbers },
  size: { label: "Size measurement", build: buildSizeMeasurement },
  ruler: { label: "Calibration ruler (mm)", build: buildCalibrationRuler },
  accuracy: { label: "Accuracy probe (AxiDraw)", build: buildAccuracyProbe },
  drift: { label: "Drift localization (AxiDraw)", build: buildDriftTrail },
};

function fmtMm(mm: number): string {
  if (mm >= 1000) return `${(mm / 1000).toFixed(2)} m`;
  return `${mm.toFixed(1)} mm`;
}

// Elapsed plot time as MM:SS, widening to HH:MM:SS once past an hour.
function fmtElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

// Whole-number count with thousands separators (e.g. 128,540). Used for the
// "big" complexity figures where 128540 is hard to eyeball at a glance.
function fmtCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

// Human file size (e.g. "12.4 MB"). The overlay shows this the instant a file
// loads — it's the fastest signal we have that a file might be trouble.
function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

// --- SVG analysis overlay ---------------------------------------------------
//
// PROTOTYPE. When a fresh SVG is loaded we run the two potentially-slow server
// passes (complexity analysis + instruction planning) behind a blocking modal
// so the user gets a clear picture of the file's complexity — and a way to
// bail — instead of the old silently-blocking "Analyzing…"/"Preparing paths…".

type AnalysisPhase = "analyzing" | "planning" | "done" | "error";

// Instant, client-side read of the raw markup — available the moment the file
// loads, with zero server round-trip. This is the "tell them immediately"
// signal: a big file shows big numbers here before the slow passes even start.
type SvgProfile = { bytes: number; elements: number };

type AnalysisState = {
  phase: AnalysisPhase;
  profile: SvgProfile | null;
  stats: OptimizeStats | null;
  // Total vertices across all planned polylines — the strongest single signal
  // of how much work the machine (and this app's preview) has to chew through.
  vertexCount: number | null;
  error?: string;
};

// Cheap, synchronous profile of the raw SVG text. `elements` counts the drawing
// primitives (each becomes one or more strokes); it's a rough proxy for
// complexity we can show before the server flattens anything.
function svgProfile(svg: string): SvgProfile {
  const bytes = new Blob([svg]).size;
  const elements = (svg.match(/<(path|polyline|polygon|line|circle|ellipse|rect)\b/gi) || []).length;
  return { bytes, elements };
}

// Thresholds above which we warn immediately that a file is heavy. Rough
// prototype guesses — tune against real files.
const LARGE_BYTES = 3 * 1024 * 1024; // 3 MB
const LARGE_ELEMENTS = 15_000;

// One unified complexity verdict, on a 0–4 severity scale. We derive severity
// from TWO signals and take the worse of the two:
//   • geometry — total planned vertices (machine-independent path density)
//   • time     — how long our own analysis took (a real-world heaviness proxy
//                that also catches files slow for reasons vertex count misses)
// so the badge reflects the most conservative read. Thresholds and copy are
// rough prototype values — tune against real files/machines.
const VERDICTS = [
  { label: "Light", cls: "low" },
  { label: "Moderate", cls: "medium" },
  { label: "Heavy", cls: "high" },
  { label: "Very heavy", cls: "very-high" },
  { label: "Possibly too complex to plot", cls: "very-high" },
] as const;

function vertexSeverity(vertices: number): number {
  if (vertices < 5_000) return 0;
  if (vertices < 50_000) return 1;
  if (vertices < 200_000) return 2;
  return 3;
}

function timeSeverity(seconds: number): number {
  if (seconds < 5) return 0;
  if (seconds < 10) return 1;
  if (seconds < 20) return 2;
  if (seconds < 30) return 3;
  return 4;
}

// Combined verdict once both signals are available (i.e. analysis is done).
function complexityVerdict(vertices: number, seconds: number): { label: string; cls: string } {
  return VERDICTS[Math.max(vertexSeverity(vertices), timeSeverity(seconds))];
}

function AnalysisOverlay({
  analysis, elapsedMs, optimizePaths, onCancel, onContinue,
}: {
  analysis: AnalysisState;
  elapsedMs: number;
  optimizePaths: boolean;
  onCancel: () => void;
  onContinue: () => void;
}) {
  const { phase, profile, stats, vertexCount, error } = analysis;
  const running = phase === "analyzing" || phase === "planning";

  const travelMm = stats ? (optimizePaths ? stats.optimizedTravel : stats.originalTravel) : 0;
  const strokes = stats ? (optimizePaths ? stats.optimizedCount : stats.originalCount) : null;

  // Immediate heaviness warning, driven entirely by the instant profile so it
  // shows before the server passes finish (or even start).
  const isLarge = !!profile && (profile.bytes >= LARGE_BYTES || profile.elements >= LARGE_ELEMENTS);

  // Live "still working" readout on the active step; frozen at the total once
  // done so the user can see how long the analysis took.
  const secs = (elapsedMs / 1000).toFixed(1);
  // Single unified verdict, computed once both signals are in (at done).
  const verdict = phase === "done" && vertexCount != null
    ? complexityVerdict(vertexCount, elapsedMs / 1000)
    : null;

  return (
    <Modal open onClose={onCancel} dismissable={false}>
      <div className="analysis-header">
        <h2 className="modal-title">Analyzing SVG</h2>
        {phase === "done" && <span className="analysis-result-time">Analyzed in {secs}s</span>}
      </div>
      {phase === "error" ? (
        <>
          <p className="modal-text">Couldn't analyze this SVG.</p>
          {profile && (
            <p className="analysis-profile-line">
              {fmtBytes(profile.bytes)} · {fmtCount(profile.elements)} elements
            </p>
          )}
          {error && <p className="analysis-error">{error}</p>}
          <div className="modal-actions">
            <button className="danger" onClick={onCancel}>Remove SVG</button>
          </div>
        </>
      ) : (
        <>
          {isLarge && running && (
            <p className="analysis-warn">
              ⚠ Large file — this may take a while to analyze, and could plot
              slowly or overwhelm the plotter. You can cancel any time.
            </p>
          )}

          {/* Step checklist + progress bar are only relevant while working;
              once done we collapse to just the verdict + metrics. */}
          {running && (
            <>
              <ol className="analysis-steps">
                <li className={phase === "analyzing" ? "active" : "done"}>
                  {phase === "analyzing" ? "◔" : "✓"} Analyzing complexity
                  {phase === "analyzing" && <span className="analysis-elapsed">{secs}s</span>}
                </li>
                <li className={phase === "planning" ? "active" : "pending"}>
                  {phase === "planning" ? "◔" : "○"} Building instructions
                  {phase === "planning" && <span className="analysis-elapsed">{secs}s</span>}
                </li>
              </ol>

              <div className="progress-bar analysis-bar indeterminate">
                <div />
              </div>
            </>
          )}

          {verdict && (
            <p className="analysis-result">
              <span className="analysis-result-label">Complexity</span>
              <span className={`complexity-badge ${verdict.cls}`}>{verdict.label}</span>
            </p>
          )}

          <div className="analysis-metrics opt-stats">
            {/* Instant, client-side — populated the moment the overlay opens. */}
            <div className="opt-row">
              <span>File size</span>
              <span>{profile ? fmtBytes(profile.bytes) : "…"}</span>
            </div>
            <div className="opt-row">
              <span>Elements</span>
              <span>{profile ? fmtCount(profile.elements) : "…"}</span>
            </div>
            {/* Server-computed — fill in as each pass completes. */}
            <div className="opt-row">
              <span>Strokes</span>
              <span>{strokes != null ? fmtCount(strokes) : "…"}</span>
            </div>
            <div className="opt-row">
              <span>Points</span>
              <span>{vertexCount != null ? fmtCount(vertexCount) : "calculating…"}</span>
            </div>
            <div className="opt-row">
              <span>Draw distance</span>
              <span>{stats ? fmtMm(stats.drawDistance) : "…"}</span>
            </div>
            <div className="opt-row">
              <span>Pen-up travel</span>
              <span>{stats ? fmtMm(travelMm) : "…"}</span>
            </div>
          </div>

          <div className="modal-actions">
            {running ? (
              <button className="danger" onClick={onCancel}>Cancel</button>
            ) : (
              <button onClick={onContinue}>Continue</button>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}

function OptimizeSummary({ stats }: { stats: OptimizeStats }) {
  const {
    originalCount, optimizedCount, merged,
    originalTravel, optimizedTravel,
  } = stats;
  const travelSaved = originalTravel - optimizedTravel;
  const pct = originalTravel > 0 ? (travelSaved / originalTravel) * 100 : 0;
  const strokesRemoved = originalCount - optimizedCount;

  return (
    <div className="opt-stats">
      <div className="opt-row">
        <span>Strokes</span>
        <span>{originalCount}{strokesRemoved > 0 ? ` → ${optimizedCount} (−${strokesRemoved})` : ""}</span>
      </div>
      <div className="opt-row">
        <span>Merged</span>
        <span>{merged}</span>
      </div>
      <div className="opt-row">
        <span>Pen-up travel</span>
        <span>{fmtMm(originalTravel)} → {fmtMm(optimizedTravel)}</span>
      </div>
      {originalTravel > 0 && (
        <div className="opt-row opt-highlight">
          <span>Travel saved</span>
          <span>{fmtMm(travelSaved)} ({pct.toFixed(1)}%)</span>
        </div>
      )}
    </div>
  );
}

/**
 * Refresh / reset glyph. Public-domain icon from The Noun Project
 * ("Refresh" by Marina Rizo, Mono Icons). Single filled path so it stays crisp
 * at tiny sizes; uses currentColor to inherit the button's text colour.
 */
function RefreshIcon() {
  return (
    <svg viewBox="0 0 100 100" width="14" height="14" fill="currentColor" aria-hidden="true">
      <path d="m53.305 9.5547c1.625-1.6289 4.2656-1.6289 5.8906 0l12.5 12.5c1.6289 1.625 1.6289 4.2656 0 5.8906l-12.5 12.5c-1.625 1.6289-4.2656 1.6289-5.8906 0-1.6289-1.625-1.6289-4.2656 0-5.8906l5.3867-5.3867h-6.6094c-14.781 0-27.082 12.301-27.082 27.082s12.301 27.082 27.082 27.082c14.785 0 27.086-12.301 27.086-27.082 0-2.3008 1.8633-4.168 4.1641-4.168s4.168 1.8672 4.168 4.168c0 19.383-16.031 35.418-35.418 35.418-19.383 0-35.414-16.035-35.414-35.418s16.031-35.418 35.414-35.418h6.6094l-5.3867-5.3867c-1.6289-1.625-1.6289-4.2656 0-5.8906z" />
    </svg>
  );
}

export default function App() {
  const [ports, setPorts] = useState<PortInfo[]>([]);
  const [conn, setConn] = useState<ConnectionState>({ connected: false });
  const [status, setStatus] = useState<{ msg: string; kind: "ok" | "error" | "warn" } | null>(null);
  // Connection-scoped feedback (connect / auto-connect / disconnect, success and
  // failure) shown in the Connection section under the buttons — kept separate
  // from the global `status` line at the bottom, which carries plot / file /
  // control feedback. Connection messages used to land in that bottom line,
  // far from the Connection UI they describe.
  const [connStatus, setConnStatus] = useState<{ msg: string; kind: "ok" | "error" | "warn" } | null>(null);

  const [settings, setSetting] = useSettings();
  const {
    selectedPort, pageW, pageH, pageBackground, parsed, fileName,
    widthMm, heightMm, lockCenter, offsetX, offsetY,
    drawSpeed, travelSpeed, penDownDelayMs, penUpDelayMs,
    penUpZ, penDownZ, penSpeedMmPerMin, penUpPercent, penDownPercent,
    flipX, flipY, swapXY, optimizePaths, reversePaths,
    previewThinLines, testPattern, layerLabels, layerColors,
  } = settings;

  // Per-field setters preserve the original `useState` ergonomics at call sites
  // while the store owns persistence. Adding a setting is: extend SavedSettings
  // + DEFAULTS (TypeScript links them) and bind it here — a missing binding is a
  // compile error, not silently-dropped persistence.
  const setSelectedPort = (v: SetArg<string>) => setSetting("selectedPort", v);
  const setPageW = (v: SetArg<number>) => setSetting("pageW", v);
  const setPageH = (v: SetArg<number>) => setSetting("pageH", v);
  const setPageBackground = (v: SetArg<string>) => setSetting("pageBackground", v);
  const setParsed = (v: SetArg<ParsedSvg | null>) => setSetting("parsed", v);
  const setFileName = (v: SetArg<string>) => setSetting("fileName", v);
  const setWidthMm = (v: SetArg<number>) => setSetting("widthMm", v);
  const setHeightMm = (v: SetArg<number>) => setSetting("heightMm", v);
  const setLockCenter = (v: SetArg<boolean>) => setSetting("lockCenter", v);
  const setOffsetX = (v: SetArg<number>) => setSetting("offsetX", v);
  const setOffsetY = (v: SetArg<number>) => setSetting("offsetY", v);
  const setDrawSpeed = (v: SetArg<number>) => setSetting("drawSpeed", v);
  const setTravelSpeed = (v: SetArg<number>) => setSetting("travelSpeed", v);
  const setPenDownDelayMs = (v: SetArg<number>) => setSetting("penDownDelayMs", v);
  const setPenUpDelayMs = (v: SetArg<number>) => setSetting("penUpDelayMs", v);
  const setPenUpZ = (v: SetArg<number>) => setSetting("penUpZ", v);
  const setPenDownZ = (v: SetArg<number>) => setSetting("penDownZ", v);
  const setPenSpeedMmPerMin = (v: SetArg<number>) => setSetting("penSpeedMmPerMin", v);
  const setPenUpPercent = (v: SetArg<number>) => setSetting("penUpPercent", v);
  const setPenDownPercent = (v: SetArg<number>) => setSetting("penDownPercent", v);
  const setFlipX = (v: SetArg<boolean>) => setSetting("flipX", v);
  const setFlipY = (v: SetArg<boolean>) => setSetting("flipY", v);
  const setSwapXY = (v: SetArg<boolean>) => setSetting("swapXY", v);
  const setOptimizePaths = (v: SetArg<boolean>) => setSetting("optimizePaths", v);
  const setReversePaths = (v: SetArg<boolean>) => setSetting("reversePaths", v);
  const setPreviewThinLines = (v: SetArg<boolean>) => setSetting("previewThinLines", v);
  const setTestPattern = (v: SetArg<string>) => setSetting("testPattern", v);
  // Any non-"none" pattern means a calibration pattern is showing instead of the
  // loaded SVG. Existing logic keys off this derived boolean.
  const testPatternOn = testPattern !== "none";
  const setLayerLabels = (v: SetArg<Record<string, string>>) => setSetting("layerLabels", v);
  const setLayerColors = (v: SetArg<Record<string, string>>) => setSetting("layerColors", v);

  // The AxiDraw/EBB family lifts the pen with a servo (height %), while the
  // DrawCore/iDraw uses a Z-axis depth. Rather than hide the irrelevant fields,
  // we gray them out based on the connected machine so the UI shape is stable.
  // Before anything connects we don't presume a machine, so both stay enabled.
  const isEbb = conn.driverId === "ebb";
  const isDrawCore = conn.driverId === "drawcore";
  const zFieldsDisabled = isEbb;
  const servoFieldsDisabled = isDrawCore;
  const zHint = isEbb ? "Not used by the AxiDraw — it lifts the pen with a servo (see Pen-up/down height)" : undefined;
  const servoHint = isDrawCore ? "Not used by the iDraw — it sets pen height with the Z axis (see Pen-up/down Z)" : undefined;

  // hiddenKeys is persisted as an array but consumed as a Set in the UI; bridge
  // the two here so the array/Set conversion lives in one place.
  const hiddenKeys = useMemo(() => new Set(settings.hiddenKeys), [settings.hiddenKeys]);
  const setHiddenKeys = (next: SetArg<Set<string>>) =>
    setSetting("hiddenKeys", (prev) =>
      Array.from(typeof next === "function" ? next(new Set(prev)) : next));

  const [optimizeStats, setOptimizeStats] = useState<OptimizeStats | null>(null);
  const [optimizeLoading, setOptimizeLoading] = useState(false);

  // SVG analysis overlay (prototype). Non-null while the blocking analysis modal
  // is showing for a freshly loaded file. `analysisActiveRef` mirrors the
  // "still running" state imperatively so the debounced optimize/plan effects
  // can bail out and not duplicate the work the overlay pipeline is already
  // doing. `loadToken` increments on every genuine new-file load to (re)trigger
  // the pipeline; `cancelAnalysisRef` lets Cancel abort the in-flight pipeline.
  const [analysis, setAnalysis] = useState<AnalysisState | null>(null);
  const [loadToken, setLoadToken] = useState(0);
  const analysisActiveRef = useRef(false);
  const cancelAnalysisRef = useRef<(() => void) | null>(null);
  // Wall-clock start of the current analysis + a ~10fps elapsed tick, so the
  // overlay can show a live "still working" seconds counter and never look
  // frozen on a slow file.
  const analysisStartMs = useRef<number>(0);
  const [analysisElapsedMs, setAnalysisElapsedMs] = useState(0);

  const [svgTree, setSvgTree] = useState<SvgTreeNode[]>(() => settings.parsed ? buildSvgTree(settings.parsed.text) : []);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());

  const [progress, setProgress] = useState<ProgressState>(null);
  // Elapsed-time timer for the progress readout. `plotStartMs` is the wall-clock
  // start (set on plot-start); `elapsedMs` ticks while plotting/paused and is
  // frozen at its final value on a terminal phase so the total stays readable.
  const plotStartMs = useRef<number>(0);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [plotPolylines, setPlotPolylines] = useState<{ x: number; y: number }[][] | null>(null);
  // True while the post-transform/optimize path preview is being computed for a
  // freshly loaded/changed SVG (debounce + async plan), so the instruction list
  // can say "Preparing paths…" instead of the misleading "Run Plot" empty state.
  const [planLoading, setPlanLoading] = useState(false);
  const [hoveredPolyline, setHoveredPolyline] = useState<number | null>(null);
  // Pre-plot origin confirmation gate (see the "Begin plot" modal below).
  const [originConfirmOpen, setOriginConfirmOpen] = useState(false);
  const [originConfirmed, setOriginConfirmed] = useState(false);
  // Resume-from-pin: the instruction the user has pinned as the plot start point,
  // or null for a normal top-left-origin plot. Session/SVG-scoped (not persisted);
  // cleared whenever the instruction list is re-planned or a plot ends, so a stale
  // index can't point into a re-planned list.
  const [pinnedStartIndex, setPinnedStartIndex] = useState<number | null>(null);
  const [dragHover, setDragHover] = useState(false);

  // Saved setups (plotfiles) and the modals for naming (save/rename) + delete.
  const [setups, setSetups] = useState<PlotSetupSummary[]>([]);
  const [setupsLoading, setSetupsLoading] = useState(false);
  const [nameModal, setNameModal] = useState<{ mode: "save" | "rename"; id?: string; value: string } | null>(null);
  const [deleteModal, setDeleteModal] = useState<{ id: string; name: string } | null>(null);
  const [browseOpen, setBrowseOpen] = useState(false);

  // Resume of a plot recovered from the server after a reload/restart. `resumable`
  // means the paused state came from state.json (server not actively plotting), so
  // Resume must align-then-restart rather than unblock a live pause. `statusEpoch`
  // bumps on every WS (re)connect to re-hydrate the in-flight UI from /api/status.
  const [resumable, setResumable] = useState(false);
  const [resumeAlignOpen, setResumeAlignOpen] = useState(false);
  const [resumeAligned, setResumeAligned] = useState(false);
  const [statusEpoch, setStatusEpoch] = useState(0);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Initial loads
  useEffect(() => {
    api.ports()
      .then(async (r) => {
        setPorts(r.ports);
        if (r.connected) {
          setConn({ connected: true });
          return;
        }
        // Pick the port to auto-connect. Prefer whichever port VID/PID-matches
        // a DrawCore plotter — the saved port is only a fallback for unusual
        // setups where the plotter doesn't enumerate as a CH340.
        const savedPath = settings.selectedPort;
        const portToUse =
          r.ports.find((p) => p.likelyPlotter)?.path ??
          (savedPath && r.ports.some((p) => p.path === savedPath) ? savedPath : null) ??
          null;
        if (portToUse) {
          setSelectedPort(portToUse);
          try {
            const result = await api.connect(portToUse);
            setConn({ connected: true, path: portToUse, version: result.version, driverId: result.driverId, driverName: result.driverName });
            setConnStatus(null);
          } catch (e) {
            setConnStatus({ msg: `Auto-connect failed: ${(e as Error).message}`, kind: "warn" });
          }
        }
      })
      .catch((e) => setConnStatus({ msg: e.message, kind: "error" }));
    const close = openWs((ev) => {
      if (ev.type === "hello" || ev.type === "connection") {
        setConn((prev) => ({
          connected: ev.connected,
          path: ev.path ?? (ev.connected ? prev.path : undefined),
          version: ev.version ?? (ev.connected ? prev.version : undefined),
          driverId: ev.driverId ?? prev.driverId,
          driverName: ev.driverName ?? prev.driverName,
        }));
        if (ev.connected && ev.path) {
          setSelectedPort(ev.path);
          // The ports list is only fetched at startup, so a device that was
          // plugged in afterwards (and auto-reconnected by the server) won't be
          // in the dropdown yet. Refresh so the now-selected port is listed.
          api.ports().then((r) => setPorts(r.ports)).catch(() => {});
        }
        // (Re)connected to the server — re-hydrate any in-flight/recovered plot.
        setStatusEpoch((e) => e + 1);
      } else if (ev.type === "notice") {
        // Server notices are all connection/origin-on-connect feedback.
        setConnStatus({ msg: ev.message, kind: ev.level === "warn" ? "warn" : "ok" });
      } else if (ev.type === "progress") {
        setProgress(ev);
        // A live progress event means the plot is running in-process now; any
        // recovered/resumable state is superseded (a later pause is a live pause).
        setResumable(false);
        if (ev.phase === "done") setStatus({ msg: "Plot complete", kind: "ok" });
        if (ev.phase === "error") setStatus({ msg: ev.message || "Error", kind: "error" });
        if (ev.phase === "cancelled") setStatus({ msg: "Cancelled", kind: "warn" });
        // Freeze the elapsed timer at its final wall-clock value on a terminal
        // phase, computed once here so it isn't up to a second stale.
        if (ev.phase === "done" || ev.phase === "error" || ev.phase === "cancelled") {
          if (plotStartMs.current) setElapsedMs(Date.now() - plotStartMs.current);
          // The pinned start point was consumed (or the plot ended); clear it so
          // the next plot defaults back to the top-left origin.
          setPinnedStartIndex(null);
        }
      } else if (ev.type === "plot-start") {
        setPlotPolylines(ev.polylines);
        setProgress(null);
        setResumable(false);
        // A fresh plot restarts the timer from zero.
        plotStartMs.current = Date.now();
        setElapsedMs(0);
      }
    });
    return () => close();
  }, []);

  // Persistence is handled inside useSettings — the whole settings object is
  // saved with one debounced effect, so there's nothing to keep in sync here.

  // Keep SVG centered on the page when lockCenter is on.
  useEffect(() => {
    if (!lockCenter) return;
    const cx = Math.round((pageW - widthMm) / 2 * 10) / 10;
    const cy = Math.round((pageH - heightMm) / 2 * 10) / 10;
    setOffsetX((prev) => (prev === cx ? prev : cx));
    setOffsetY((prev) => (prev === cy ? prev : cy));
  }, [lockCenter, pageW, pageH, widthMm, heightMm]);

  // Sync width/height when SVG changes. New SVGs auto-rotate to match the page
  // orientation (portrait/landscape) and scale to fill the page minus 10% padding
  // on each side, then are locked to the center.
  const onSvgLoaded = useCallback((p: ParsedSvg) => {
    // Rotate only when doing so produces a strictly better page fit.
    const fitNow = Math.min(pageW / p.naturalWidthMm, pageH / p.naturalHeightMm);
    const fitRot = Math.min(pageW / p.naturalHeightMm, pageH / p.naturalWidthMm);
    const final = fitRot > fitNow ? rotateSvg90(p) : p;

    const scale = Math.min(
      (pageW * 0.8) / final.naturalWidthMm,
      (pageH * 0.8) / final.naturalHeightMm,
    );
    const w = Math.round(final.naturalWidthMm * scale * 10) / 10;
    const h = Math.round(final.naturalHeightMm * scale * 10) / 10;

    setParsed(final);
    setWidthMm(w);
    setHeightMm(h);
    setLockCenter(true);
    setOffsetX(Math.round(((pageW - w) / 2) * 10) / 10);
    setOffsetY(Math.round(((pageH - h) / 2) * 10) / 10);
    setSvgTree(buildSvgTree(final.text));
    setExpandedKeys(new Set());
    setHiddenKeys(new Set());
    setLayerLabels({});
    setLayerColors({});
    // A calibration pattern overrides the displayed SVG, so loading a real one
    // clears it — otherwise the new SVG would be hidden behind the pattern.
    setTestPattern("none");

    // Kick off the analysis overlay. Flip the ref synchronously (before the
    // render's effects run) so the debounced optimize/plan effects skip this
    // load and leave the work to the overlay pipeline.
    analysisActiveRef.current = true;
    setLoadToken((t) => t + 1);
  }, [pageW, pageH]);

  const rotate90 = useCallback(() => {
    if (!parsed) return;
    const rotated = rotateSvg90(parsed);
    setSvgTree(buildSvgTree(rotated.text));
    setExpandedKeys(new Set());
    // Re-key hidden layers under the new rotation wrapper.
    setHiddenKeys((prevKeys) => {
      const next = new Set<string>();
      for (const k of prevKeys) next.add(`0-${k}`);
      return next;
    });
    setParsed(rotated);
    setWidthMm(heightMm);
    setHeightMm(widthMm);
  }, [parsed, widthMm, heightMm]);

  const onFile = useCallback(async (file: File) => {
    const text = await file.text();
    const p = parseSvg(text);
    if (!p) {
      setStatus({ msg: "Could not parse SVG", kind: "error" });
      return;
    }
    onSvgLoaded(p);
    setFileName(file.name);
    setStatus(null);
  }, [onSvgLoaded]);

  // Unload the current SVG and clear everything derived from it.
  const clearSvg = () => {
    setParsed(null);
    setFileName("");
    setSvgTree([]);
    setExpandedKeys(new Set());
    setHiddenKeys(new Set());
    setLayerLabels({});
    setLayerColors({});
    setTestPattern("none");
  };

  // Render the loaded SVG as an <img> data URL for the sidebar thumbnail.
  // Using <img> (not innerHTML) keeps the untrusted SVG sandboxed — no scripts.
  // Skip it for very large SVGs: encoding multi-MB text into a data URL (and
  // decoding it for a tiny thumbnail) is a needless main-thread hit. The main
  // canvas still shows the (rasterized) preview.
  const thumbUrl = useMemo(
    () =>
      parsed && parsed.text.length <= MAX_INLINE_SVG_BYTES
        ? `data:image/svg+xml;utf8,${encodeURIComponent(parsed.text)}`
        : null,
    [parsed],
  );

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragHover(false);
      const file = e.dataTransfer.files[0];
      if (file) onFile(file);
    },
    [onFile]
  );

  // Global drag-and-drop: accept SVG drops anywhere on the app, not just the
  // sidebar drop zone. We track a counter because dragenter/dragleave fire for
  // every child element as the cursor passes over them.
  const dragCounter = useRef(0);
  useEffect(() => {
    const hasFile = (e: DragEvent) =>
      !!e.dataTransfer?.types?.some((t) => t === "Files");
    const onDragEnter = (e: DragEvent) => {
      if (!hasFile(e)) return;
      e.preventDefault();
      dragCounter.current += 1;
      setDragHover(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFile(e)) return;
      e.preventDefault();
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFile(e)) return;
      dragCounter.current = Math.max(0, dragCounter.current - 1);
      if (dragCounter.current === 0) setDragHover(false);
    };
    const onDropWindow = (e: DragEvent) => {
      if (!hasFile(e)) return;
      e.preventDefault();
      dragCounter.current = 0;
      setDragHover(false);
      const file = e.dataTransfer?.files[0];
      if (file) onFile(file);
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDropWindow);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDropWindow);
    };
  }, [onFile]);

  // Aspect ratio is always locked to the source SVG — width and height stay
  // proportional.
  const aspect = parsed ? parsed.naturalWidthMm / parsed.naturalHeightMm : 1;
  const setWidthLocked = (w: number) => {
    setWidthMm(w);
    if (aspect) setHeightMm(Math.round((w / aspect) * 10) / 10);
  };
  const setHeightLocked = (h: number) => {
    setHeightMm(h);
    if (aspect) setWidthMm(Math.round(h * aspect * 10) / 10);
  };

  const testPatternParsed = useMemo<ParsedSvg | null>(() => {
    const pattern = TEST_PATTERNS[testPattern];
    return pattern ? parseSvg(pattern.build(pageW, pageH)) : null;
  }, [testPattern, pageW, pageH]);

  const displayParsed: ParsedSvg | null = testPatternOn ? testPatternParsed : parsed;
  const displayWidthMm = testPatternOn && testPatternParsed ? testPatternParsed.naturalWidthMm : widthMm;
  const displayHeightMm = testPatternOn && testPatternParsed ? testPatternParsed.naturalHeightMm : heightMm;
  const displayOffsetX = testPatternOn ? 0 : offsetX;
  const displayOffsetY = testPatternOn ? 0 : offsetY;

  const visibleSvg = useMemo(() => {
    if (testPatternOn && testPatternParsed) return testPatternParsed.text;
    if (!parsed) return null;
    const colored = applyLayerColors(parsed.text, layerColors);
    return filterSvgByHidden(colored, hiddenKeys);
  }, [testPatternOn, testPatternParsed, parsed, hiddenKeys, layerColors]);

  // Fetch optimize stats whenever the visible SVG changes. The optimize toggle
  // only affects which counts/travel we *display*. Debounced to avoid spamming
  // the server on rapid layer toggles.
  useEffect(() => {
    if (!visibleSvg) {
      setOptimizeStats(null);
      setOptimizeLoading(false);
      return;
    }
    // The analysis overlay pipeline owns the initial optimize pass for a fresh
    // load; skip here so we don't run it twice.
    if (analysisActiveRef.current) return;
    let cancelled = false;
    setOptimizeLoading(true);
    const handle = setTimeout(() => {
      api.optimize(visibleSvg)
        .then((r) => { if (!cancelled) { setOptimizeStats(r.stats); setOptimizeLoading(false); } })
        .catch(() => { if (!cancelled) { setOptimizeStats(null); setOptimizeLoading(false); } });
    }, 250);
    return () => { cancelled = true; clearTimeout(handle); };
  }, [visibleSvg]);

  const plotOptions: PlotOptions = useMemo(
    // Start from the shared defaults so the client and server agree on every
    // field, then override only the ones the user controls in the UI.
    () => ({
      ...DEFAULT_PLOT_OPTIONS,
      pageWidthMm: pageW,
      pageHeightMm: pageH,
      offsetXMm: displayOffsetX,
      offsetYMm: displayOffsetY,
      svgUnitsToMm: displayParsed ? displayWidthMm / displayParsed.viewBoxWidth : 1,
      drawSpeedMmPerSec: drawSpeed,
      travelSpeedMmPerSec: travelSpeed,
      penUpDelayMs,
      penDownDelayMs,
      penUpZ,
      penDownZ,
      penSpeedMmPerMin,
      penUpPercent,
      penDownPercent,
      flipX,
      flipY,
      swapXY,
      // Calibration patterns are plotted exactly as authored: optimization
      // reorders and merges strokes, and reverse flips them end to end, but a
      // calibration pattern encodes its measurement in the draw ORDER. The
      // accuracy probe draws a registration "+" first and its matching "x" last
      // at the same point, so the offset between them reads out position drift
      // over the run — reorder those two strokes and the measurement is silently
      // meaningless. Same reasoning as forcing the page offsets to 0 above: while
      // a pattern is active, the geometry must reach the machine verbatim. The
      // user's own settings are untouched and the checkboxes still show them;
      // only what is sent is overridden.
      optimizePaths: testPatternOn ? false : optimizePaths,
      reversePaths: testPatternOn ? false : reversePaths,
    }),
    [pageW, pageH, displayOffsetX, displayOffsetY, displayParsed, displayWidthMm, drawSpeed, travelSpeed, penDownDelayMs, penUpDelayMs, penUpZ, penDownZ, penSpeedMmPerMin, penUpPercent, penDownPercent, flipX, flipY, swapXY, optimizePaths, reversePaths, testPatternOn]
  );

  // ---- Setups (plotfiles) ----
  const refreshSetups = useCallback(async () => {
    setSetupsLoading(true);
    try {
      const r = await api.listSetups();
      setSetups(r.setups);
    } catch (e) {
      setStatus({ msg: (e as Error).message, kind: "error" });
    } finally {
      setSetupsLoading(false);
    }
  }, []);

  useEffect(() => { refreshSetups(); }, [refreshSetups]);

  // Load a saved setup back into the editor: parse its SVG and restore every plot
  // option from the snapshot — the reverse of how `plotOptions` is derived from
  // `settings`. lockCenter is turned off so the saved offsets aren't recentered.
  const applySetup = (setup: PlotSetup) => {
    const p = parseSvg(setup.svg);
    if (!p) { setStatus({ msg: "Setup has an unparseable SVG", kind: "error" }); return; }
    const o = setup.options;
    const round1 = (n: number) => Math.round(n * 10) / 10;
    setParsed(p);
    setFileName(setup.sourceFilename || setup.name);
    setPageW(o.pageWidthMm);
    setPageH(o.pageHeightMm);
    setLockCenter(false);
    setWidthMm(round1(o.svgUnitsToMm * p.viewBoxWidth));
    setHeightMm(round1(o.svgUnitsToMm * p.viewBoxHeight));
    setOffsetX(o.offsetXMm);
    setOffsetY(o.offsetYMm);
    setDrawSpeed(o.drawSpeedMmPerSec);
    setTravelSpeed(o.travelSpeedMmPerSec);
    setPenUpDelayMs(o.penUpDelayMs);
    setPenDownDelayMs(o.penDownDelayMs);
    setPenUpZ(o.penUpZ);
    setPenDownZ(o.penDownZ);
    setPenSpeedMmPerMin(o.penSpeedMmPerMin);
    setPenUpPercent(o.penUpPercent);
    setPenDownPercent(o.penDownPercent);
    setFlipX(o.flipX);
    setFlipY(o.flipY);
    setSwapXY(o.swapXY);
    setOptimizePaths(o.optimizePaths);
    setReversePaths(o.reversePaths);
    setTestPattern("none");
    setSvgTree(buildSvgTree(p.text));
    setExpandedKeys(new Set());
    setHiddenKeys(new Set());
    setLayerLabels({});
    setLayerColors({});
    setPinnedStartIndex(null);
    setStatus({ msg: `Loaded "${setup.name}"`, kind: "ok" });
  };

  const onLoadSetup = async (id: string) => {
    try {
      applySetup(await api.getSetup(id));
    } catch (e) {
      setStatus({ msg: (e as Error).message, kind: "error" });
    }
  };

  const onSaveCurrent = () => {
    if (!visibleSvg) { setStatus({ msg: "Load an SVG first", kind: "warn" }); return; }
    setNameModal({ mode: "save", value: fileName ? fileName.replace(/\.svg$/i, "") : "Untitled" });
  };

  const onDuplicateSetup = async (id: string) => {
    try { await api.duplicateSetup(id); await refreshSetups(); }
    catch (e) { setStatus({ msg: (e as Error).message, kind: "error" }); }
  };

  const confirmName = async () => {
    if (!nameModal) return;
    const name = nameModal.value.trim();
    if (!name) return;
    try {
      if (nameModal.mode === "save") {
        if (!visibleSvg) { setStatus({ msg: "No visible content to save", kind: "warn" }); setNameModal(null); return; }
        // Persist the user's real optimize/reverse preferences, not the values a
        // calibration pattern forces off in plotOptions. A saved setup records
        // what the user chose; the calibration override applies to plotting.
        await api.createSetup({
          name, sourceFilename: fileName, svg: visibleSvg,
          options: { ...plotOptions, optimizePaths, reversePaths },
        });
      } else {
        await api.updateSetup(nameModal.id!, { name });
      }
      setNameModal(null);
      await refreshSetups();
    } catch (e) {
      setStatus({ msg: (e as Error).message, kind: "error" });
    }
  };

  const confirmDelete = async () => {
    if (!deleteModal) return;
    const { id } = deleteModal;
    setDeleteModal(null);
    try { await api.deleteSetup(id); await refreshSetups(); }
    catch (e) { setStatus({ msg: (e as Error).message, kind: "error" }); }
  };

  // ---- In-flight / recovered plot (Phase D) ----
  // Rebuild the plot UI from the server's authoritative state so a browser reload
  // or a server restart mid-plot doesn't strand the plot. Synthesizes a `progress`
  // so the existing plotting/paused UI lights up, and rehydrates the overlay from
  // the snapshot's baked geometry.
  const hydrateFromStatus = useCallback(async () => {
    try {
      const s = await api.status();
      const ap = s.activePlot;
      if (!ap) { setResumable(false); return; }
      setResumable(ap.resumable);
      // paused reports nextIndex = the NEXT stroke; show it 1-based as N drawn.
      const polylineIndex = ap.status === "paused" ? Math.max(0, ap.nextIndex - 1) : ap.nextIndex;
      setProgress({
        type: "progress",
        phase: ap.status === "error" ? "error" : ap.status === "paused" ? "paused" : "drawing",
        polylineIndex,
        polylineCount: ap.polylineCount,
        segmentIndex: 0,
        segmentCount: 0,
      });
      try {
        const full = await api.activePlot();
        if (full.activePlot?.baked?.length) setPlotPolylines(full.activePlot.baked);
      } catch { /* overlay is best-effort */ }
    } catch { /* status unavailable — leave UI as-is */ }
  }, []);

  useEffect(() => { hydrateFromStatus(); }, [statusEpoch, hydrateFromStatus]);

  // Resume click: a recovered plot needs a physical re-align first; a live pause
  // just unblocks the parked job.
  const onResume = () => {
    if (resumable) { setResumeAligned(false); setResumeAlignOpen(true); }
    else resume();
  };

  const confirmResumeAlign = async () => {
    try {
      const r = await api.alignActivePlot();
      setResumeAligned(true);
      setStatus({ msg: `Pen aligned at stroke #${r.index + 1}`, kind: "ok" });
    } catch (e) {
      setStatus({ msg: (e as Error).message, kind: "error" });
    }
  };

  const doResumePlot = async () => {
    try {
      await api.resumePlot();
      setResumeAlignOpen(false);
      setResumable(false); // the live plot-start/progress stream takes over
    } catch (e) {
      setStatus({ msg: (e as Error).message, kind: "error" });
    }
  };

  const refreshPorts = async () => {
    try {
      const r = await api.ports();
      setPorts(r.ports);
    } catch (e) {
      setStatus({ msg: (e as Error).message, kind: "error" });
    }
  };

  const connect = async () => {
    if (!selectedPort) return;
    try {
      const r = await api.connect(selectedPort);
      setConn({ connected: true, path: selectedPort, version: r.version, driverId: r.driverId, driverName: r.driverName });
      setConnStatus(null);
    } catch (e) {
      setConnStatus({ msg: (e as Error).message, kind: "error" });
    }
  };

  const disconnect = async () => {
    try {
      await api.disconnect();
      setConn({ connected: false });
      setConnStatus(null);
    } catch (e) {
      setConnStatus({ msg: (e as Error).message, kind: "error" });
    }
  };

  const penUp = async () => { try { await api.pen("up", plotOptions); } catch (e) { setStatus({ msg: (e as Error).message, kind: "error" }); } };
  const penDown = async () => { try { await api.pen("down", plotOptions); } catch (e) { setStatus({ msg: (e as Error).message, kind: "error" }); } };
  const home = async () => { try { await api.home(); } catch (e) { setStatus({ msg: (e as Error).message, kind: "error" }); } };
  const motorsOff = async () => { try { await api.motors(false); } catch (e) { setStatus({ msg: (e as Error).message, kind: "error" }); } };

  const plot = async (startPolylineIndex = 0) => {
    if (!displayParsed) return setStatus({ msg: "Load an SVG first", kind: "warn" });
    if (!conn.connected) return setStatus({ msg: "Connect to the plotter first", kind: "warn" });
    try {
      if (!visibleSvg) return setStatus({ msg: "No visible content to plot", kind: "warn" });
      await api.plot(visibleSvg, { ...plotOptions, startPolylineIndex });
      setStatus({
        msg: startPolylineIndex > 0
          ? `Plot started from #${startPolylineIndex + 1}`
          : "Plot started",
        kind: "ok",
      });
    } catch (e) {
      setStatus({ msg: (e as Error).message, kind: "error" });
    }
  };

  const cancel = async () => {
    try {
      await api.cancel();
      // A recovered plot isn't running, so /api/cancel emits no WS "cancelled"
      // event — clear the synthesized in-flight UI directly.
      if (resumable) {
        setProgress(null);
        setResumable(false);
        setPinnedStartIndex(null);
        setStatus({ msg: "Discarded the interrupted plot", kind: "warn" });
      }
    } catch (e) {
      setStatus({ msg: (e as Error).message, kind: "error" });
    }
  };

  const pause = async () => {
    try { await api.pause(); } catch (e) { setStatus({ msg: (e as Error).message, kind: "error" }); }
  };

  const resume = async () => {
    try { await api.resume(); } catch (e) { setStatus({ msg: (e as Error).message, kind: "error" }); }
  };

  const progressPct = progress && progress.polylineCount
    ? Math.min(100,
        ((progress.polylineIndex + (progress.segmentCount
          ? progress.segmentIndex / progress.segmentCount
          : 0)) / progress.polylineCount) * 100)
    : 0;

  // polylineIndex is 0-based while drawing; show a 1-based count to humans so a
  // single-stroke job reads "1/1" instead of "0/1". Terminal phases already
  // report a final index (done sends count/count), so leave those untouched.
  const progressIndexDisplay = progress
    ? (progress.phase === "drawing" || progress.phase === "paused"
        ? Math.min(progress.polylineIndex + 1, progress.polylineCount)
        : progress.polylineIndex)
    : 0;

  const plotting = progress?.phase === "preparing" || progress?.phase === "drawing";
  const paused = progress?.phase === "paused";
  // While a plot is in flight (running or paused), lock every control that
  // would alter the instructions being plotted — page size, calibration, the
  // loaded SVG, sizing/offset/rotation, path modifications, pen settings, and
  // the optimize toggle. Pausing does not unlock: Resume continues the same job.
  const plotActive = plotting || paused;

  // Tick the elapsed timer ~once a second while a plot is running or paused
  // (total wall-clock, pauses included). The interval stops on any terminal
  // phase, leaving elapsedMs frozen at the final value set in the WS handler.
  useEffect(() => {
    if (!plotActive) return;
    const id = setInterval(() => {
      if (plotStartMs.current) setElapsedMs(Date.now() - plotStartMs.current);
    }, 1000);
    return () => clearInterval(id);
  }, [plotActive]);

  // Live preview of the instruction list. Whenever the visible SVG or plot
  // options change, re-derive the post-transform/post-optimize polylines so
  // the right sidebar always shows what would happen if Plot were clicked
  // right now. Skipped while a plot is in flight (the plot-start broadcast
  // is authoritative then). After a plot ends, we deliberately do NOT
  // re-fetch — the "done" state is preserved until the user changes something
  // material.
  const plotInProgressRef = useRef(false);
  plotInProgressRef.current = plotting || paused;
  useEffect(() => {
    if (plotInProgressRef.current) return;
    // Any material change (SVG or plot options) re-plans the instruction list and
    // would invalidate a pinned index, so drop the pin here. Completion clears it
    // separately (in the WS handler).
    setPinnedStartIndex(null);
    if (!visibleSvg) {
      setPlotPolylines(null);
      setPlanLoading(false);
      setProgress(null);
      return;
    }
    // The analysis overlay pipeline owns the initial plan pass for a fresh load
    // (and populates plotPolylines itself); skip here to avoid a duplicate run.
    if (analysisActiveRef.current) return;
    let cancelled = false;
    setPlanLoading(true);
    const handle = setTimeout(() => {
      api.plan(visibleSvg, plotOptions)
        .then((r) => {
          if (cancelled || plotInProgressRef.current) return;
          setPlotPolylines(r.polylines);
          setProgress(null);
        })
        .catch(() => { /* leave existing list in place */ })
        .finally(() => { if (!cancelled) setPlanLoading(false); });
    }, 250);
    return () => { cancelled = true; clearTimeout(handle); };
  }, [visibleSvg, plotOptions]);

  // Analysis overlay pipeline. Runs once per new-file load (keyed on loadToken):
  // optimize → plan, feeding the shared optimizeStats/plotPolylines states so
  // the sidebar and instruction list populate too. Reads the current SVG and
  // options via refs so the effect can depend only on the load token.
  const visibleSvgRef = useRef(visibleSvg);
  visibleSvgRef.current = visibleSvg;
  const plotOptionsRef = useRef(plotOptions);
  plotOptionsRef.current = plotOptions;
  useEffect(() => {
    if (loadToken === 0) return;
    const svg = visibleSvgRef.current;
    if (!svg) { analysisActiveRef.current = false; return; }
    let cancelled = false;
    cancelAnalysisRef.current = () => { cancelled = true; };
    // Instant client-side profile — shown immediately so a heavy file announces
    // itself before either server pass runs. Start the elapsed clock too.
    const profile = svgProfile(svg);
    analysisStartMs.current = Date.now();
    setAnalysisElapsedMs(0);
    setAnalysis({ phase: "analyzing", profile, stats: null, vertexCount: null });
    (async () => {
      try {
        const { stats } = await api.optimize(svg);
        if (cancelled) return;
        setOptimizeStats(stats);
        setOptimizeLoading(false);
        setAnalysis({ phase: "planning", profile, stats, vertexCount: null });
        const { polylines } = await api.plan(svg, plotOptionsRef.current);
        if (cancelled) return;
        setPlotPolylines(polylines);
        setPlanLoading(false);
        const vertexCount = polylines.reduce((n, p) => n + p.length, 0);
        // Freeze the elapsed clock at its exact final value (the ~10fps ticker
        // could otherwise leave it up to 100ms short).
        setAnalysisElapsedMs(Date.now() - analysisStartMs.current);
        setAnalysis({ phase: "done", profile, stats, vertexCount });
      } catch (e) {
        if (cancelled) return;
        analysisActiveRef.current = false;
        setAnalysisElapsedMs(Date.now() - analysisStartMs.current);
        setAnalysis({ phase: "error", profile, stats: null, vertexCount: null, error: (e as Error).message });
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadToken]);

  // Tick the analysis elapsed clock at ~10fps while a pass is running, so the
  // overlay's seconds readout keeps moving even when the server is busy.
  const analysisRunning = analysis?.phase === "analyzing" || analysis?.phase === "planning";
  useEffect(() => {
    if (!analysisRunning) return;
    const id = setInterval(() => setAnalysisElapsedMs(Date.now() - analysisStartMs.current), 100);
    return () => clearInterval(id);
  }, [analysisRunning]);

  // Cancel mid-analysis: stop consuming the in-flight pipeline and unload the
  // SVG. NOTE (prototype): the server request keeps running to completion; we
  // just discard its result. Wiring an AbortSignal through the transport is a
  // follow-up if we keep this.
  const cancelAnalysis = () => {
    cancelAnalysisRef.current?.();
    analysisActiveRef.current = false;
    setAnalysis(null);
    clearSvg();
  };

  // Dismiss the completed overlay, keeping the loaded SVG.
  const finishAnalysis = () => {
    analysisActiveRef.current = false;
    setAnalysis(null);
  };

  // Resume-from-pin derived state. A pin (any index) routes the Plot button
  // through the "place the pen over segment #N" flow instead of the top-left
  // origin flow; with no pin, the normal origin flow is unchanged. pinIndex is a
  // non-null convenience for the JSX arithmetic below.
  const hasPin = pinnedStartIndex != null;
  const pinIndex = pinnedStartIndex ?? 0;

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="section">
        <h2 className="conn-header">
          <span>Connection</span>
          <span
            className={`conn-led ${conn.connected ? "on" : "off"}`}
            role="img"
            aria-label={conn.connected ? "Connected" : "Disconnected"}
            title={conn.connected
              ? `Connected ${conn.path ?? ""}${conn.driverName ? ` · ${conn.driverName}` : ""}${conn.version ? ` · ${conn.version}` : ""}`
              : "Disconnected"}
          />
        </h2>
        <div className="row">
          <select value={selectedPort} onChange={(e) => setSelectedPort(e.target.value)}>
            <option value="">-- Select port --</option>
            {ports.map((p) => {
              const vidPid = p.vendorId && p.productId ? ` [${p.vendorId}:${p.productId}]` : "";
              const tag = p.likelyPlotter ? " ★ plotter" : "";
              return (
                <option key={p.path} value={p.path}>
                  {p.path}
                  {p.manufacturer ? ` (${p.manufacturer})` : ""}
                  {vidPid}
                  {tag}
                </option>
              );
            })}
          </select>
        </div>
        <div className="row row-2col">
          <button className="secondary" onClick={refreshPorts}>Refresh</button>
          {!conn.connected ? (
            <button onClick={connect} disabled={!selectedPort}>Connect</button>
          ) : (
            <button className="danger" onClick={disconnect}>Disconnect</button>
          )}
        </div>
        {connStatus && <div className={`status ${connStatus.kind === "error" ? "error" : connStatus.kind === "warn" ? "warn" : ""}`}>{connStatus.msg}</div>}
        </div>

        <div className="section">
        <h2>Project</h2>
        <div className="project-buttons">
          <button
            className="secondary"
            onClick={onSaveCurrent}
            disabled={plotActive || !visibleSvg}
            title={visibleSvg ? "Save the current SVG + settings as a project" : "Load an SVG first"}
          >
            Save
          </button>
          <button className="secondary" onClick={() => setBrowseOpen(true)} disabled={plotActive} title="Open a saved project">
            Open
          </button>
        </div>
        </div>

        <div className="section">
        <h2>Page</h2>
        <div className="field-grid">
          <div className="field-grid-cell label">Width (in)</div>
          <div className="field-grid-cell">
            <NumberInput
              className="field-input"
              step="0.01" min="0.1" decimals={2}
              value={mmToIn(pageW)}
              onCommit={(v) => setPageW(inToMm(v))}
              disabled={plotActive}
            />
          </div>
          <div className="field-grid-cell label">Height (in)</div>
          <div className="field-grid-cell">
            <NumberInput
              className="field-input"
              step="0.01" min="0.1" decimals={2}
              value={mmToIn(pageH)}
              onCommit={(v) => setPageH(inToMm(v))}
              disabled={plotActive}
            />
          </div>
          <div className="field-grid-cell label">Background</div>
          <div className="field-grid-cell page-dims-bg">
            <input
              type="color"
              className="page-bg-swatch"
              value={pageBackground}
              onChange={(e) => setPageBackground(e.target.value)}
              title="Preview only — not plotted"
            />
            <button
              className="page-bg-reset"
              onClick={() => setPageBackground("#ffffff")}
              title="Reset to white"
              aria-label="Reset background to white"
            >
              <RefreshIcon />
            </button>
          </div>
        </div>
        </div>

        <div className="section">
        <h2>Calibration</h2>
        <div className="field-grid">
          <label className="field-grid-cell label" htmlFor="cb-testpattern">Test pattern</label>
          <div className="field-grid-cell">
            <select
              id="cb-testpattern"
              className="field-select"
              value={testPattern}
              onChange={(e) => setTestPattern(e.target.value)}
              disabled={plotActive}
            >
              <option value="none">None</option>
              {Object.entries(TEST_PATTERNS).map(([id, p]) => (
                <option key={id} value={id}>{p.label}</option>
              ))}
            </select>
          </div>
        </div>
        </div>

        <div className="section">
        <h2>SVG</h2>
        {parsed ? (
          <div
            className={`svg-card${dragHover ? " hover" : ""}${plotActive ? " disabled" : ""}`}
            onClick={plotActive ? undefined : () => fileInputRef.current?.click()}
            onDragOver={(e) => { if (plotActive) return; e.preventDefault(); setDragHover(true); }}
            onDragLeave={() => setDragHover(false)}
            onDrop={plotActive ? undefined : onDrop}
            title={plotActive ? "Can't replace while plotting" : "Click or drop to replace"}
          >
            {thumbUrl && (
              <img
                className="svg-thumb"
                src={thumbUrl}
                alt=""
                style={{ background: pageBackground }}
              />
            )}
            <div className="svg-card-meta">
              <span className="svg-filename" title={fileName || undefined}>
                {fileName || "Untitled.svg"}
              </span>
              <span className="svg-subline">
                {Math.round(parsed.naturalWidthMm)} × {Math.round(parsed.naturalHeightMm)} mm
              </span>
            </div>
            <button
              className="svg-remove"
              onClick={(e) => { e.stopPropagation(); clearSvg(); }}
              disabled={plotActive}
              title="Remove SVG"
              aria-label="Remove SVG"
            >✕</button>
          </div>
        ) : (
          <div
            className={`file-drop${dragHover ? " hover" : ""}${plotActive ? " disabled" : ""}`}
            onClick={plotActive ? undefined : () => fileInputRef.current?.click()}
            onDragOver={(e) => { if (plotActive) return; e.preventDefault(); setDragHover(true); }}
            onDragLeave={() => setDragHover(false)}
            onDrop={plotActive ? undefined : onDrop}
          >
            Drop SVG here · click to browse
          </div>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept=".svg,image/svg+xml"
          style={{ display: "none" }}
          onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); }}
        />

        {svgTree.length > 0 && (
          <div className={`${testPatternOn ? "dimmed" : ""}${plotActive ? " edits-locked" : ""}`.trim() || undefined}>
          <SvgTree
            nodes={svgTree}
            expanded={expandedKeys}
            hidden={hiddenKeys}
            labels={layerLabels}
            colors={layerColors}
            onExpand={(key) => setExpandedKeys((prev) => {
              const next = new Set(prev);
              next.has(key) ? next.delete(key) : next.add(key);
              return next;
            })}
            onHide={(key) => setHiddenKeys((prev) => {
              const next = new Set(prev);
              next.has(key) ? next.delete(key) : next.add(key);
              return next;
            })}
            onRename={(key, label) => setLayerLabels((prev) => {
              const next = { ...prev };
              if (label) next[key] = label;
              else delete next[key];
              return next;
            })}
            onColor={(key, color) => setLayerColors((prev) => {
              const next = { ...prev };
              if (color) next[key] = color;
              else delete next[key];
              return next;
            })}
          />
          </div>
        )}

        {parsed && (
          <div className={testPatternOn ? "dimmed" : undefined}>
            <div className="field-grid">
              <label className="field-grid-cell label" htmlFor="cb-previewthin">Preview as thin black lines</label>
              <div className="field-grid-cell">
                <input id="cb-previewthin" className="field-checkbox" type="checkbox"
                  checked={previewThinLines} onChange={(e) => setPreviewThinLines(e.target.checked)} />
              </div>
              <div className="field-grid-cell label">SVG width (mm)</div>
              <div className="field-grid-cell">
                <NumberInput className="field-input" step="0.1" live value={widthMm} onCommit={setWidthLocked} disabled={plotActive} />
              </div>
              <div className="field-grid-cell label">SVG height (mm)</div>
              <div className="field-grid-cell">
                <NumberInput className="field-input" step="0.1" live value={heightMm} onCommit={setHeightLocked} disabled={plotActive} />
              </div>
              <label className="field-grid-cell label" htmlFor="cb-lockcenter">Lock SVG to center</label>
              <div className="field-grid-cell">
                <input id="cb-lockcenter" className="field-checkbox" type="checkbox"
                  checked={lockCenter} onChange={(e) => setLockCenter(e.target.checked)} disabled={plotActive} />
              </div>
              <div className="field-grid-cell label">SVG offset X (mm)</div>
              <div className="field-grid-cell">
                <NumberInput className="field-input" step="0.5" decimals={1} value={offsetX} onCommit={setOffsetX} disabled={lockCenter || plotActive} />
              </div>
              <div className="field-grid-cell label">SVG offset Y (mm)</div>
              <div className="field-grid-cell">
                <NumberInput className="field-input" step="0.5" decimals={1} value={offsetY} onCommit={setOffsetY} disabled={lockCenter || plotActive} />
              </div>
              <div className="field-grid-cell label">Rotate 90 degrees</div>
              <div className="field-grid-cell">
                <button className="field-icon-btn" onClick={rotate90} disabled={plotActive} title="Rotate 90°" aria-label="Rotate 90 degrees">
                  <RefreshIcon />
                </button>
              </div>
            </div>
          </div>
        )}
        </div>

        {displayParsed && (
          <div className="section">
            <h2>Path modifications</h2>
            <div className="field-grid">
              <label className="field-grid-cell label" htmlFor="cb-reverse">Reverse (plot end → start)</label>
              <div className="field-grid-cell">
                <input id="cb-reverse" className="field-checkbox" type="checkbox"
                  checked={reversePaths} onChange={(e) => setReversePaths(e.target.checked)} disabled={plotActive} />
              </div>
              <label className="field-grid-cell label" htmlFor="cb-flipx">Flip X</label>
              <div className="field-grid-cell">
                <input id="cb-flipx" className="field-checkbox" type="checkbox" checked={flipX} onChange={(e) => setFlipX(e.target.checked)} disabled={plotActive} />
              </div>
              <label className="field-grid-cell label" htmlFor="cb-flipy">Flip Y</label>
              <div className="field-grid-cell">
                <input id="cb-flipy" className="field-checkbox" type="checkbox" checked={flipY} onChange={(e) => setFlipY(e.target.checked)} disabled={plotActive} />
              </div>
              <label className="field-grid-cell label" htmlFor="cb-swapxy">Swap X/Y</label>
              <div className="field-grid-cell">
                <input id="cb-swapxy" className="field-checkbox" type="checkbox" checked={swapXY} onChange={(e) => setSwapXY(e.target.checked)} disabled={plotActive} />
              </div>
            </div>
          </div>
        )}

      </aside>

      <main className="stage">
        <PageCanvas
          pageWidthMm={pageW}
          pageHeightMm={pageH}
          svg={visibleSvg}
          svgViewBoxWidth={displayParsed?.viewBoxWidth ?? 0}
          svgViewBoxHeight={displayParsed?.viewBoxHeight ?? 0}
          svgWidthMm={displayWidthMm}
          svgHeightMm={displayHeightMm}
          offsetXMm={displayOffsetX}
          offsetYMm={displayOffsetY}
          onOffsetChange={(x, y) => { if (testPatternOn || lockCenter || plotActive) return; setOffsetX(x); setOffsetY(y); }}
          lockedAspect={displayParsed ? displayParsed.naturalWidthMm / displayParsed.naturalHeightMm : null}
          onSizeChange={(w, h, ox, oy) => {
            if (testPatternOn || plotActive) return;
            setWidthMm(Math.round(w * 10) / 10);
            setHeightMm(Math.round(h * 10) / 10);
            setOffsetX(Math.round(ox * 10) / 10);
            setOffsetY(Math.round(oy * 10) / 10);
          }}
          plotPolylines={plotPolylines}
          plotPolylineIndex={progress?.polylineIndex ?? 0}
          plotSegmentIndex={progress?.segmentIndex ?? 0}
          plotPhase={progress?.phase ?? null}
          hoveredPolylineIndex={hoveredPolyline}
          pinnedPolylineIndex={pinnedStartIndex}
          thinLinePreview={previewThinLines}
          pageBackground={pageBackground}
        />
      </main>

      <aside className="sidebar sidebar-right">
        <div className="section">
        <h2>Pen speed</h2>
        <div className="field-grid">
          <div className="field-grid-cell label">Draw (mm/s)</div>
          <div className="field-grid-cell">
            <NumberInput className="field-input" min="1" value={drawSpeed} onCommit={setDrawSpeed} disabled={plotActive} />
          </div>
          <div className="field-grid-cell label">Travel (mm/s)</div>
          <div className="field-grid-cell">
            <NumberInput className="field-input" min="1" value={travelSpeed} onCommit={setTravelSpeed} disabled={plotActive} />
          </div>
          <div className="field-grid-cell label">Pen-down delay (ms)</div>
          <div className="field-grid-cell">
            <NumberInput className="field-input" min="0" step="10" value={penDownDelayMs} onCommit={setPenDownDelayMs} disabled={plotActive} />
          </div>
          <div className="field-grid-cell label">Pen-up delay (ms)</div>
          <div className="field-grid-cell">
            <NumberInput className="field-input" min="0" step="10" value={penUpDelayMs} onCommit={setPenUpDelayMs} disabled={plotActive} />
          </div>
          <div className="field-grid-cell label" title={zHint}>Pen-up Z</div>
          <div className="field-grid-cell">
            <NumberInput className="field-input" min="0" max="10" step="0.5" value={penUpZ} onCommit={setPenUpZ} disabled={zFieldsDisabled || plotActive} title={zHint} />
          </div>
          <div className="field-grid-cell label" title={zHint}>Pen-down Z</div>
          <div className="field-grid-cell">
            <NumberInput className="field-input" min="0" max="10" step="0.5" value={penDownZ} onCommit={setPenDownZ} disabled={zFieldsDisabled || plotActive} title={zHint} />
          </div>
          <div className="field-grid-cell label" title={zHint}>Pen speed up/down (mm/s)</div>
          <div className="field-grid-cell">
            <NumberInput
              className="field-input"
              min="1" step="1" decimals={1}
              value={penSpeedMmPerMin / 60}
              onCommit={(v) => setPenSpeedMmPerMin(Math.max(1, Math.round(v * 60)))}
              disabled={zFieldsDisabled || plotActive}
              title={zHint}
            />
          </div>
          <div className="field-grid-cell label" title={servoHint}>Pen-up height (%)</div>
          <div className="field-grid-cell">
            <NumberInput className="field-input" min="0" max="100" step="1" value={penUpPercent} onCommit={setPenUpPercent} disabled={servoFieldsDisabled || plotActive} title={servoHint} />
          </div>
          <div className="field-grid-cell label" title={servoHint}>Pen-down height (%)</div>
          <div className="field-grid-cell">
            <NumberInput className="field-input" min="0" max="100" step="1" value={penDownPercent} onCommit={setPenDownPercent} disabled={servoFieldsDisabled || plotActive} title={servoHint} />
          </div>
        </div>
        </div>

        <div className="section">
        <h2>Optimizations</h2>
        <div className={testPatternOn ? "dimmed" : undefined}>
          <div className="field-grid">
            <label className="field-grid-cell label" htmlFor="cb-optimize">Optimize paths</label>
            <div className="field-grid-cell">
              <input id="cb-optimize" className="field-checkbox" type="checkbox"
                checked={optimizePaths} onChange={(e) => setOptimizePaths(e.target.checked)} disabled={plotActive || !displayParsed} />
            </div>
          </div>
          {testPatternOn ? (
            <div className="optimize-summary">
              <div className="muted">Optimization disabled during calibration plots</div>
            </div>
          ) : displayParsed && optimizePaths && (
            <div className="optimize-summary">
              {optimizeLoading && !optimizeStats && <div className="muted">Analyzing…</div>}
              {optimizeStats && <OptimizeSummary stats={optimizeStats} />}
            </div>
          )}
        </div>
        </div>

        <div className="section section-grow">
        <h2>Instructions</h2>
        <div className="instr-panel">
          <InstructionList
            polylines={plotPolylines}
            loading={planLoading}
            currentIndex={progress?.polylineIndex ?? 0}
            drawing={plotting || paused}
            hoveredIndex={hoveredPolyline}
            onHover={setHoveredPolyline}
            pinnedIndex={pinnedStartIndex}
            onPin={(i) => setPinnedStartIndex((prev) => (prev === i ? null : i))}
            pinDisabled={!conn.connected || !displayParsed || plotActive}
          />
        </div>
        </div>

        <div className="section">
        <h2>Controls</h2>
        {!conn.connected && (
          <div className="status warn ctrl-disabled-note">Disabled: No Plotter Connected</div>
        )}
        <div className="ctrl-row">
          <button className="secondary" onClick={home} disabled={!conn.connected || plotActive}>Go to origin</button>
          <button className="secondary" onClick={motorsOff} disabled={!conn.connected || plotActive}>Motors off</button>
        </div>
        <div className="ctrl-row">
          <button className="secondary" onClick={penUp} disabled={!conn.connected || plotActive}>Pen up</button>
          <button className="secondary" onClick={penDown} disabled={!conn.connected || plotActive}>Pen down</button>
        </div>
        <div className="ctrl-plot">
          {!plotting && !paused ? (
            <button
              onClick={() => { setOriginConfirmed(false); setOriginConfirmOpen(true); }}
              disabled={!conn.connected || !displayParsed}
            >
              {hasPin ? `Resume from #${pinIndex + 1}` : "Plot"}
            </button>
          ) : paused ? (
            <>
              <button onClick={onResume} disabled={resumable && !conn.connected}>
                {resumable ? "Resume…" : "Resume"}
              </button>
              <button className="danger" onClick={cancel}>{resumable ? "Discard" : "Cancel"}</button>
            </>
          ) : (
            <>
              <button className="secondary" onClick={pause}>Pause</button>
              <button className="danger" onClick={cancel}>Cancel</button>
            </>
          )}
        </div>

        {analysis && (
          <AnalysisOverlay
            analysis={analysis}
            elapsedMs={analysisElapsedMs}
            optimizePaths={optimizePaths}
            onCancel={cancelAnalysis}
            onContinue={finishAnalysis}
          />
        )}

        <Modal
          open={originConfirmOpen}
          onClose={() => setOriginConfirmOpen(false)}
          title={hasPin ? "Resume from a start point" : "Set origin before plotting"}
        >
          {hasPin ? (
            <p className="modal-text">
              Place the pen over the <strong>circled point</strong> (the end of
              the last drawn stroke), then confirm.
            </p>
          ) : (
            <p className="modal-text">
              Move the pen to the <strong>top-left corner (0,0)</strong> of your
              page and confirm it's positioned there. The plot starts from this
              point.
            </p>
          )}
          {originConfirmed && (
            <p className="modal-origin-set">
              {hasPin
                ? `✓ Start point set at segment #${pinIndex + 1}.`
                : "✓ Origin set at the current position."}
            </p>
          )}
          <div className="modal-actions">
            <button
              className="secondary"
              onClick={async () => {
                try {
                  if (hasPin) {
                    if (!visibleSvg) throw new Error("No visible content to plot");
                    const r = await api.setStartPoint(visibleSvg, { ...plotOptions, startPolylineIndex: pinIndex });
                    setOriginConfirmed(true);
                    setStatus({ msg: `Start point set at segment #${(r.index ?? pinIndex) + 1}`, kind: "ok" });
                  } else {
                    await api.setOrigin();
                    setOriginConfirmed(true);
                    setStatus({ msg: "Origin set at current position", kind: "ok" });
                  }
                } catch (e) {
                  setStatus({ msg: (e as Error).message, kind: "error" });
                }
              }}
            >
              {hasPin ? "Confirm start point" : "Set origin here"}
            </button>
            <button
              disabled={!originConfirmed}
              title={originConfirmed ? undefined : (hasPin ? "Set the start point first" : "Set the origin first")}
              onClick={() => { setOriginConfirmOpen(false); plot(hasPin ? pinIndex : 0); }}
            >
              Begin plot
            </button>
          </div>
        </Modal>

        <Modal
          open={nameModal !== null}
          onClose={() => setNameModal(null)}
          title={nameModal?.mode === "rename" ? "Rename setup" : "Save setup"}
        >
          <input
            className="setup-name-input"
            autoFocus
            value={nameModal?.value ?? ""}
            onChange={(e) => setNameModal((m) => (m ? { ...m, value: e.target.value } : m))}
            onKeyDown={(e) => { if (e.key === "Enter") confirmName(); }}
            placeholder="Setup name"
          />
          <div className="modal-actions">
            <button className="secondary" onClick={() => setNameModal(null)}>Cancel</button>
            <button disabled={!nameModal?.value.trim()} onClick={confirmName}>
              {nameModal?.mode === "rename" ? "Rename" : "Save"}
            </button>
          </div>
        </Modal>

        <Modal open={deleteModal !== null} onClose={() => setDeleteModal(null)} title="Delete project">
          <p className="modal-text">
            Delete <strong>{deleteModal?.name}</strong>? This can't be undone.
          </p>
          <div className="modal-actions">
            <button className="secondary" onClick={() => setDeleteModal(null)}>Cancel</button>
            <button onClick={confirmDelete}>Delete</button>
          </div>
        </Modal>

        <Modal open={browseOpen} onClose={() => setBrowseOpen(false)} title="Open project">
          <SetupsBrowser
            setups={setups}
            loading={setupsLoading}
            onLoad={(id) => { setBrowseOpen(false); onLoadSetup(id); }}
            onRename={(id, currentName) => setNameModal({ mode: "rename", id, value: currentName })}
            onDuplicate={onDuplicateSetup}
            onDelete={(id, name) => setDeleteModal({ id, name })}
            disabled={plotActive}
          />
        </Modal>

        <Modal open={resumeAlignOpen} onClose={() => setResumeAlignOpen(false)} title="Resume interrupted plot">
          <p className="modal-text">
            This plot was interrupted at <strong>stroke {(progress?.polylineIndex ?? 0) + 1} of {progress?.polylineCount ?? 0}</strong>.
            Place the pen over the <strong>end of the last drawn stroke</strong>, confirm the
            alignment, then resume. The plot continues from where it left off.
          </p>
          {resumeAligned && <p className="modal-origin-set">✓ Pen aligned. Ready to resume.</p>}
          <div className="modal-actions">
            <button className="secondary" onClick={confirmResumeAlign} disabled={!conn.connected}>
              Confirm alignment
            </button>
            <button
              disabled={!resumeAligned}
              title={resumeAligned ? undefined : "Confirm the pen alignment first"}
              onClick={doResumePlot}
            >
              Resume plot
            </button>
          </div>
        </Modal>

        {progress && (
          <>
            <div className="status">
              {progress.phase}: {progressIndexDisplay}/{progress.polylineCount}
              {elapsedMs !== null && ` · ${fmtElapsed(elapsedMs)}`}
            </div>
            <div className="progress-bar"><div style={{ width: `${progressPct}%` }} /></div>
          </>
        )}
        {status && <div className={`status ${status.kind === "error" ? "error" : status.kind === "warn" ? "warn" : ""}`}>{status.msg}</div>}
        </div>
      </aside>
    </div>
  );
}
