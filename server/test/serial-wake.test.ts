import { describe, it, expect, afterEach, vi } from "vitest";
import { DrawCoreDriver } from "../src/drivers/drawcore.js";
import { attachCapture } from "../src/testing/virtual-device.js";

// The transport runs a 1 ms wake timer while a command waits for its reply.
// On Node 26 the serialport bindings deliver replies from a raw libuv callback,
// and the promise work they queue is held until something else wakes the event
// loop. Without the wake timer, each reply on real hardware arrived about 1 s
// late and some were lost. The virtual device cannot reproduce that delay, so
// these tests check the timer's life cycle: it must run while a command is on
// the wire and stop when the queue is empty, so an idle port costs nothing.

const DRAWCORE_FW = { version: "DrawCore V2.17 (Uunatek)" };

function wakeTimer(d: DrawCoreDriver): unknown {
  return (d as unknown as { wakeTimer: unknown }).wakeTimer;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("serial wake timer", () => {
  it("runs while a command waits and stops when the queue is empty", async () => {
    vi.useFakeTimers();
    const d = new DrawCoreDriver();
    attachCapture(d, { ...DRAWCORE_FW, replyDelayMs: 50 });
    await d.open("virtual");
    expect(wakeTimer(d)).toBeNull();

    const sent = d.send("G90");
    expect(wakeTimer(d)).not.toBeNull();

    await vi.advanceTimersByTimeAsync(50);
    await sent;
    expect(wakeTimer(d)).toBeNull();
    await d.close();
  });

  it("stops when the port closes with commands still pending", async () => {
    vi.useFakeTimers();
    const d = new DrawCoreDriver();
    attachCapture(d, { ...DRAWCORE_FW, replyDelayMs: 10_000 });
    await d.open("virtual");

    const pending = d.send("G90").catch((e: Error) => e.message);
    expect(wakeTimer(d)).not.toBeNull();

    await d.close();
    expect(await pending).toMatch(/closed/i);
    expect(wakeTimer(d)).toBeNull();
  });
});
