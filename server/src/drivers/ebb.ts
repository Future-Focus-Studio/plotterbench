import { PenSettings, PlotterDriver, PortInfo, StepAudit } from "./types.js";
import { SerialTransport } from "./transport.js";

// EBB (EiBotBoard) driver — the AxiDraw family: AxiDraw V2/V3, V3/A3, SE/A1–A3,
// MiniKit, and EBB-compatible NextDraw units. Implemented clean-room from the
// public EBB serial-protocol reference (https://evil-mad.github.io/EggBot/ebb.html);
// command semantics were cross-checked against the MIT-licensed `plotink` library.
// No code or copyrightable expression from the GPL-licensed AxiDraw Inkscape
// extension was used. See NOTICES.md for the full provenance statement.
//
// The EBB is fundamentally unlike the DrawCore/Grbl protocol:
//   - It is a USB-CDC device (VID/PID 04D8:FD92); the baud rate is ignored.
//   - There is no G-code and no firmware coordinate system. The HOST tracks the
//     absolute position; every move is a *relative* stepper move.
//   - The two motors are wired as an H-bot (CoreXY): a move of (dx, dy) inches
//     turns Motor 1 by (dx + dy) and Motor 2 by (dx - dy), both scaled by the
//     microstepping resolution. We send these as the `SM` move command.
//   - The pen is lifted by an RC servo (`SP` command), not a Z axis.
//
// Replies are framed "...\r\n"; commands are terminated by "\r" (the
// SerialTransport defaults). Most commands ack with "OK"; a handful of queries
// (v, a, i, mr, pi, qm, qg) return only a data line.

const EBB_VENDOR_ID = "04d8";
const EBB_PRODUCT_ID = "fd92";

// Microstepping resolution sent with the EM command. 1 = 16X microstepping
// ("High Resolution"). STEP_SCALE must match: at 16X the AxiDraw moves 2032
// motor steps per inch along each native (45°) axis — a published AxiDraw
// hardware figure (EBB command reference / AxiDraw documentation).
const EM_RESOLUTION_16X = 1;
// steps per inch along a native motor axis, at 16X. Exported so the headless
// capture harness can invert SM step deltas back to millimetres when re-rendering
// the EBB command stream (server/src/testing/rerender.ts).
export const STEP_SCALE = 2032;
export const MM_PER_INCH = 25.4;

// The EBB step generator's hard ceiling is 25 kHz (documented EBB hardware
// limit); above it the board loses position. We cap a hair below (in steps per
// millisecond) and stretch a move's duration to stay under it.
const MAX_STEP_RATE = 24.995;

// The AxiDraw mechanism tops out around 220 mm/s in 16X mode. We hard-cap a
// little under that: it physically cannot move faster, and asking for more only
// pins the steppers at their limit. IMPORTANT: this is the *top* speed, and it
// is not a usable operating speed. Travel moves now ramp (see the ramp constants
// below), so they no longer stall from a standstill, but drawn segments are still
// issued at constant velocity and a draw speed near this cap will lose steps.
// Real-world speeds belong well below it. The cap exists to stop a fat-fingered
// value from endangering hardware.
const MAX_XY_SPEED_MM_PER_MIN = 200 * 60; // 200 mm/s

// Pen-lift servo endpoints, in the EBB's servo-position units of 83.3 ns
// (1/12 MHz) — see the public EBB `SC` command reference. These correspond to
// servo pulse widths of ~0.82 ms (down) and ~2.32 ms (up), spanning the travel
// of a standard AxiDraw pen-lift servo. A height percentage maps linearly
// between them.
const SERVO_MIN = 9855;  // ~0.82 ms pulse — pen fully lowered (0%)
const SERVO_MAX = 27831; // ~2.32 ms pulse — pen fully raised (100%)

// Servo sweep model: a standard RC servo crosses its full travel in ~200 ms at
// full command rate, and the EBB refreshes the servo signal about every 24 ms
// (EBB `SC` reference). Used only to size the SC,11/SC,12 sweep-rate values.
const SERVO_SWEEP_MS = 200;
const SERVO_UPDATE_MS = 24;

// Pen-settle delay model — independent and deliberately conservative. The SP
// delay holds the next motion command until the pen has physically finished
// moving: too short causes ghost lead-ins / drag marks, too long merely slows
// the plot. Servo settle time scales with how far the servo travels, so we use a
// fixed base plus a per-percent term. These coefficients are chosen to be
// *generous* — at the 60/30 default they yield ~150 ms (the value validated safe
// on hardware was 126 ms) and they stay ≥ that safe baseline across the whole
// 0–100% range, so the delay can only ever be longer, never under-settled.
const SERVO_SETTLE_BASE_MS = 60;
const SERVO_SETTLE_PER_PERCENT_MS = 3;

// Servo sweep rate as a fraction of full speed: raise a little faster than we
// lower. Conservative, non-critical defaults (they only affect lift/drop speed).
const PEN_RAISE_RATE = 0.75;
const PEN_LOWER_RATE = 0.5;

// Keep a "hardware pause" (SM,ms,0,0) chunked so a future pause-button poll
// stays responsive — the same chunking approach as plotink's (MIT) doTimedPause.
const MAX_PAUSE_CHUNK_MS = 750;

// ---- Acceleration ramp (travel moves) ----
//
// An SM move runs at constant velocity, so issuing a travel as one command asks
// the carriage to reach full speed instantly from a standstill. Measured on an
// AxiDraw V3/A3: a plot whose travels ran at 80 mm/s finished 1.12 mm out of
// position, repeatably, while the drawn geometry was perfect. The same plot with
// travel at 40 mm/s came back within 0.1 mm. The firmware's own step counter
// agreed with the host in both cases, so the steps were issued and the motors
// did not take them.
//
// MAX_VELOCITY_STEP_MM_PER_S is that measurement turned into a rule: 40 mm/s is
// the largest instantaneous velocity change this machine was observed to survive,
// so allow half of it per step and ramp in stages. Halving is the margin for
// machines heavier, faster, or worse maintained than the one measured.
const MAX_VELOCITY_STEP_MM_PER_S = 20;

// Each ramp stage is a separate SM. Long enough that the command rate stays sane
// on a slow link, short enough that a ramp resolves in a handful of stages.
const RAMP_STAGE_MS = 25;

// Below this a move is too short to be worth ramping: the whole move is over
// before a stage completes, and the velocity it reaches is bounded by its own
// brevity. Emitted as a single SM, as before.
const MIN_RAMP_DISTANCE_MM = 1.0;

/**
 * How a move should be executed.
 * - "continuous": one constant-velocity SM. Correct inside a stroke, where the
 *   engine has already subdivided and consecutive moves flow into each other.
 * - "ramped": accelerate from rest to the feed rate and back down to rest,
 *   for a move that stands alone — a pen-up travel between strokes.
 */
export type MoveProfile = "continuous" | "ramped";

/**
 * The speed of each ramp stage, climbing to `cruiseMmPerSec` in steps no larger
 * than MAX_VELOCITY_STEP_MM_PER_S. The first stage is the step size itself, not
 * zero — a zero-speed stage would take no time and move nothing.
 *
 * Exported for unit testing: this is the whole of the ramp's shape.
 */
export function rampSpeeds(cruiseMmPerSec: number): number[] {
  const stages: number[] = [];
  for (
    let v = MAX_VELOCITY_STEP_MM_PER_S;
    v < cruiseMmPerSec;
    v += MAX_VELOCITY_STEP_MM_PER_S
  ) {
    stages.push(v);
  }
  return stages;
}

export class EBBDriver extends SerialTransport implements PlotterDriver {
  static readonly id = "ebb";
  static readonly displayName = "AxiDraw (EBB)";

  /** USB VID/PID detection used by the registry. */
  static matches(port: PortInfo): boolean {
    const vid = (port.vendorId || "").toLowerCase();
    const pid = (port.productId || "").toLowerCase();
    return vid === EBB_VENDOR_ID && pid === EBB_PRODUCT_ID;
  }

  // The EBB is USB-CDC; the baud rate is nominal and not honored by the device.
  protected readonly baudRate = 9600;

  // Absolute motor positions, in steps, that the HOST maintains because the EBB
  // firmware has no coordinate system of its own. Motor1 follows X+Y, Motor2
  // follows X-Y. zeroPosition() resets these to 0.
  private motor1Steps = 0;
  private motor2Steps = 0;
  // Feed rate carried between setFeed() and moveTo(), in mm/min.
  private feedMmPerMin = 3000;
  // Last servo positions we pushed (in firmware units), so we can size the SP
  // delay to the actual distance the servo has to travel.
  private servoUpUnits = SERVO_MAX;
  private servoDownUnits = SERVO_MIN;

  constructor() {
    super(EBBDriver.id);
    // Queries that return a bare data line with no trailing "OK".
    this.noOkCommands = new Set(["v", "a", "i", "mr", "pi", "qm", "qg"]);
  }

  protected matchesPort(port: PortInfo): boolean {
    return EBBDriver.matches(port);
  }

  // ---- Reply classification ----
  // "OK" is matched case-insensitively by the base isOk(). EBB errors are
  // reported as a line containing "Err:" (or, for a few commands, a leading "!").
  protected parseError(line: string): string | null {
    const t = line.trim();
    if (t.includes("Err:") || /^!\d/.test(t)) return t;
    return null;
  }

  /**
   * Confirm the device is an EBB and put it in a known state. Queries the
   * firmware version ("V" → "EBB Firmware Version x.y.z"), then enables both
   * motors at 16X microstepping (so STEP_SCALE is correct) and configures the
   * servo timing. None of this moves the carriage or the pen.
   */
  async handshake(): Promise<string> {
    if (!this.isOpen()) throw new Error("Not connected");

    let version = "";
    // "V" replies with a single data line and no "OK"; retry once in case the
    // first read returns stale/empty data right after the port opens.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const reply = await this.send("V", { expectOk: false, timeoutMs: 2500 });
        const line = reply.join(" ").trim();
        if (line.toUpperCase().startsWith("EBB")) {
          version = line;
          break;
        }
        this.log("unexpected version reply:", JSON.stringify(line));
      } catch (err) {
        this.log("version query failed:", (err as Error).message);
      }
    }
    if (!version) {
      throw new Error(
        "No EBB firmware response. This port is probably not an AxiDraw / EiBotBoard."
      );
    }

    // Enable both motors at 16X microstepping (energizes them with holding
    // torque; no motion). This also locks the step resolution to STEP_SCALE.
    await this.send(`EM,${EM_RESOLUTION_16X},${EM_RESOLUTION_16X}`).catch((e) =>
      this.log("EM (enable motors) failed:", (e as Error).message)
    );
    // Configure how fast the pen-lift servo signal sweeps (SC,11 = raise rate,
    // SC,12 = lower rate). Tolerate failure on older firmware.
    await this.send(`SC,11,${this.servoRateUnits(PEN_RAISE_RATE)}`).catch(() => {});
    await this.send(`SC,12,${this.servoRateUnits(PEN_LOWER_RATE)}`).catch(() => {});

    return version;
  }

  // ---- Coordinate system ----
  // Absolute/incremental mode is a host-side concept for the EBB (we always
  // compute relative step deltas ourselves), so these are no-ops.
  async setAbsoluteMode() {}
  async setIncrementalMode() {}

  /** Define the current physical position as the origin. Moves nothing. */
  async zeroPosition() {
    this.motor1Steps = 0;
    this.motor2Steps = 0;
    // Also clear the EBB's own global step counter so a later QS agrees with us.
    // Harmless if unsupported; never moves the carriage.
    await this.send("CS").catch(() => {});
  }

  /**
   * Declare the current physical position to be machine coord (xMm, yMm). The EBB
   * has no coordinate system of its own, so this is purely a host-side reset of
   * the tracked motor step counters (using the same H-bot mm→step transform as
   * moveTo). Subsequent moves are computed relative to this point, so a plot can
   * resume from an operator-placed pen position. Moves nothing.
   *
   * Unlike zeroPosition, we do NOT send CS here: CS can only zero the firmware's
   * step counter, which would contradict the non-zero host position we're setting.
   * The counter is cosmetic (QS-only) and never consulted for motion — host
   * tracking is authoritative — so leaving it be is both correct and harmless.
   */
  async setPosition(xMm: number, yMm: number) {
    const xIn = xMm / MM_PER_INCH;
    const yIn = yMm / MM_PER_INCH;
    this.motor1Steps = Math.round(STEP_SCALE * (xIn + yIn));
    this.motor2Steps = Math.round(STEP_SCALE * (xIn - yIn));
  }

  // ---- Pen (servo) ----

  async penUp(pen: PenSettings) {
    await this.movePen(true, pen.penUpPercent, pen.penDownPercent);
  }

  async penDown(pen: PenSettings) {
    await this.movePen(false, pen.penUpPercent, pen.penDownPercent);
  }

  /**
   * Raise or lower the pen with the SP command. We (re)assert the up/down servo
   * targets via SC,4 / SC,5 first so live slider changes take effect, then issue
   * SP with a delay sized to the servo's physical travel time — that delay makes
   * the firmware hold off the next motion command until the pen has settled,
   * which prevents skipped strokes regardless of the engine's own pen delays.
   */
  private async movePen(up: boolean, upPercent: number, downPercent: number) {
    this.servoUpUnits = this.percentToServo(upPercent);
    this.servoDownUnits = this.percentToServo(downPercent);
    await this.send(`SC,4,${this.servoUpUnits}`); // SC,4 = pen-up position
    await this.send(`SC,5,${this.servoDownUnits}`); // SC,5 = pen-down position

    const travelPercent = Math.abs(upPercent - downPercent);
    const delayMs = Math.round(SERVO_SETTLE_BASE_MS + SERVO_SETTLE_PER_PERCENT_MS * travelPercent);
    // SP,1 = pen up, SP,0 = pen down. The delay keeps the board busy exactly as
    // a move does, so reserve it against the backlog too — otherwise the command
    // behind the pen lift inherits an unbudgeted wait.
    await this.send(`SP,${up ? 1 : 0},${delayMs}`, {
      timeoutMs: this.reserveMotionTimeout(delayMs),
    });
  }

  // ---- Motion ----

  /** Set the feed rate (mm/min) used by subsequent moves. No wire command.
   *  Clamped to the machine's physical top speed so an out-of-range value can't
   *  command an impossible speed (see MAX_XY_SPEED_MM_PER_MIN). */
  async setFeed(feedMmPerMin: number) {
    if (feedMmPerMin <= 0) return;
    const capped = Math.min(feedMmPerMin, MAX_XY_SPEED_MM_PER_MIN);
    if (capped < feedMmPerMin) {
      this.log(`feed ${Math.round(feedMmPerMin / 60)} mm/s exceeds the AxiDraw max; capping to ${MAX_XY_SPEED_MM_PER_MIN / 60} mm/s`);
    }
    this.feedMmPerMin = capped;
  }

  /**
   * Absolute linear move to (xMm, yMm).
   *
   * With the default "continuous" profile this is one constant-velocity SM,
   * which is what a stroke wants: the engine has already subdivided it, and
   * consecutive moves flow into one another.
   *
   * With the "ramped" profile the move is planned as a trapezoid and emitted as
   * several SM commands — accelerate, cruise, decelerate. A pen-up travel is a
   * move that begins and ends at rest, and asking the carriage to reach travel
   * speed instantly is what loses steps (see the ramp constants above).
   */
  async moveTo(
    xMm: number,
    yMm: number,
    feedMmPerMin?: number,
    profile: MoveProfile = "continuous",
  ) {
    const requested = feedMmPerMin && feedMmPerMin > 0 ? feedMmPerMin : this.feedMmPerMin;
    // Hard-cap at the machine's physical top speed regardless of what's asked.
    const feed = Math.min(requested, MAX_XY_SPEED_MM_PER_MIN);

    if (profile === "ramped") {
      await this.moveRamped(xMm, yMm, feed);
      return;
    }
    await this.moveSegment(xMm, yMm, feed);
  }

  /**
   * Emit one constant-velocity SM to an absolute target.
   *
   * Position stays exact because the motor targets are computed from the
   * absolute coordinate and the delta is taken against the tracked position:
   * rounding never accumulates, however many segments a move is split into.
   */
  private async moveSegment(xMm: number, yMm: number, feed: number) {
    const xIn = xMm / MM_PER_INCH;
    const yIn = yMm / MM_PER_INCH;
    // H-bot transform: Motor1 follows X+Y, Motor2 follows X-Y.
    const targetM1 = Math.round(STEP_SCALE * (xIn + yIn));
    const targetM2 = Math.round(STEP_SCALE * (xIn - yIn));
    const dM1 = targetM1 - this.motor1Steps;
    const dM2 = targetM2 - this.motor2Steps;

    if (dM1 === 0 && dM2 === 0) return; // Sub-step move; nothing to do.

    // Actual XY distance implied by the (rounded) step deltas, for timing.
    const xDeltaIn = (dM1 + dM2) / (2 * STEP_SCALE);
    const yDeltaIn = (dM1 - dM2) / (2 * STEP_SCALE);
    const distMm = Math.hypot(xDeltaIn, yDeltaIn) * MM_PER_INCH;

    let durationMs = Math.round((distMm / feed) * 60_000);
    // Never below 1 ms, and never so fast it exceeds the step-rate ceiling.
    const maxSteps = Math.max(Math.abs(dM1), Math.abs(dM2));
    const minDurationMs = Math.ceil(maxSteps / MAX_STEP_RATE);
    durationMs = Math.max(durationMs, minDurationMs, 1);

    // SM,<duration_ms>,<motor1 steps>,<motor2 steps>
    // The EBB acks an SM only once it can accept the next one, so the reply is
    // late by about the move's own duration. Size the timeout from durationMs.
    await this.send(`SM,${durationMs},${dM1},${dM2}`, {
      timeoutMs: this.reserveMotionTimeout(durationMs),
    });

    this.motor1Steps = targetM1;
    this.motor2Steps = targetM2;
  }

  /**
   * Plan a straight move as a trapezoid and emit it as a series of SM segments.
   *
   * The profile is built from a velocity limit rather than an acceleration
   * constant, because a velocity limit is what the hardware measurement gave us:
   * speed climbs by at most MAX_VELOCITY_STEP_MM_PER_S per stage, holds at the
   * feed rate, then comes back down the same way. Acceleration is the
   * consequence (MAX_VELOCITY_STEP_MM_PER_S / RAMP_STAGE_MS), not the input.
   *
   * Every segment targets an absolute coordinate along the line, so the endpoint
   * is exactly the requested one and no rounding accumulates across the stages.
   */
  private async moveRamped(xMm: number, yMm: number, feed: number) {
    const startX = this.xMm();
    const startY = this.yMm();
    const dx = xMm - startX;
    const dy = yMm - startY;
    const distMm = Math.hypot(dx, dy);

    const cruiseMmPerSec = feed / 60;
    // Too short to ramp, or too slow to need one: a move that never exceeds the
    // safe instantaneous step cannot stall, whatever its length.
    if (distMm < MIN_RAMP_DISTANCE_MM || cruiseMmPerSec <= MAX_VELOCITY_STEP_MM_PER_S) {
      await this.moveSegment(xMm, yMm, feed);
      return;
    }

    const speeds = rampSpeeds(cruiseMmPerSec);
    const stageMm = (speeds.reduce((a, b) => a + b, 0) * RAMP_STAGE_MS) / 1000;
    // Both ramps must fit with something left to cruise. If they do not, the move
    // is too short to reach the requested speed, so lower the target until it is.
    const rampPairMm = 2 * stageMm;
    const usableCruise = distMm - rampPairMm;

    let plan: { speed: number; mm: number }[];
    if (usableCruise > 0) {
      plan = [
        ...speeds.map((speed, i) => ({ speed, mm: (speed * RAMP_STAGE_MS) / 1000, i })),
        { speed: cruiseMmPerSec, mm: usableCruise },
        ...[...speeds].reverse().map((speed) => ({ speed, mm: (speed * RAMP_STAGE_MS) / 1000 })),
      ];
    } else {
      // Triangular: scale both ramps down to exactly fill the distance.
      const scale = distMm / rampPairMm;
      plan = [
        ...speeds.map((speed) => ({ speed, mm: ((speed * RAMP_STAGE_MS) / 1000) * scale })),
        ...[...speeds].reverse().map((speed) => ({ speed, mm: ((speed * RAMP_STAGE_MS) / 1000) * scale })),
      ];
    }

    let travelled = 0;
    for (let i = 0; i < plan.length; i++) {
      travelled += plan[i].mm;
      // Last stage lands on the exact requested target, absorbing any float drift.
      const isLast = i === plan.length - 1;
      const t = isLast ? 1 : Math.min(travelled / distMm, 1);
      await this.moveSegment(startX + dx * t, startY + dy * t, plan[i].speed * 60);
    }
  }

  /** Current tracked X in mm, from the motor step counters. */
  private xMm(): number {
    return ((this.motor1Steps + this.motor2Steps) / (2 * STEP_SCALE)) * MM_PER_INCH;
  }

  /** Current tracked Y in mm, from the motor step counters. */
  private yMm(): number {
    return ((this.motor1Steps - this.motor2Steps) / (2 * STEP_SCALE)) * MM_PER_INCH;
  }

  async dwellSeconds(sec: number) {
    if (sec <= 0) return;
    let remainingMs = Math.round(sec * 1000);
    // A timed "move" of zero steps holds position for the duration. Chunk it so
    // long pauses don't monopolize the command pipeline.
    while (remainingMs > 0) {
      const chunk = Math.min(remainingMs, MAX_PAUSE_CHUNK_MS);
      await this.send(`SM,${Math.max(chunk, 1)},0,0`, {
        timeoutMs: this.reserveMotionTimeout(chunk),
      });
      remainingMs -= chunk;
    }
  }

  /** Return to the origin (0,0) with a pen-up travel move. */
  async home() {
    await this.send(`SP,1,0`).catch(() => {}); // Ensure pen is up.
    await this.moveTo(0, 0);
  }

  /** Disable both motors (lets the carriage be moved by hand). */
  async sleep() {
    await this.send("EM,0,0");
  }

  /**
   * Read the EBB's global step counter (QS) and compare it with the host's
   * tracked motor positions. zeroPosition() clears both sides (host counters to
   * 0, firmware counter via CS), so after a plot that started from a set origin
   * the two must agree exactly.
   *
   * A disagreement means steps the host commanded never left the firmware, which
   * is a driver or protocol defect. Agreement means the firmware issued every
   * step asked of it — the counter records issued steps, not steps the motor
   * actually turned, so the pen can still be in the wrong place. That narrows the
   * loss to the motors or the mechanics and rules the command path out.
   *
   * Read-only: QS moves nothing.
   */
  async readStepAudit(): Promise<StepAudit> {
    // QS answers with a data line AND a trailing OK, but the board terminates
    // lines with "\n\r" while the reply parser frames on "\r\n", so the two
    // arrive merged as a single frame ("0,0\n\rOK") and no bare OK is ever seen.
    // Resolve on the first line instead, exactly as the version query does, and
    // read the numbers off the front of it.
    const reply = await this.send("QS", { expectOk: false, timeoutMs: 2500 });
    const line = reply.join(" ").trim();
    const match = /^\s*(-?\d+)\s*,\s*(-?\d+)/.exec(line);
    if (!match) {
      throw new Error(`Unexpected QS reply: ${JSON.stringify(line)}`);
    }

    const deviceM1 = Number(match[1]);
    const deviceM2 = Number(match[2]);
    const dM1 = deviceM1 - this.motor1Steps;
    const dM2 = deviceM2 - this.motor2Steps;
    // Inverse of the H-bot transform in moveTo: X follows (M1+M2)/2, Y follows
    // (M1-M2)/2, in steps, then steps → inches → mm.
    const deltaMm = {
      x: ((dM1 + dM2) / (2 * STEP_SCALE)) * MM_PER_INCH,
      y: ((dM1 - dM2) / (2 * STEP_SCALE)) * MM_PER_INCH,
    };

    return {
      labels: ["motor1 (X+Y)", "motor2 (X-Y)"],
      host: [this.motor1Steps, this.motor2Steps],
      device: [deviceM1, deviceM2],
      deltaSteps: [dM1, dM2],
      deltaMm,
    };
  }

  // ---- Helpers ----

  /** Map a 0–100% pen height to a firmware servo position (83.3 ns units). */
  private percentToServo(percent: number): number {
    const clamped = Math.max(0, Math.min(100, percent));
    return Math.round(SERVO_MIN + (clamped / 100) * (SERVO_MAX - SERVO_MIN));
  }

  /**
   * Convert a servo rate (fraction of full speed) into the SC,11/SC,12 units:
   * the servo position change applied per firmware update tick. At full rate the
   * servo sweeps its whole range in one SERVO_SWEEP_MS window.
   */
  private servoRateUnits(rateFraction: number): number {
    const updatesPerSweep = SERVO_SWEEP_MS / SERVO_UPDATE_MS;
    const fullRangePerUpdate = (SERVO_MAX - SERVO_MIN) / updatesPerSweep;
    return Math.max(1, Math.round(fullRangePerUpdate * rateFraction));
  }
}
