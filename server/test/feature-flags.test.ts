import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";

import { FEATURES } from "@shared/features.js";

// Projects are code-complete but unfinished as a feature, so 0.2.0 ships with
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

describe("FEATURES.projects", () => {
  it("is off for this release", () => {
    // A deliberate tripwire. Turning the feature on is a decision, and it should
    // fail here first so the changelog and the release notes get updated too.
    expect(FEATURES.projects).toBe(false);
  });
});

describe("projects endpoints while projects are off", () => {
  const routes: [string, string][] = [
    ["GET", "/api/projects"],
    ["GET", "/api/projects/anything"],
    ["GET", "/api/projects/anything/baked"],
    ["POST", "/api/projects"],
    ["PATCH", "/api/projects/anything"],
    ["POST", "/api/projects/anything/duplicate"],
    ["DELETE", "/api/projects/anything"],
  ];

  for (const [method, route] of routes) {
    it(`${method} ${route} is not found`, async () => {
      if (FEATURES.projects) return; // Feature is on; this contract does not apply.
      const res = await fetch(`${BASE}${route}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" || method === "DELETE" ? undefined : "{}",
      });
      expect(res.status).toBe(404);
    });
  }

  it("leaves the rest of the API working", async () => {
    // The guard is scoped to /api/projects. The active plot in particular is
    // internal plumbing that the plot lifecycle and resume both depend on, and
    // it must keep answering.
    const status = await fetch(`${BASE}/api/status`);
    expect(status.status).toBe(200);

    const activePlot = await fetch(`${BASE}/api/active-plot`);
    expect(activePlot.status).toBe(200);
  });
});
