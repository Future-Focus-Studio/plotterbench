// The seam between the plot engine and any concrete plotter protocol.
//
// `Plotter` (plotter.ts) and the HTTP layer (index.ts) depend ONLY on
// `PlotterDriver` — never on a concrete driver or protocol string. Adding
// support for a new plotter (AxiDraw/EBB, NextDraw, generic GRBL, EggBot, …)
// means writing a new class that implements `PlotterDriver` and registering it
// in registry.ts. No changes to the engine are required.

// `PortInfo` is defined once in shared/types.ts (it crosses the server/client
// boundary). Re-export it so driver modules can keep importing from "./types.js".
import { PlotOptions, PortInfo } from "../../../shared/types.js";
export type { PortInfo };

/**
 * The pen-lift parameters handed to a driver's penUp/penDown. It is a subset of
 * PlotOptions so the engine can pass the whole options object, while each driver
 * reads only the fields its hardware understands: DrawCore uses the Z-depth
 * fields, the AxiDraw/EBB family uses the servo-percent fields. Carrying both
 * keeps the interface protocol-neutral without per-driver method signatures.
 */
export type PenSettings = Pick<
  PlotOptions,
  "penUpZ" | "penDownZ" | "penSpeedMmPerMin" | "penUpPercent" | "penDownPercent"
>;

/**
 * A comparison between the steps the host believes it commanded and the
 * firmware's own step counter, read straight off the board.
 *
 * This is the one measurement that separates "the firmware never issued the
 * steps" from "the firmware issued them and the machine did not follow". The
 * counter reports steps the firmware ISSUED, not steps the motor actually took,
 * so agreement does not mean the pen went where it was told — it means the loss
 * is downstream of the firmware, in the motors or the mechanics.
 */
export interface StepAudit {
  /** Per-motor names, for display. */
  labels: string[];
  /** Steps the host believes it commanded since the origin was set. */
  host: number[];
  /** The firmware's own counter, per motor. */
  device: number[];
  /** device - host, per motor. All zero = the firmware issued everything asked. */
  deltaSteps: number[];
  /** deltaSteps as machine travel, for drivers that can express it. */
  deltaMm?: { x: number; y: number };
}

export interface SendOptions {
  timeoutMs?: number;
  /** Whether to wait for an "ok"-style ack. Defaults to the driver's per-command rule. */
  expectOk?: boolean;
}

/**
 * Everything the plot engine needs from a plotter, expressed in protocol-neutral
 * terms (millimetres, mm/min feed rates, a Z value for the pen). Concrete drivers
 * translate these into their wire protocol.
 */
export interface PlotterDriver {
  /** Enumerate serial ports, flagging the ones this driver recognizes. */
  listPorts(): Promise<PortInfo[]>;
  isOpen(): boolean;
  open(path: string): Promise<void>;
  close(): Promise<void>;
  /**
   * Prime the link and confirm the firmware identity. Resolves with the version
   * line; rejects if the device on this port is not what the driver expects.
   */
  handshake(): Promise<string>;
  setAbsoluteMode(): Promise<void>;
  setIncrementalMode(): Promise<void>;
  /** Set the current physical X/Y as the origin (must not move the pen / Z axis). */
  zeroPosition(): Promise<void>;
  /**
   * Declare the current physical X/Y to be `(xMm, yMm)` in machine coordinates,
   * WITHOUT moving the pen or the Z axis. This is `zeroPosition()` generalized to
   * an arbitrary coordinate: it re-establishes the coordinate frame at a point the
   * operator has lined the pen up over, so a plot can resume mid-drawing from that
   * spot without homing. `zeroPosition()` is equivalent to `setPosition(0, 0)`.
   */
  setPosition(xMm: number, yMm: number): Promise<void>;
  penUp(pen: PenSettings): Promise<void>;
  penDown(pen: PenSettings): Promise<void>;
  /**
   * Absolute linear move. `profile` tells the driver whether this move stands
   * alone or continues a stroke: a "ramped" move begins and ends at rest and may
   * need acceleration, while a "continuous" move flows into the next one. A
   * driver whose firmware plans its own acceleration can ignore it.
   */
  moveTo(
    xMm: number,
    yMm: number,
    feedMmPerMin?: number,
    profile?: "continuous" | "ramped",
  ): Promise<void>;
  setFeed(feedMmPerMin: number): Promise<void>;
  dwellSeconds(sec: number): Promise<void>;
  home(): Promise<void>;
  sleep(): Promise<void>;
  /**
   * Optional diagnostic: read the firmware's step counter and compare it with
   * the host's tracked position. Drivers whose firmware exposes no such counter
   * leave this undefined. Read-only — it must not move anything.
   */
  readStepAudit?(): Promise<StepAudit>;
}

/**
 * Constructor + static metadata for a driver. The registry stores these so it
 * can detect the right driver for a port before any instance exists.
 */
export interface PlotterDriverClass {
  new (): PlotterDriver;
  /** Stable machine id, e.g. "drawcore". */
  readonly id: string;
  /** Human-readable name for UI/logs, e.g. "DrawCore (Uunatek/iDraw)". */
  readonly displayName: string;
  /** True if this driver recognizes the given serial port (by VID/PID). */
  matches(port: PortInfo): boolean;
}
