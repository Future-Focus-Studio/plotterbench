import { parse, INode } from "svgson";
import { svgPathProperties } from "svg-path-properties";

export type Point = { x: number; y: number };
export type Polyline = Point[];

// Affine matrix [a, b, c, d, e, f] → (x', y') = (a*x + c*y + e, b*x + d*y + f)
// The matrix helpers below are exported for unit testing (svg-matrix.test.ts);
// they are pure and have no other external consumers.
export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export function multiply(m1: Matrix, m2: Matrix): Matrix {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

export function apply(m: Matrix, p: Point): Point {
  const [a, b, c, d, e, f] = m;
  return { x: a * p.x + c * p.y + e, y: b * p.x + d * p.y + f };
}

export function parseTransform(str: string | undefined): Matrix {
  if (!str) return IDENTITY;
  let m: Matrix = IDENTITY;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(str))) {
    const fn = match[1];
    const args = match[2]
      .split(/[ ,]+/)
      .map((s) => parseFloat(s))
      .filter((n) => !Number.isNaN(n));
    let next: Matrix = IDENTITY;
    if (fn === "matrix" && args.length === 6) {
      next = args as Matrix;
    } else if (fn === "translate") {
      next = [1, 0, 0, 1, args[0] ?? 0, args[1] ?? 0];
    } else if (fn === "scale") {
      const sx = args[0] ?? 1;
      const sy = args[1] ?? sx;
      next = [sx, 0, 0, sy, 0, 0];
    } else if (fn === "rotate") {
      const a = ((args[0] ?? 0) * Math.PI) / 180;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      if (args.length === 3) {
        const cx = args[1];
        const cy = args[2];
        const t1: Matrix = [1, 0, 0, 1, cx, cy];
        const r: Matrix = [cos, sin, -sin, cos, 0, 0];
        const t2: Matrix = [1, 0, 0, 1, -cx, -cy];
        next = multiply(multiply(t1, r), t2);
      } else {
        next = [cos, sin, -sin, cos, 0, 0];
      }
    } else if (fn === "skewX") {
      next = [1, 0, Math.tan(((args[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
    } else if (fn === "skewY") {
      next = [1, Math.tan(((args[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
    }
    m = multiply(m, next);
  }
  return m;
}

export interface ViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Parse a `viewBox` attribute; null unless it holds 4 finite numbers. */
export function parseViewBox(str: string | undefined): ViewBox | null {
  if (!str) return null;
  const parts = str.trim().split(/[\s,]+/).map((n) => parseFloat(n));
  if (parts.length !== 4 || !parts.every((n) => Number.isFinite(n))) return null;
  return { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
}

/**
 * Parse an SVG length attribute to user units. A percentage resolves against
 * `pct` (the relevant parent-viewport dimension); parseFloat alone would read
 * "50%" as 50 user units and bake a wrong scale. Returns null when absent or
 * unusable.
 */
function parseLength(str: string | undefined, pct: number | null = null): number | null {
  if (str === undefined) return null;
  const s = str.trim();
  if (!s) return null;
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return null;
  if (!s.endsWith("%")) return n;
  return pct === null ? null : (n / 100) * pct;
}

/** The valid `preserveAspectRatio` align keywords (SVG 2 §8.9). */
const PRESERVE_ASPECT_ALIGNS = new Set([
  "none",
  "xMinYMin", "xMidYMin", "xMaxYMin",
  "xMinYMid", "xMidYMid", "xMaxYMid",
  "xMinYMax", "xMidYMax", "xMaxYMax",
]);

/** Size of a viewport in the user units of the space it is expressed in. */
export interface ViewportSize {
  width: number;
  height: number;
}

export interface ViewportOptions {
  /**
   * The viewport this element sits in. Resolves percentage lengths and supplies
   * the 100% default for a missing width/height.
   */
  parent: ViewportSize;
  /** width/height from a <use>, which override the target's own (SVG 1.1 §5.6). */
  width?: number | null;
  height?: number | null;
  /** Whether the element's own x/y attributes position the viewport. */
  includeXY?: boolean;
}

/**
 * Resolve an element that introduces a viewport — a nested <svg>, or an
 * <svg>/<symbol> rendered through <use>. Returns the CTM mapping its viewBox
 * user-space onto its viewport rect per SVG 1.1 §7.7 (translate(x, y) → viewBox
 * scale → preserveAspectRatio alignment), plus the viewport its children see.
 *
 * Validated against a browser's getScreenCTM() for meet/slice/none, the
 * xMid/xMax/YMid/YMax alignments, viewBox origin offsets, and percentage sizes
 * — the raster preview (web/src/PageCanvas.tsx) is the reference here, since
 * matching it is what makes the plot match what the operator sees.
 *
 * The ROOT <svg> is deliberately not passed here: its viewBox is consumed
 * downstream by the page-fit stage (planPolylines), so baking it in as well
 * would double-apply it.
 */
export function resolveViewport(
  node: INode,
  opts: ViewportOptions,
): { matrix: Matrix; viewport: ViewportSize } {
  const a = node.attributes || {};
  const parent = opts.parent;
  const includeXY = opts.includeXY ?? true;
  const x = includeXY ? parseLength(a.x, parent.width) ?? 0 : 0;
  const y = includeXY ? parseLength(a.y, parent.height) ?? 0 : 0;

  // Absent width/height default to 100% of the parent viewport; a <use>'s own
  // width/height take precedence over the target's.
  const w = opts.width ?? parseLength(a.width, parent.width) ?? parent.width;
  const h = opts.height ?? parseLength(a.height, parent.height) ?? parent.height;

  const vb = parseViewBox(a.viewBox);
  // No viewBox → no new user-space scale; children are offset by the viewport
  // origin and see this element's own viewport size.
  if (!vb || vb.width <= 0 || vb.height <= 0) {
    return { matrix: [1, 0, 0, 1, x, y], viewport: { width: w, height: h } };
  }

  // A viewBox redefines the user space children are measured in, so it — not
  // the viewport rect — is what their percentages resolve against.
  const viewport: ViewportSize = { width: vb.width, height: vb.height };

  // A degenerate viewport rect yields no scale; keep the origin offset only.
  if (!(w > 0) || !(h > 0)) {
    return { matrix: [1, 0, 0, 1, x - vb.x, y - vb.y], viewport };
  }

  // An unrecognised align — including SVG 1.1's "defer", which SVG 2 dropped —
  // makes the whole value invalid and falls back to the "xMidYMid meet"
  // default. Verified: Chrome renders `preserveAspectRatio="defer none"` on a
  // nested <svg> as xMidYMid meet, not as none.
  const par = (a.preserveAspectRatio || "").trim().split(/\s+/);
  const align = PRESERVE_ASPECT_ALIGNS.has(par[0]) ? par[0] : "xMidYMid";
  const slice = align === par[0] && par[1] === "slice";

  let sx = w / vb.width;
  let sy = h / vb.height;
  if (align !== "none") {
    // Uniform scale: "meet" fits the whole viewBox inside the viewport,
    // "slice" covers the viewport and overflows.
    sx = sy = slice ? Math.max(sx, sy) : Math.min(sx, sy);
  }

  let tx = x - vb.x * sx;
  let ty = y - vb.y * sy;
  if (align !== "none") {
    // Distribute the leftover (meet) or overflow (slice) per the alignment.
    if (align.includes("xMid")) tx += (w - vb.width * sx) / 2;
    else if (align.includes("xMax")) tx += w - vb.width * sx;
    if (align.includes("YMid")) ty += (h - vb.height * sy) / 2;
    else if (align.includes("YMax")) ty += h - vb.height * sy;
  }

  return { matrix: [sx, 0, 0, sy, tx, ty], viewport };
}

function samplePath(d: string, tolerance: number): Polyline {
  const props = new svgPathProperties(d);
  const total = props.getTotalLength();
  if (total === 0) return [];
  const n = Math.max(2, Math.ceil(total / Math.max(0.05, tolerance)));
  const pts: Polyline = [];
  for (let i = 0; i <= n; i++) {
    const p = props.getPointAtLength((i / n) * total);
    pts.push({ x: p.x, y: p.y });
  }
  // These are curve samples, so de-spike them (see dropChordSpikes).
  return dropChordSpikes(pts);
}

// Number of parameters consumed per command letter.
const CMD_ARG_COUNT: Record<string, number> = {
  M: 2, L: 2, H: 1, V: 1, Z: 0,
  C: 6, S: 4, Q: 4, T: 2, A: 7,
};

// Tokenize a path d attribute into [command, args] pairs, expanding implicit
// repetition (e.g. "L 1,2 3,4" → two L commands) and converting post-M
// implicit lineto sequences to L/l.
function parseCmds(d: string): [string, number[]][] {
  const result: [string, number[]][] = [];
  const cmdRe = /([MLHVCSQTAZmlhvcsqtaz])([^MLHVCSQTAZmlhvcsqtaz]*)/g;
  const numRe = /[+-]?(?:\d*\.\d+|\d+\.?)(?:[eE][+-]?\d+)?/g;
  let m: RegExpExecArray | null;
  while ((m = cmdRe.exec(d))) {
    const letter = m[1];
    const upper = letter.toUpperCase();
    const nums: number[] = [];
    let nm: RegExpExecArray | null;
    numRe.lastIndex = 0;
    while ((nm = numRe.exec(m[2]))) nums.push(parseFloat(nm[0]));
    const n = CMD_ARG_COUNT[upper] ?? 0;
    if (n === 0) {
      result.push([letter, []]);
    } else if (nums.length === 0) {
      result.push([letter, []]);
    } else {
      let first = true;
      for (let i = 0; i + n <= nums.length; i += n) {
        let cmd = letter;
        if (!first && upper === "M") cmd = letter === "M" ? "L" : "l";
        result.push([cmd, nums.slice(i, i + n)]);
        first = false;
      }
    }
  }
  return result;
}

// Flatten a path d string into polylines, emitting straight-command endpoints
// directly and sampling only genuinely curved segments. This avoids the
// serial-command explosion that happens when every segment of a straight path
// is uniformly re-sampled at small intervals.
function flattenPathD(d: string, tolerance: number): Polyline[] {
  const polylines: Polyline[] = [];
  let current: Polyline = [];
  let cx = 0, cy = 0, startX = 0, startY = 0;
  // Last control point, needed to reflect for S and T commands.
  let lastCtrlX = 0, lastCtrlY = 0, lastCurveCmd = "";

  const flush = () => {
    if (current.length >= 2) polylines.push(current);
    current = [];
  };

  const addPt = (x: number, y: number) => {
    const p = current[current.length - 1];
    if (!p || Math.abs(p.x - x) > 1e-9 || Math.abs(p.y - y) > 1e-9)
      current.push({ x, y });
  };

  // Sample a single curve segment expressed as absolute SVG command(s)
  // starting at (cx, cy) and ending at (ex, ey).
  const sampleSeg = (segD: string, ex: number, ey: number) => {
    const props = new svgPathProperties(`M ${cx},${cy} ${segD}`);
    const total = props.getTotalLength();
    if (total === 0) { addPt(ex, ey); return; }
    const n = Math.max(1, Math.ceil(total / Math.max(0.05, tolerance)));
    // Collect this segment's samples (with the start point for context and the
    // exact endpoint), de-spike them, then emit. Spike filtering is confined to
    // curve samples here — straight commands never pass through sampleSeg, so a
    // legitimately long straight segment can't be mistaken for a sampling spike.
    const seg: Polyline = [{ x: cx, y: cy }];
    for (let i = 1; i <= n; i++) {
      const p = props.getPointAtLength((i / n) * total);
      seg.push({ x: p.x, y: p.y });
    }
    seg.push({ x: ex, y: ey });
    const cleaned = dropChordSpikes(seg);
    for (let i = 1; i < cleaned.length; i++) addPt(cleaned[i].x, cleaned[i].y);
  };

  for (const [cmd, args] of parseCmds(d)) {
    const upper = cmd.toUpperCase();
    const rel = cmd !== upper;
    const ox = rel ? cx : 0;
    const oy = rel ? cy : 0;
    let isCurve = false;

    switch (upper) {
      case "M": {
        flush();
        cx = ox + args[0]; cy = oy + args[1];
        startX = cx; startY = cy;
        current = [{ x: cx, y: cy }];
        break;
      }
      case "L": {
        cx = ox + args[0]; cy = oy + args[1];
        addPt(cx, cy);
        break;
      }
      case "H": {
        cx = ox + args[0];
        addPt(cx, cy);
        break;
      }
      case "V": {
        cy = oy + args[0];
        addPt(cx, cy);
        break;
      }
      case "Z": {
        addPt(startX, startY);
        flush();
        cx = startX; cy = startY;
        break;
      }
      case "C": {
        const [x1, y1, x2, y2, x, y] = rel
          ? args.map((v, i) => v + (i % 2 === 0 ? cx : cy))
          : args;
        sampleSeg(`C ${x1},${y1} ${x2},${y2} ${x},${y}`, x, y);
        lastCtrlX = x2; lastCtrlY = y2;
        cx = x; cy = y; isCurve = true;
        break;
      }
      case "S": {
        const rx = ["C", "S"].includes(lastCurveCmd) ? 2 * cx - lastCtrlX : cx;
        const ry = ["C", "S"].includes(lastCurveCmd) ? 2 * cy - lastCtrlY : cy;
        const [x2, y2, x, y] = rel
          ? [ox + args[0], oy + args[1], ox + args[2], oy + args[3]]
          : args;
        sampleSeg(`C ${rx},${ry} ${x2},${y2} ${x},${y}`, x, y);
        lastCtrlX = x2; lastCtrlY = y2;
        cx = x; cy = y; isCurve = true;
        break;
      }
      case "Q": {
        const [x1, y1, x, y] = rel
          ? [ox + args[0], oy + args[1], ox + args[2], oy + args[3]]
          : args;
        sampleSeg(`Q ${x1},${y1} ${x},${y}`, x, y);
        lastCtrlX = x1; lastCtrlY = y1;
        cx = x; cy = y; isCurve = true;
        break;
      }
      case "T": {
        const rx = ["Q", "T"].includes(lastCurveCmd) ? 2 * cx - lastCtrlX : cx;
        const ry = ["Q", "T"].includes(lastCurveCmd) ? 2 * cy - lastCtrlY : cy;
        const [x, y] = rel ? [ox + args[0], oy + args[1]] : args;
        sampleSeg(`Q ${rx},${ry} ${x},${y}`, x, y);
        lastCtrlX = rx; lastCtrlY = ry;
        cx = x; cy = y; isCurve = true;
        break;
      }
      case "A": {
        const [rx, ry, xRot, laf, sf] = args;
        const [x, y] = rel ? [ox + args[5], oy + args[6]] : [args[5], args[6]];
        sampleSeg(`A ${rx},${ry} ${xRot} ${laf} ${sf} ${x},${y}`, x, y);
        cx = x; cy = y; isCurve = true;
        break;
      }
    }

    if (isCurve) lastCurveCmd = upper;
    else if (upper !== "M") lastCurveCmd = "";
  }

  flush();
  return polylines;
}

function polylineFromPoints(str: string | undefined): Polyline {
  if (!str) return [];
  return str
    .trim()
    .split(/[\s,]+/)
    .reduce<number[]>((acc, v) => {
      const n = parseFloat(v);
      if (!Number.isNaN(n)) acc.push(n);
      return acc;
    }, [])
    .reduce<Polyline>((acc, _, i, arr) => {
      if (i % 2 === 0 && i + 1 < arr.length) acc.push({ x: arr[i], y: arr[i + 1] });
      return acc;
    }, []);
}

function shapeToPathD(node: INode): string | null {
  const a = node.attributes;
  switch (node.name) {
    case "line": {
      const x1 = +a.x1, y1 = +a.y1, x2 = +a.x2, y2 = +a.y2;
      return `M${x1},${y1} L${x2},${y2}`;
    }
    case "rect": {
      const x = +a.x || 0, y = +a.y || 0, w = +a.width, h = +a.height;
      return `M${x},${y} h${w} v${h} h${-w} Z`;
    }
    case "circle": {
      const cx = +a.cx, cy = +a.cy, r = +a.r;
      return `M${cx - r},${cy} a${r},${r} 0 1,0 ${2 * r},0 a${r},${r} 0 1,0 ${-2 * r},0 Z`;
    }
    case "ellipse": {
      const cx = +a.cx, cy = +a.cy, rx = +a.rx, ry = +a.ry;
      return `M${cx - rx},${cy} a${rx},${ry} 0 1,0 ${2 * rx},0 a${rx},${ry} 0 1,0 ${-2 * rx},0 Z`;
    }
    default:
      return null;
  }
}

// Elements that define resources but never render themselves. Anything inside
// one of these is a template (gradient stops, clip shapes, filter primitives,
// marker glyphs, etc.) and must NOT be plotted. Also includes metadata and
// Inkscape's <plotdata> extension.
const NON_RENDERING_TAGS = new Set([
  "defs",
  "clippath",
  "mask",
  "symbol",
  "pattern",
  "marker",
  "filter",
  "style",
  "metadata",
  "title",
  "desc",
  "script",
  "lineargradient",
  "radialgradient",
  "foreignobject",
  "plotdata",
]);

/** Parse an inline `style` attribute into a property → value map. */
function parseStyle(style: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!style) return out;
  for (const decl of style.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const key = decl.slice(0, i).trim().toLowerCase();
    if (key) out[key] = decl.slice(i + 1).trim();
  }
  return out;
}

/**
 * Resolve a CSS presentation property, honouring the precedence the browser
 * uses: an inline `style` declaration wins over the presentation attribute.
 * (Full <style> stylesheet/selector cascade is not supported — see README.)
 */
function cssProp(node: INode, name: string): string | undefined {
  return parseStyle(node.attributes?.style)[name] ?? node.attributes?.[name];
}

/**
 * svg-path-properties occasionally returns a regression — a single sample that
 * jumps off-curve and back — when asked for very dense samples. We can't
 * always lower density (callers may legitimately request fine sampling), so
 * we filter the output: any chord more than 10× the median chord of the
 * polyline AND larger than 1 unit is treated as a spike and the offending
 * point is dropped. Real curves don't produce isolated 10× chord jumps.
 *
 * IMPORTANT: only call this on the samples of a single curve segment/shape,
 * never on straight-line geometry. A sampling spike is geometrically
 * indistinguishable from a legitimately long straight segment (e.g. the tall
 * riser of a steep staircase), so applying this to L/H/V polylines would drop
 * real corners and collapse them into straight lines.
 */
function dropChordSpikes(pts: Polyline): Polyline {
  if (pts.length < 4) return pts;
  const chords: number[] = new Array(pts.length - 1);
  for (let i = 1; i < pts.length; i++) {
    chords[i - 1] = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  const sorted = [...chords].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  if (median <= 0) return pts;
  const threshold = Math.max(median * 10, 1);
  const out: Polyline = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    if (chords[i - 1] > threshold) continue; // skip the suspect endpoint
    out.push(pts[i]);
  }
  return out;
}

export interface FlattenOptions {
  /**
   * Max chord length when sampling curves, in physical millimetres.
   * The flattener converts this to SVG user units using `mmPerUnit`.
   * Default 0.25mm — fine enough for smooth pen output, coarse enough to
   * keep the planner buffer happy.
   */
  maxChordMm?: number;
  /**
   * Conversion factor from SVG user units to physical millimetres on the
   * plot. Defaults to 1 (which is right for SVGs already drawn in mm).
   * For an SVG with viewBox `0 0 1000 1000` rendered onto a 200mm-wide
   * page, this is 200/1000 = 0.2.
   */
  mmPerUnit?: number;
  /**
   * Direct user-unit override for the sampling chord. If set, takes
   * precedence over maxChordMm/mmPerUnit. Mostly for tests.
   */
  toleranceUu?: number;
}

export interface FlattenResult {
  polylines: Polyline[];
  /** Source viewport in SVG user units (used for fitting into a page). */
  viewBox: { x: number; y: number; width: number; height: number };
}

export async function flattenSvg(svgText: string, opts: FlattenOptions = {}): Promise<FlattenResult> {
  const maxChordMm = opts.maxChordMm ?? 0.25;
  const mmPerUnit = opts.mmPerUnit ?? 1;
  // Floor at 0.05 user-units to avoid pathological cases where mmPerUnit is
  // huge (tiny SVG scaled up). svg-path-properties starts producing precision
  // spikes when asked for >~10k samples per segment, so we also cap density
  // from below at the consumer level (see drop-spikes filter).
  const tolerance = opts.toleranceUu ?? Math.max(0.05, maxChordMm / Math.max(mmPerUnit, 1e-9));
  const root = await parse(svgText);

  let viewBox = { x: 0, y: 0, width: 100, height: 100 };
  const rootVb = parseViewBox(root.attributes.viewBox);
  if (rootVb) {
    viewBox = rootVb;
  } else if (root.attributes.width && root.attributes.height) {
    viewBox = {
      x: 0,
      y: 0,
      width: parseFloat(root.attributes.width) || 100,
      height: parseFloat(root.attributes.height) || 100,
    };
  }

  const polylines: Polyline[] = [];

  // Index every element with an id so <use> can resolve references — including
  // targets inside <defs>/<symbol>, which normal traversal deliberately skips.
  const idMap = new Map<string, INode>();
  const indexIds = (node: INode) => {
    const id = node.attributes?.id;
    if (id) idMap.set(id, node);
    for (const child of node.children || []) indexIds(child);
  };
  indexIds(root);

  // Bound <use> expansion so a self/mutually-referential <use> can't recurse
  // forever (real documents nest only a handful deep).
  const MAX_USE_DEPTH = 16;

  const visit = (
    node: INode,
    parentTransform: Matrix,
    visible: boolean,
    useDepth: number,
    viewport: ViewportSize,
  ) => {
    const tag = node.name?.toLowerCase();
    // Skip non-rendering containers AND all their descendants. Otherwise the
    // flattener will plot shapes defined inside <defs>, <clipPath>, etc.
    if (tag && NON_RENDERING_TAGS.has(tag)) return;

    // display:none removes the element and its whole subtree from rendering.
    if (cssProp(node, "display") === "none") return;

    // visibility inherits but a descendant can re-enable it, so thread the
    // effective value down rather than pruning the subtree.
    const vis = cssProp(node, "visibility");
    const nodeVisible =
      vis === "hidden" || vis === "collapse" ? false : vis === "visible" ? true : visible;

    let t = multiply(parentTransform, parseTransform(node.attributes?.transform));

    // A NON-root <svg> establishes a new viewport: its x/y, viewBox and
    // preserveAspectRatio map its children's user-space into a rect of the
    // parent's space. Without this the tiles of a composited/tiled SVG all
    // collapse into their raw inner coordinates in one corner of the page.
    // The root's viewBox is handled downstream by the page-fit stage, so it
    // must not be composed here.
    let childViewport = viewport;
    if (tag === "svg" && node !== root) {
      const vp = resolveViewport(node, { parent: viewport });
      t = multiply(t, vp.matrix);
      childViewport = vp.viewport;
    }

    if (tag === "use") {
      expandUse(node, t, nodeVisible, useDepth, viewport);
      return;
    }

    let raw: Polyline[] = [];

    if (node.name === "path" && node.attributes.d) {
      raw = flattenPathD(node.attributes.d, tolerance);
    } else if (node.name === "polyline" || node.name === "polygon") {
      const pts = polylineFromPoints(node.attributes.points);
      if (pts.length) {
        if (node.name === "polygon" && pts.length > 1) pts.push(pts[0]);
        raw = [pts];
      }
    } else if (node.name === "line") {
      const a = node.attributes;
      raw = [[{ x: +a.x1, y: +a.y1 }, { x: +a.x2, y: +a.y2 }]];
    } else if (node.name === "rect") {
      const a = node.attributes;
      const x = +a.x || 0, y = +a.y || 0, w = +a.width, h = +a.height;
      raw = [[
        { x, y },
        { x: x + w, y },
        { x: x + w, y: y + h },
        { x, y: y + h },
        { x, y },
      ]];
    } else {
      const d = shapeToPathD(node);
      if (d) raw = [samplePath(d, tolerance)];
    }

    // Geometry of an invisible element is dropped, but we still recurse: a
    // hidden group can contain a child that turns visibility back on. Spike
    // filtering already happened at the curve samplers (sampleSeg/samplePath),
    // so straight-line geometry — including steep staircases whose risers are
    // far longer than the median chord — is emitted exactly as authored.
    if (nodeVisible) {
      for (const pl of raw) {
        // Drop non-finite points before they reach the output. Inline shape
        // handlers (rect/line above) build points directly from attributes, so
        // an unsupported value like rect width="100%" coerces to NaN; a NaN
        // coordinate JSON-serializes to null on the way to the client (crashing
        // the preview) and would emit a garbage move to the device.
        const clean = pl.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
        if (clean.length < 2) continue;
        polylines.push(clean.map((p) => apply(t, p)));
      }
    }

    for (const child of node.children || []) visit(child, t, nodeVisible, useDepth, childViewport);
  };

  // Render a <use> by drawing its referenced element as if cloned in place.
  const expandUse = (
    node: INode,
    baseTransform: Matrix,
    visible: boolean,
    useDepth: number,
    viewport: ViewportSize,
  ) => {
    if (useDepth >= MAX_USE_DEPTH) return;
    const href = node.attributes?.href ?? node.attributes?.["xlink:href"];
    if (!href || !href.startsWith("#")) return;
    const target = idMap.get(href.slice(1));
    if (!target) return;

    // x/y on <use> are an extra translation applied after the use's transform.
    const x = parseLength(node.attributes?.x, viewport.width) ?? 0;
    const y = parseLength(node.attributes?.y, viewport.height) ?? 0;
    const t = x || y ? multiply(baseTransform, [1, 0, 0, 1, x, y] as Matrix) : baseTransform;

    const targetTag = target.name?.toLowerCase();
    if (targetTag === "symbol" || targetTag === "svg") {
      // <symbol>/<svg> never render on their own, but a <use> renders content.
      // Both establish a viewport, so the target's own viewBox has to be mapped
      // here — visit() only does that for an <svg> it reaches by traversal, and
      // we hand it the target's children rather than the target itself.
      // width/height on the <use> override the target's own (SVG 1.1 §5.6); a
      // <symbol> takes no x/y, whereas a referenced <svg> keeps its own.
      const vp = resolveViewport(target, {
        parent: viewport,
        width: parseLength(node.attributes?.width, viewport.width),
        height: parseLength(node.attributes?.height, viewport.height),
        includeXY: targetTag === "svg",
      });
      const tt = multiply(t, vp.matrix);
      for (const child of target.children || []) visit(child, tt, visible, useDepth + 1, vp.viewport);
    } else {
      visit(target, t, visible, useDepth + 1, viewport);
    }
  };

  // The root viewBox defines the user space its children are measured in, so it
  // is the viewport their percentage lengths resolve against.
  visit(root, IDENTITY, true, 0, { width: viewBox.width, height: viewBox.height });
  return { polylines, viewBox };
}
