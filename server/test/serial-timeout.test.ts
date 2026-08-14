import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DrawCoreDriver } from "../src/drivers/drawcore.js";
import { EBBDriver } from "../src/drivers/ebb.js";
import { DEFAULT_TIMEOUT_MS } from "../src/drivers/transport.js";
import { attachCapture } from "../src/testing/virtual-device.js";

// Reply timeouts. A plotter acks a motion command only once it can accept the
// next one, so the ack is late by roughly the move's own duration. A flat
// timeout therefore fails on a slow plot: a 400 mm travel at 25 mm/s takes 16 s
// and used to trip the fixed 15 s limit mid-plot. Motion timeouts scale with the
// commanded duration; everything else keeps the fixed budget.

const DRAWCORE_FW = { version: "DrawCore V2.17 (Uunatek)" };
const EBB_FW = { version: "EBB Firmware Version 3.0.1" };

// The reported failure: corner-numbers pattern on a 17-inch-wide page, square 1
// to square 2, at a 25 mm/s travel speed.
const SLOW_TRAVEL_MM_PER_MIN = 25 * 60;
const LONG_TRAVEL_MM = 400;
const LONG_TRAVEL_MS = (LONG_TRAVEL_MM / SLOW_TRAVEL_MM_PER_MIN) * 60_000; // 16 s

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("motion reply timeouts scale with the move", () => {
  it("EBB survives a travel move slower than the fixed timeout", async () => {
    expect(LONG_TRAVEL_MS).toBeGreaterThan(DEFAULT_TIMEOUT_MS);

    const d = new EBBDriver();
    attachCapture(d, { ...EBB_FW, replyDelayMs: LONG_TRAVEL_MS });
    await d.open("virtual");
    await d.setFeed(SLOW_TRAVEL_MM_PER_MIN);

    const move = d.moveTo(LONG_TRAVEL_MM, 0);
    const settled = move.then(() => "ok" as const);
    await vi.advanceTimersByTimeAsync(LONG_TRAVEL_MS);

    await expect(settled).resolves.toBe("ok");
    await d.close();
  });

  it("DrawCore survives a travel move slower than the fixed timeout", async () => {
    const d = new DrawCoreDriver();
    attachCapture(d, { ...DRAWCORE_FW, replyDelayMs: LONG_TRAVEL_MS });
    await d.open("virtual");

    // Feed goes on the move itself. A separate G1 F… is a non-motion command,
    // and this virtual device would hold its ack for the full travel time too.
    const settled = d
      .moveTo(LONG_TRAVEL_MM, 0, SLOW_TRAVEL_MM_PER_MIN)
      .then(() => "ok" as const);
    await vi.advanceTimersByTimeAsync(LONG_TRAVEL_MS);

    await expect(settled).resolves.toBe("ok");
    await d.close();
  });

  it("DrawCore scales the wait for a long dwell", async () => {
    const dwellMs = 30_000;
    const d = new DrawCoreDriver();
    attachCapture(d, { ...DRAWCORE_FW, replyDelayMs: dwellMs });
    await d.open("virtual");

    const settled = d.dwellSeconds(dwellMs / 1000).then(() => "ok" as const);
    await vi.advanceTimersByTimeAsync(dwellMs);

    await expect(settled).resolves.toBe("ok");
    await d.close();
  });

  it("still gives up on a device that goes quiet on a non-motion command", async () => {
    const d = new DrawCoreDriver();
    attachCapture(d, { ...DRAWCORE_FW, replyDelayMs: DEFAULT_TIMEOUT_MS * 4 });
    await d.open("virtual");

    const settled = d.setAbsoluteMode().catch((err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS + 1);

    await expect(settled).resolves.toMatch(/timeout after 15000ms/);
    await d.close();
  });
});

describe("the wait lands on the command behind the long move", () => {
  // The reported failure, second form: "Plotter timeout after 15120ms waiting
  // for reply to SM,60,120,120". Firmware acks a move on ACCEPTANCE, so the long
  // travel returns at once and the short segment behind it absorbs the 16 s
  // wait. Budgeting each command from its own duration gives that segment
  // 15000 + 2×60 ms and kills the plot.
  const ebbBusyFirmware = (busyCommand: string, busyForMs: number) => ({
    ...EBB_FW,
    // Everything is acked immediately, except the command sent while the device
    // is still working through `busyCommand`.
    replyDelayMs: (() => {
      let stalled = false;
      return (command: string) => {
        if (command.startsWith(busyCommand)) {
          stalled = true;
          return 0; // accepted into the buffer at once
        }
        if (stalled) {
          stalled = false;
          return busyForMs; // this one waits for the move to finish
        }
        return 0;
      };
    })(),
  });

  it("EBB gives a short segment behind a long travel the backlog's budget", async () => {
    const d = new EBBDriver();
    attachCapture(d, ebbBusyFirmware("SM,16000", LONG_TRAVEL_MS));
    await d.open("virtual");
    await d.setFeed(SLOW_TRAVEL_MM_PER_MIN);

    // The 400 mm travel: accepted instantly, executes for 16 s.
    await d.moveTo(LONG_TRAVEL_MM, 0);
    // A 1.5 mm subdivided segment right behind it — 60 ms of its own motion.
    const settled = d.moveTo(LONG_TRAVEL_MM + 1.5, 0).then(() => "ok" as const);
    await vi.advanceTimersByTimeAsync(LONG_TRAVEL_MS);

    await expect(settled).resolves.toBe("ok");
    await d.close();
  });

  it("drains the backlog as the device works through it", async () => {
    // A short move sent long after the queue emptied must not inherit the old
    // reservation, or a stalled machine would wait far past its real budget.
    const d = new EBBDriver();
    attachCapture(d, { ...EBB_FW, replyDelayMs: 0 });
    await d.open("virtual");
    await d.setFeed(SLOW_TRAVEL_MM_PER_MIN);
    await d.moveTo(LONG_TRAVEL_MM, 0);

    // Let the device finish the travel and sit idle.
    await vi.advanceTimersByTimeAsync(LONG_TRAVEL_MS * 2);

    const quiet = new EBBDriver();
    attachCapture(quiet, { ...EBB_FW, replyDelayMs: DEFAULT_TIMEOUT_MS * 10 });
    await quiet.open("virtual");
    const settled = quiet.setFeed(SLOW_TRAVEL_MM_PER_MIN).then(() =>
      quiet.moveTo(1, 0).catch((err: Error) => err.message),
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS * 2);

    await expect(settled).resolves.toMatch(/timeout after/);
    await d.close();
    await quiet.close();
  });
});

describe("a queued command does not spend its budget while it waits", () => {
  it("times a command from when it reaches the wire, not from when it is queued", async () => {
    // Two commands, each answered just inside the fixed budget. Queued together,
    // their combined wait is well past it, so the second one used to time out
    // before it had even been written.
    const perCommandMs = DEFAULT_TIMEOUT_MS - 1_000;
    const d = new DrawCoreDriver();
    attachCapture(d, { ...DRAWCORE_FW, replyDelayMs: perCommandMs });
    await d.open("virtual");

    const both = Promise.all([d.setAbsoluteMode(), d.zeroPosition()]).then(() => "ok" as const);
    await vi.advanceTimersByTimeAsync(perCommandMs * 2);

    await expect(both).resolves.toBe("ok");
    await d.close();
  });
});
