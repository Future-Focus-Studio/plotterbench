import { describe, it, expect } from "vitest";
import { multiply, apply, parseTransform, parseViewBox, resolveViewport, IDENTITY, type Matrix } from "../src/svg.js";
import type { INode } from "svgson";

describe("multiply", () => {
  it("treats IDENTITY as a left and right identity", () => {
    const m: Matrix = [2, 3, 4, 5, 6, 7];
    expect(multiply(IDENTITY, m)).toEqual(m);
    expect(multiply(m, IDENTITY)).toEqual(m);
  });

  it("composes such that m1*m2 applies m2 first", () => {
    const translate: Matrix = [1, 0, 0, 1, 10, 0];
    const scale: Matrix = [2, 0, 0, 2, 0, 0];
    // (translate * scale) applied to a point should scale then translate.
    const composed = multiply(translate, scale);
    expect(apply(composed, { x: 1, y: 1 })).toEqual({ x: 12, y: 2 });
  });
});

describe("apply", () => {
  it("leaves a point unchanged under IDENTITY", () => {
    expect(apply(IDENTITY, { x: 3, y: 4 })).toEqual({ x: 3, y: 4 });
  });

  it("applies translation", () => {
    expect(apply([1, 0, 0, 1, 5, 7], { x: 2, y: 3 })).toEqual({ x: 7, y: 10 });
  });

  it("applies scaling", () => {
    expect(apply([2, 0, 0, 3, 0, 0], { x: 2, y: 3 })).toEqual({ x: 4, y: 9 });
  });
});

describe("parseTransform", () => {
  it("returns IDENTITY for undefined or unrecognized input", () => {
    expect(parseTransform(undefined)).toEqual(IDENTITY);
    expect(parseTransform("")).toEqual(IDENTITY);
  });

  it("parses translate with one or two args", () => {
    expect(parseTransform("translate(5, 7)")).toEqual([1, 0, 0, 1, 5, 7]);
    expect(parseTransform("translate(5)")).toEqual([1, 0, 0, 1, 5, 0]);
  });

  it("parses uniform and non-uniform scale", () => {
    expect(parseTransform("scale(2)")).toEqual([2, 0, 0, 2, 0, 0]);
    expect(parseTransform("scale(2, 3)")).toEqual([2, 0, 0, 3, 0, 0]);
  });

  it("parses a raw matrix(...)", () => {
    expect(parseTransform("matrix(1, 2, 3, 4, 5, 6)")).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("parses rotate as a quarter-turn that maps (1,0) to (0,1)", () => {
    const m = parseTransform("rotate(90)");
    const p = apply(m, { x: 1, y: 0 });
    expect(p.x).toBeCloseTo(0);
    expect(p.y).toBeCloseTo(1);
  });

  it("rotates about a center point", () => {
    // 180° about (5,5) maps (5,0) → (5,10).
    const m = parseTransform("rotate(180, 5, 5)");
    const p = apply(m, { x: 5, y: 0 });
    expect(p.x).toBeCloseTo(5);
    expect(p.y).toBeCloseTo(10);
  });

  it("composes multiple transforms left-to-right", () => {
    // translate(10,0) then scale(2): point (1,1) scales to (2,2) then shifts.
    const m = parseTransform("translate(10, 0) scale(2)");
    expect(apply(m, { x: 1, y: 1 })).toEqual({ x: 12, y: 2 });
  });
});

describe("parseViewBox", () => {
  it("parses space- and comma-separated values", () => {
    expect(parseViewBox("0 0 100 50")).toEqual({ x: 0, y: 0, width: 100, height: 50 });
    expect(parseViewBox(" 1, 2, 3, 4 ")).toEqual({ x: 1, y: 2, width: 3, height: 4 });
  });

  it("rejects absent, short, and non-numeric viewBoxes", () => {
    expect(parseViewBox(undefined)).toBeNull();
    expect(parseViewBox("0 0 100")).toBeNull();
    expect(parseViewBox("0 0 100 abc")).toBeNull();
  });
});

describe("resolveViewport", () => {
  // resolveViewport reads only attributes, so a bare node stands in for a
  // parsed element.
  const node = (attributes: Record<string, string>) =>
    ({ name: "svg", type: "element", value: "", attributes, children: [] }) as unknown as INode;
  const PARENT = { width: 100, height: 100 };
  const vp = (attributes: Record<string, string>, opts: object = {}) =>
    resolveViewport(node(attributes), { parent: PARENT, ...opts });

  it("returns a pure translate when there is no viewBox", () => {
    expect(vp({ x: "5", y: "7", width: "20", height: "20" }).matrix).toEqual([1, 0, 0, 1, 5, 7]);
  });

  it("scales the viewBox onto the viewport rect", () => {
    const { matrix } = vp({ x: "10", y: "10", width: "50", height: "50", viewBox: "0 0 100 100" });
    expect(apply(matrix, { x: 100, y: 100 })).toEqual({ x: 60, y: 60 });
  });

  it("hands children the viewBox as their viewport, so their percentages resolve in its space", () => {
    expect(vp({ width: "50", height: "50", viewBox: "0 0 100 100" }).viewport)
      .toEqual({ width: 100, height: 100 });
  });

  it("hands children the viewport rect when there is no viewBox to redefine it", () => {
    expect(vp({ width: "30", height: "40" }).viewport).toEqual({ width: 30, height: 40 });
  });

  it("ignores a degenerate (zero or negative) viewBox rather than dividing by it", () => {
    expect(vp({ x: "3", width: "10", height: "10", viewBox: "0 0 0 0" }).matrix)
      .toEqual([1, 0, 0, 1, 3, 0]);
    expect(vp({ width: "10", height: "10", viewBox: "0 0 -5 10" }).matrix)
      .toEqual(IDENTITY);
  });

  it("keeps only the viewBox origin offset when the viewport rect is degenerate", () => {
    expect(vp({ x: "4", y: "4", width: "0", height: "0", viewBox: "1 1 10 10" }).matrix)
      .toEqual([1, 0, 0, 1, 3, 3]);
  });

  it("falls back to the default for an unrecognised preserveAspectRatio align", () => {
    // "defer" was dropped in SVG 2, which invalidates the whole value; Chrome
    // renders this as xMidYMid meet (uniform 1x, y centred), so we match it
    // rather than honouring the "none" that follows.
    expect(vp({ width: "100", height: "100", viewBox: "0 0 100 50", preserveAspectRatio: "defer none" }).matrix)
      .toEqual([1, 0, 0, 1, 0, 25]);
    expect(vp({ width: "100", height: "100", viewBox: "0 0 100 50", preserveAspectRatio: "bogus" }).matrix)
      .toEqual([1, 0, 0, 1, 0, 25]);
  });

  it("lets a <use> width/height override the target's own", () => {
    const { matrix } = vp({ width: "80", height: "80", viewBox: "0 0 20 20" }, {
      width: 10, height: 10, includeXY: false,
    });
    expect(apply(matrix, { x: 20, y: 20 })).toEqual({ x: 10, y: 10 });
  });

  it("skips the element's own x/y when includeXY is false", () => {
    expect(vp({ x: "9", y: "9", viewBox: "0 0 10 10" }, { includeXY: false, width: 10, height: 10 }).matrix)
      .toEqual(IDENTITY);
  });

  it("defaults a missing width/height to 100% of the parent viewport", () => {
    // Parent is 100 wide; a 20-unit viewBox filling it is a 5x scale.
    expect(vp({ viewBox: "0 0 20 20" }).matrix).toEqual([5, 0, 0, 5, 0, 0]);
  });

  it("resolves percentage lengths against the parent viewport", () => {
    expect(vp({ x: "50%", y: "10%", width: "50%", height: "50%", viewBox: "0 0 10 10" }).matrix)
      .toEqual([5, 0, 0, 5, 50, 10]);
  });
});
