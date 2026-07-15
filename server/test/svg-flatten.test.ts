import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { flattenSvg } from "../src/svg.js";

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");

describe("flattenSvg", () => {
  it("parses the viewBox and flattens a rect into a closed 5-point polyline", async () => {
    const { polylines, viewBox } = await flattenSvg(fixture("rect.svg"));
    expect(viewBox).toEqual({ x: 0, y: 0, width: 100, height: 80 });
    expect(polylines).toHaveLength(1);
    expect(polylines[0]).toEqual([
      { x: 10, y: 20 },
      { x: 40, y: 20 },
      { x: 40, y: 60 },
      { x: 10, y: 60 },
      { x: 10, y: 20 },
    ]);
  });

  it("accumulates nested parent transforms onto child coordinates", async () => {
    const { polylines } = await flattenSvg(fixture("group-translate.svg"));
    // Two nested translates (10,20)+(5,5) shift the line (0,0)→(50,0) to
    // (15,25)→(65,25).
    expect(polylines).toHaveLength(1);
    expect(polylines[0]).toEqual([
      { x: 15, y: 25 },
      { x: 65, y: 25 },
    ]);
  });

  it("skips shapes defined inside non-rendering containers like <defs>", async () => {
    const { polylines } = await flattenSvg(fixture("with-defs.svg"));
    // Only the visible polyline survives; the <defs> rect is a template.
    expect(polylines).toHaveLength(1);
    expect(polylines[0]).toEqual([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ]);
  });

  it("falls back to width/height when no viewBox is present", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><line x1="0" y1="0" x2="1" y2="1"/></svg>`;
    const { viewBox } = await flattenSvg(svg);
    expect(viewBox).toEqual({ x: 0, y: 0, width: 40, height: 30 });
  });

  it("returns no polylines for an empty SVG", async () => {
    const { polylines } = await flattenSvg(`<svg viewBox="0 0 10 10"></svg>`);
    expect(polylines).toEqual([]);
  });

  it("skips elements hidden with display:none (attribute and inline style)", async () => {
    const { polylines } = await flattenSvg(fixture("display-none.svg"));
    // Only the top-level visible line survives; the display:none group and the
    // style="display:none" rect are dropped.
    expect(polylines).toEqual([[{ x: 0, y: 0 }, { x: 10, y: 0 }]]);
  });

  it("honours visibility inheritance with a descendant override", async () => {
    const { polylines } = await flattenSvg(fixture("visibility-hidden.svg"));
    // The group is visibility:hidden; only the child that flips it back to
    // visible is drawn.
    expect(polylines).toEqual([[{ x: 0, y: 5 }, { x: 10, y: 5 }]]);
  });

  it("resolves a <use> reference into <defs>, applying x/y offset", async () => {
    const { polylines } = await flattenSvg(fixture("use-ref.svg"));
    // The referenced line (0,0)->(10,0) is translated by the use's (5,5).
    expect(polylines).toEqual([[{ x: 5, y: 5 }, { x: 15, y: 5 }]]);
  });

  it("renders a <use> of a <symbol> via xlink:href", async () => {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">` +
      `<symbol id="s"><rect x="0" y="0" width="10" height="10"/></symbol>` +
      `<use xlink:href="#s" x="2" y="3"/></svg>`;
    const { polylines } = await flattenSvg(svg);
    expect(polylines).toEqual([[
      { x: 2, y: 3 },
      { x: 12, y: 3 },
      { x: 12, y: 13 },
      { x: 2, y: 13 },
      { x: 2, y: 3 },
    ]]);
  });

  it("does not loop forever on mutually-referential <use> elements", async () => {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">` +
      `<use id="a" href="#b"/><use id="b" href="#a"/></svg>`;
    const { polylines } = await flattenSvg(svg);
    expect(polylines).toEqual([]);
  });

  describe("nested <svg> viewports", () => {
    it("maps each nested viewport onto its own cell instead of collapsing them", async () => {
      const { polylines } = await flattenSvg(fixture("nested-svg-viewport.svg"));
      // The root-child line is untouched; each tile's 280-unit inner space is
      // scaled by 140/280 = 0.5 and translated to its x/y cell. Before the fix
      // both tiles baked as (0,0)->(280,280), stacked in the corner.
      expect(polylines).toEqual([
        [{ x: 0, y: 0 }, { x: 800, y: 0 }],
        [{ x: 100, y: 200 }, { x: 240, y: 340 }],
        [{ x: 400, y: 600 }, { x: 540, y: 740 }],
      ]);
    });

    it("does not re-apply the root viewBox (page-fit owns that downstream)", async () => {
      // A non-zero root viewBox origin must not shift geometry: planPolylines
      // consumes the root viewBox when fitting to the page.
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="50 50 100 100" width="100" height="100">` +
        `<line x1="50" y1="50" x2="150" y2="150"/></svg>`;
      const { polylines, viewBox } = await flattenSvg(svg);
      expect(viewBox).toEqual({ x: 50, y: 50, width: 100, height: 100 });
      expect(polylines).toEqual([[{ x: 50, y: 50 }, { x: 150, y: 150 }]]);
    });

    it("offsets a nested viewBox's min-x/min-y origin", async () => {
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
        `<svg x="10" y="10" width="20" height="20" viewBox="5 5 20 20">` +
        `<line x1="5" y1="5" x2="25" y2="25"/></svg></svg>`;
      const { polylines } = await flattenSvg(svg);
      // scale 1, origin (5,5) pulled back to the viewport corner at (10,10).
      expect(polylines).toEqual([[{ x: 10, y: 10 }, { x: 30, y: 30 }]]);
    });

    it("letterboxes with preserveAspectRatio meet alignment", async () => {
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
        `<svg width="100" height="100" viewBox="0 0 100 50" preserveAspectRatio="xMidYMid meet">` +
        `<line x1="0" y1="0" x2="100" y2="50"/></svg></svg>`;
      const { polylines } = await flattenSvg(svg);
      // Uniform scale min(1, 2) = 1; the 50 leftover units centre as +25 in y.
      expect(polylines).toEqual([[{ x: 0, y: 25 }, { x: 100, y: 75 }]]);
    });

    it("stretches non-uniformly with preserveAspectRatio='none'", async () => {
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
        `<svg width="100" height="100" viewBox="0 0 100 50" preserveAspectRatio="none">` +
        `<line x1="0" y1="0" x2="100" y2="50"/></svg></svg>`;
      const { polylines } = await flattenSvg(svg);
      expect(polylines).toEqual([[{ x: 0, y: 0 }, { x: 100, y: 100 }]]);
    });

    it("overflows the viewport with meetOrSlice='slice'", async () => {
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
        `<svg width="100" height="100" viewBox="0 0 100 50" preserveAspectRatio="xMinYMin slice">` +
        `<line x1="0" y1="0" x2="100" y2="50"/></svg></svg>`;
      const { polylines } = await flattenSvg(svg);
      // Slice takes max(1, 2) = 2 so the viewport is covered; xMinYMin pins the
      // corner, so the overflow spills past the far edge rather than centring.
      expect(polylines).toEqual([[{ x: 0, y: 0 }, { x: 200, y: 100 }]]);
    });

    it("resolves a percentage width/height against the parent viewport", async () => {
      // Root viewport is 800, so a percentage and its bare digits give very
      // different scales — reading "100%" as 100 user units would yield 2x
      // instead of 16x. Cross-checked against a browser's getScreenCTM().
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800">` +
        `<svg x="10" y="10" width="100%" height="100%" viewBox="0 0 50 50">` +
        `<line x1="0" y1="0" x2="50" y2="50"/></svg></svg>`;
      const { polylines } = await flattenSvg(svg);
      expect(polylines).toEqual([[{ x: 10, y: 10 }, { x: 810, y: 810 }]]);
    });

    it("scales a fractional percentage against the parent viewport, not its digits", async () => {
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800">` +
        `<svg width="50%" height="50%" viewBox="0 0 50 50">` +
        `<line x1="0" y1="0" x2="50" y2="50"/></svg></svg>`;
      const { polylines } = await flattenSvg(svg);
      // 50% of 800 = 400 over a 50-unit viewBox → 8x, not 1x.
      expect(polylines).toEqual([[{ x: 0, y: 0 }, { x: 400, y: 400 }]]);
    });

    it("defaults a missing width/height to 100% of the parent viewport", async () => {
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
        `<svg viewBox="0 0 20 20"><line x1="0" y1="0" x2="20" y2="20"/></svg></svg>`;
      const { polylines } = await flattenSvg(svg);
      // No width/height → 100% of the root's 100-unit viewport, over a 20-unit
      // viewBox → 5x. Leaving scale at 1 here would silently shrink the tile.
      expect(polylines).toEqual([[{ x: 0, y: 0 }, { x: 100, y: 100 }]]);
    });

    it("applies a <symbol>'s viewBox through <use>, sized by the use", async () => {
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
        `<symbol id="s" viewBox="0 0 20 20"><rect x="0" y="0" width="20" height="20"/></symbol>` +
        `<use href="#s" x="10" y="10" width="10" height="10"/></svg>`;
      const { polylines } = await flattenSvg(svg);
      // The use's 10x10 sizes the symbol's 20-unit viewBox → scale 0.5, placed
      // at the use's (10,10).
      expect(polylines).toEqual([[
        { x: 10, y: 10 },
        { x: 20, y: 10 },
        { x: 20, y: 20 },
        { x: 10, y: 20 },
        { x: 10, y: 10 },
      ]]);
    });

    it("applies a referenced <svg>'s own viewBox and x/y through <use>", async () => {
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
        `<defs><svg id="t" x="5" y="5" width="20" height="20" viewBox="0 0 40 40">` +
        `<line x1="0" y1="0" x2="40" y2="40"/></svg></defs>` +
        `<use href="#t" x="10" y="10"/></svg>`;
      const { polylines } = await flattenSvg(svg);
      // use (10,10) + the referenced svg's own (5,5), with 20/40 = 0.5 scale.
      expect(polylines).toEqual([[{ x: 15, y: 15 }, { x: 35, y: 35 }]]);
    });
  });

  it("keeps every corner of a steep staircase (no spike-filter collapse)", async () => {
    // Regression: a staircase with tall risers (122) and short treads (21).
    // The risers are >10x the median chord, which the old global spike filter
    // mistook for sampling spikes — dropping the riser endpoints collapsed the
    // stairs into a straight diagonal. Straight L geometry must pass untouched.
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 960"><path d="` +
      `M 564 702 L 564 580 L 543 580 L 543 458 L 522 458 L 522 336 L 501 336` +
      `"/></svg>`;
    const { polylines } = await flattenSvg(svg);
    expect(polylines).toEqual([[
      { x: 564, y: 702 },
      { x: 564, y: 580 },
      { x: 543, y: 580 },
      { x: 543, y: 458 },
      { x: 522, y: 458 },
      { x: 522, y: 336 },
      { x: 501, y: 336 },
    ]]);
  });
});
