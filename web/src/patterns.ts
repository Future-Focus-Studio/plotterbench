// Calibration test patterns.
//
// Each builder turns the current page size (mm) into a self-contained SVG string.
// The patterns are plotted to measure the machine, not to make art, so several of
// them encode their measurement in the DRAW ORDER — see buildAccuracyProbe. The
// plot path forces optimization and reverse off while a pattern is active for
// exactly that reason.
//
// This module holds no React and no DOM, so the headless capture harness can
// import the same builders the UI uses and check what the driver emits for them.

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
export function buildAccuracyProbe(w: number, h: number): string {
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
export function buildDriftTrail(w: number, h: number): string {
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
export const TEST_PATTERNS: Record<string, { label: string; build: (w: number, h: number) => string }> = {
  corners: { label: "Corner numbers", build: buildCornerNumbers },
  size: { label: "Size measurement", build: buildSizeMeasurement },
  ruler: { label: "Calibration ruler (mm)", build: buildCalibrationRuler },
  accuracy: { label: "Accuracy probe (AxiDraw)", build: buildAccuracyProbe },
  drift: { label: "Drift localization (AxiDraw)", build: buildDriftTrail },
};
