import { describe, it, expect } from "vitest";

import { EBBDriver, rampSpeeds, STEP_SCALE, MM_PER_INCH } from "../src/drivers/ebb.js";
import { attachCapture } from "../src/testing/virtual-device.js";

// Acceleration ramp on EBB travel moves.
//
// An SM runs at constant velocity, so a travel issued as one command asks the
// carriage to reach full speed instantly. Measured on an AxiDraw V3/A3, that
// loses about 90 motor steps over a plot at 80 mm/s travel and none at 40. The
// ramp exists to keep every velocity change small enough that the motors follow.
//
// The load-bearing assertion is maxVelocityStep: no jump between consecutive
// segments, and none at either end where the carriage is at rest, may exceed the
// step size the hardware was measured to survive.

const EBB_FW = "EBB Firmware Version 2.8.1";
const STEPS_PER_MM = STEP_SCALE / MM_PER_INCH; // 80

/** Parse captured SM commands into per-segment distance (mm) and duration (ms). */
function segments(commands: string[]): { mm: number; ms: number; mmPerSec: number }[] {
  return commands
    .filter((c) => c.startsWith("SM,"))
    .map((c) => c.split(",").map(Number).slice(1))
    .filter(([, m1, m2]) => m1 !== 0 || m2 !== 0)
    .map(([ms, m1, m2]) => {
      // Inverse H-bot: X follows (m1+m2)/2, Y follows (m1-m2)/2.
      const x = (m1 + m2) / 2 / STEPS_PER_MM;
      const y = (m1 - m2) / 2 / STEPS_PER_MM;
      const mm = Math.hypot(x, y);
      return { mm, ms, mmPerSec: mm / (ms / 1000) };
    });
}

/** The largest velocity change across a move, counting rest at both ends. */
function maxVelocityStep(segs: { mmPerSec: number }[]): number {
  const speeds = [0, ...segs.map((s) => s.mmPerSec), 0];
  let worst = 0;
  for (let i = 1; i < speeds.length; i++) {
    worst = Math.max(worst, Math.abs(speeds[i] - speeds[i - 1]));
  }
  return worst;
}

async function captureMove(
  toX: number,
  toY: number,
  feedMmPerSec: number,
  profile: "continuous" | "ramped",
) {
  const d = new EBBDriver();
  const cap = attachCapture(d, EBB_FW);
  await d.open("virtual");
  await d.zeroPosition();
  const before = cap.commands.length;
  await d.moveTo(toX, toY, feedMmPerSec * 60, profile);
  await d.close();
  return cap.commands.slice(before);
}

describe("rampSpeeds", () => {
  it("climbs to the cruise speed in steps no larger than the measured safe jump", () => {
    // 20 mm/s is the step size, derived from the hardware measurement.
    expect(rampSpeeds(80)).toEqual([20, 40, 60]);
    expect(rampSpeeds(100)).toEqual([20, 40, 60, 80]);
  });

  it("returns no stages when the cruise speed is already reachable from rest", () => {
    expect(rampSpeeds(20)).toEqual([]);
    expect(rampSpeeds(15)).toEqual([]);
  });

  it("does not emit a zero-speed stage, which would take no time and move nothing", () => {
    for (const speed of [21, 40, 80, 200]) {
      expect(rampSpeeds(speed).every((v) => v > 0)).toBe(true);
    }
  });
});

describe("EBB ramped travel", () => {
  it("keeps every velocity change within the measured safe step", async () => {
    const segs = segments(await captureMove(150, 0, 80, "ramped"));
    expect(segs.length).toBeGreaterThan(1);
    expect(maxVelocityStep(segs)).toBeLessThanOrEqual(20 + 0.5);
  });

  it("is what an unramped move fails", async () => {
    // The same move without the ramp: one segment, straight from rest to full
    // speed. This is the defect the ramp exists to fix, asserted so the contrast
    // is explicit rather than assumed.
    const segs = segments(await captureMove(150, 0, 80, "continuous"));
    expect(segs.length).toBe(1);
    expect(maxVelocityStep(segs)).toBeGreaterThan(70);
  });

  it("lands exactly on the requested target", async () => {
    // The ramp changes how the distance is delivered, never how far it goes.
    // Segments target absolute coordinates, so rounding cannot accumulate.
    const commands = await captureMove(123.456, -78.9, 80, "ramped");
    const totals = commands
      .filter((c) => c.startsWith("SM,"))
      .map((c) => c.split(",").map(Number))
      .reduce((acc, [, , m1, m2]) => ({ m1: acc.m1 + m1, m2: acc.m2 + m2 }), { m1: 0, m2: 0 });

    const xIn = 123.456 / MM_PER_INCH;
    const yIn = -78.9 / MM_PER_INCH;
    expect(totals.m1).toBe(Math.round(STEP_SCALE * (xIn + yIn)));
    expect(totals.m2).toBe(Math.round(STEP_SCALE * (xIn - yIn)));
  });

  it("never exceeds the requested speed", async () => {
    const segs = segments(await captureMove(150, 0, 80, "ramped"));
    for (const s of segs) expect(s.mmPerSec).toBeLessThanOrEqual(80 + 0.5);
  });

  it("does not ramp a move that is already slow enough to start from rest", async () => {
    const segs = segments(await captureMove(150, 0, 20, "ramped"));
    expect(segs.length).toBe(1);
  });

  it("does not ramp a move too short to be worth it", async () => {
    const segs = segments(await captureMove(0.5, 0, 80, "ramped"));
    expect(segs.length).toBe(1);
  });

  it("still reaches a short move's target without overshooting the speed", async () => {
    // Too short to reach cruise: the profile collapses to a triangle, and the
    // move must still land exactly and stay under the requested speed.
    const segs = segments(await captureMove(3, 0, 80, "ramped"));
    expect(segs.length).toBeGreaterThan(1);
    expect(maxVelocityStep(segs)).toBeLessThanOrEqual(20 + 0.5);
    const total = segs.reduce((sum, s) => sum + s.mm, 0);
    expect(total).toBeCloseTo(3, 1);
  });

  it("leaves drawn segments continuous", async () => {
    // A stroke is already subdivided by the engine and its segments flow into
    // one another, so ramping each one would stop the carriage at every segment.
    const segs = segments(await captureMove(1.5, 0, 40, "continuous"));
    expect(segs.length).toBe(1);
  });
});
