import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";

import { FEATURES } from "@shared/features.js";

// Plotfiles are code-complete but unfinished as a feature, so 0.2.0 ships with
// them switched off. "Off" has to mean unreachable, not merely unclickable: a
// hidden button is not a disabled feature if the routes still answer.
//
// These tests hold the whole contract. If someone turns the flag on, the
// endpoint cases skip themselves rather than failing, so the suite stays honest
// in both states.

const PORT = 49_799;
const BASE = `http://127.0.0.1:${PORT}`;

let server: Server;

beforeAll(async () => {
  process.env.PORT = String(PORT);
  const mod = await import("../src/index.js");
  server = (mod as { server: Server }).server;
  // Wait for the listener, so the first fetch cannot race startup.
  if (!server.listening) {
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  }
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("FEATURES.plotfiles", () => {
  it("is off for this release", () => {
    // A deliberate tripwire. Turning the feature on is a decision, and it should
    // fail here first so the changelog and the release notes get updated too.
    expect(FEATURES.plotfiles).toBe(false);
  });
});

describe("setups endpoints while plotfiles are off", () => {
  const routes: [string, string][] = [
    ["GET", "/api/setups"],
    ["GET", "/api/setups/anything"],
    ["GET", "/api/setups/anything/baked"],
    ["POST", "/api/setups"],
    ["PATCH", "/api/setups/anything"],
    ["POST", "/api/setups/anything/duplicate"],
    ["DELETE", "/api/setups/anything"],
  ];

  for (const [method, route] of routes) {
    it(`${method} ${route} is not found`, async () => {
      if (FEATURES.plotfiles) return; // Feature is on; this contract does not apply.
      const res = await fetch(`${BASE}${route}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" || method === "DELETE" ? undefined : "{}",
      });
      expect(res.status).toBe(404);
    });
  }

  it("leaves the rest of the API working", async () => {
    // The guard is scoped to /api/setups. The active plot in particular is
    // internal plumbing that the plot lifecycle and resume both depend on, and
    // it must keep answering.
    const status = await fetch(`${BASE}/api/status`);
    expect(status.status).toBe(200);

    const activePlot = await fetch(`${BASE}/api/active-plot`);
    expect(activePlot.status).toBe(200);
  });
});
