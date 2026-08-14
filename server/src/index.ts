import "./requireNode.js";
import express, { Response } from "express";
import cors from "cors";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { WebSocketServer, WebSocket } from "ws";
import { PlotterDriver, PlotterDriverClass, PortInfo } from "./drivers/types.js";
import { detectDriver, listPorts, DEFAULT_DRIVER } from "./drivers/registry.js";
import { flattenSvg } from "./svg.js";
import { isLocalOrigin } from "./origin.js";
import { FEATURES } from "../../shared/features.js";
import { optimizePolylines } from "./optimize.js";
import { planPolylines, Plotter, PlotProgress } from "./plotter.js";
import {
  ConnectSchema,
  parsePlotOptions,
  PenSchema,
  PlotOptionsBodySchema,
  ProjectCreateSchema,
  ProjectUpdateSchema,
  SvgFieldSchema,
} from "../../shared/schema.js";
import { ActivePlot, PlotOptions, Point, PROJECT_FORMAT_VERSION } from "../../shared/types.js";
import {
  createProject,
  deleteProject,
  duplicateProject,
  listProjects,
  readProject,
  readState,
  saveScratchSetup,
  updateProject,
  writeState,
} from "./store/index.js";
import { advanceActivePlot, referencePointFor } from "./active-plot.js";

const PORT = parseInt(process.env.PORT || "49787", 10);
// Bind to loopback only by default. This server has no auth and /api/plot
// drives physical motors, so it must not be reachable from the local network.
// HOST can be overridden for advanced projects, but the safe default is enforced
// in code, not just documented.
const HOST = process.env.HOST || "127.0.0.1";
const IS_PROD = process.env.NODE_ENV === "production";

const app = express();
app.use(
  cors({
    origin(origin, cb) {
      // A missing Origin means a same-origin request or a non-browser client
      // (curl, the packaged Electron shell). Allow those; the listener already
      // only accepts loopback connections.
      if (!origin || isLocalOrigin(origin)) return cb(null, true);
      cb(new Error("Origin not allowed"));
    },
  }),
);
app.use(express.json({ limit: "25mb" }));

// The active driver and the engine bound to it. Both are reassigned by
// `ensureDriverFor` when a port resolves to a different driver class. Routes
// reference these module variables at call time, so they always see the
// current instances.
let driver: PlotterDriver = new DEFAULT_DRIVER();
let activeDriverId: string = DEFAULT_DRIVER.id;
let plotter = new Plotter(driver);

/** Static metadata (id + display name) of the driver currently bound. */
function driverMeta(): { driverId: string; driverName: string } {
  const cls = driver.constructor as PlotterDriverClass;
  return { driverId: cls.id, driverName: cls.displayName };
}

let currentPath: string | null = null;
let currentVersion: string | null = null;
// Whether the coordinate origin has been established for the current session.
// Set on the first connect (and on explicit "set origin"); cleared only on an
// explicit disconnect. A transient USB drop must NOT clear it, so a reconnect
// preserves the origin the user set instead of silently re-zeroing to wherever
// the pen happens to be sitting.
let originEstablished = false;

// The single plot the server is currently driving, or null. The in-memory copy
// is the source of truth — a UI reload / WS-drop is answered from here — and it
// is mirrored to state.json as the durable backup that survives a process
// restart/crash. It snapshots the project's options + baked geometry at start, so
// editing/deleting the underlying project can't shift stroke indices mid-plot.
// Recovering a persisted activePlot on startup is not yet implemented.
let activePlot: ActivePlot | null = null;
// Synchronous reservation held from passing the /api/plot guard until plot()
// has flipped `running` true. Closes the TOCTOU window across the `await` that
// bakes the scratch project, so two racing requests can't both start / clobber.
let plotStarting = false;

/**
 * Make `driver`/`plotter` use the driver class that matches `port` (falling
 * back to the default driver). If that differs from the current driver, the
 * old one is closed and a fresh engine is bound to the new driver.
 */
async function ensureDriverFor(port: PortInfo): Promise<void> {
  const DriverClass = detectDriver(port) ?? DEFAULT_DRIVER;
  if (DriverClass.id === activeDriverId) return;
  if (driver.isOpen()) await driver.close().catch(() => {});
  driver = new DriverClass();
  activeDriverId = DriverClass.id;
  plotter = new Plotter(driver);
}

// Exported so a test can await the listener and close it; nothing else imports it.
export const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: "/ws",
  // WebSocket upgrades bypass CORS, so gate them on the same loopback-origin
  // check — the WS channel is what streams plot progress and commands.
  verifyClient: ({ origin }: { origin?: string }) =>
    !origin || isLocalOrigin(origin),
});
const clients = new Set<WebSocket>();
wss.on("connection", (ws) => {
  clients.add(ws);
  ws.send(
    JSON.stringify({
      type: "hello",
      connected: driver.isOpen(),
      path: currentPath,
      version: currentVersion,
      ...driverMeta(),
    })
  );
  ws.on("close", () => clients.delete(ws));
});
function broadcast(msg: unknown) {
  const str = JSON.stringify(msg);
  for (const c of clients) {
    if (c.readyState === WebSocket.OPEN) c.send(str);
  }
}

/** Surface an out-of-band message in the client's status area. */
function notify(level: "info" | "warn", message: string) {
  broadcast({ type: "notice", level, message });
}

// ---------- Active-plot durability ----------
// state.json is written atomically as the durable backup of `activePlot`. Dense
// drawing progress is throttled; meaningful transitions (start/pause/terminal)
// force an immediate write so a resume never loses a pause point.
const STATE_WRITE_THROTTLE_MS = 1000;
let lastStateWrite = 0;
let stateWriteChain: Promise<void> = Promise.resolve();

/** Queue a serialized, atomic write of the current activePlot to state.json.
 *  Chained (order-preserving) and snapshotted so overlapping progress ticks
 *  can't write a half-mutated object. Skips deep re-validation on the hot path
 *  — `activePlot` is built from already-validated project data. */
function persistActivePlot() {
  const snapshot: ActivePlot | null = activePlot ? { ...activePlot } : null;
  stateWriteChain = stateWriteChain
    .then(() => writeState({ formatVersion: PROJECT_FORMAT_VERSION, activePlot: snapshot }, { validate: false }))
    .catch((err) => console.log(`[plot] state write failed: ${(err as Error).message}`));
}

/** Fold a plot-progress event into `activePlot` and persist (throttled). */
function applyProgress(p: PlotProgress) {
  const before = activePlot;
  activePlot = advanceActivePlot(activePlot, p, new Date().toISOString());
  // Persist immediately on any meaningful transition (start/pause/error and the
  // terminal clear); throttle only the dense stream of drawing ticks.
  const terminalClear = before !== null && activePlot === null;
  const now = Date.now();
  if (terminalClear || p.phase !== "drawing" || now - lastStateWrite >= STATE_WRITE_THROTTLE_MS) {
    lastStateWrite = now;
    persistActivePlot();
  }
}

/**
 * Establish the active-plot snapshot and start drawing `baked`. Shared by the
 * fresh-plot route (/api/plot) and the recovered-plot resume (/api/resume-plot)
 * so both wire progress persistence + broadcasts identically. Does not send an
 * HTTP response — the caller owns that.
 */
function beginPlot(baked: Point[][], plotOpts: PlotOptions, projectId: string) {
  const count = baked.length;
  const startIndex = Math.max(0, Math.min(plotOpts.startPolylineIndex | 0, count));
  const now = new Date().toISOString();
  activePlot = {
    projectId,
    options: plotOpts,
    baked,
    status: "drawing",
    nextIndex: startIndex,
    referencePoint: referencePointFor(baked, startIndex),
    startedAt: now,
    updatedAt: now,
  };
  persistActivePlot();

  const onProgress = (p: PlotProgress) => {
    if (p.phase !== "drawing") console.log(`[plot] phase=${p.phase} ${p.polylineIndex}/${p.polylineCount}${p.message ? ` msg=${p.message}` : ""}`);
    applyProgress(p);
    broadcast({ type: "progress", ...p });
  };
  const onStart = (polylines: { x: number; y: number }[][], startIdx: number) =>
    broadcast({ type: "plot-start", polylines, startIndex: startIdx });
  plotter.plot(baked, plotOpts, onProgress, onStart).catch((err) => {
    console.log(`[plot] failed: ${(err as Error).message}`);
    broadcast({ type: "progress", phase: "error", message: (err as Error).message });
  });
}

/**
 * On startup, recover an interrupted plot from state.json. A plot that was
 * drawing/paused when the process died (crash, or a `tsx watch` reload mid-plot)
 * survives as a durable record; load it into memory as *paused/resumable* so a
 * reconnecting UI can offer Resume/Cancel. Never auto-starts motion — the
 * hardware isn't where it was, so resuming requires an explicit operator align.
 */
async function recoverActivePlot() {
  try {
    const { activePlot: ap } = await readState();
    if (!ap) return;
    if (ap.status === "drawing" || ap.status === "paused") {
      activePlot = {
        ...ap,
        status: "paused",
        referencePoint: ap.referencePoint ?? referencePointFor(ap.baked, ap.nextIndex),
      };
      persistActivePlot();
      console.log(`[recover] resumable plot: project=${ap.projectId} nextIndex=${ap.nextIndex}/${ap.baked.length}`);
    } else if (ap.status === "error") {
      activePlot = ap; // keep the failure visible; the UI can Cancel to clear it
    }
  } catch (err) {
    console.log(`[recover] failed: ${(err as Error).message}`);
  }
}

/** Lightweight activePlot view for /api/status (no heavy `baked` payload). */
function activePlotSummary() {
  if (!activePlot) return null;
  return {
    projectId: activePlot.projectId,
    status: activePlot.status,
    nextIndex: activePlot.nextIndex,
    paused: plotter.isPaused(),
    // True when the plot is NOT live in this process (recovered from state.json
    // after a restart): the UI must Resume via a fresh, align-then-plot flow
    // rather than the in-process /api/resume unblock.
    resumable: activePlot.status !== "error" && !plotter.isRunning(),
    polylineCount: activePlot.baked.length,
    referencePoint: activePlot.referencePoint,
  };
}

/**
 * Zero the coordinate origin (G92) at the pen's current position and mark the
 * origin as established for this session. Used by the explicit "set origin"
 * action and by the first connect of a session.
 */
async function setOriginHere() {
  await plotter.zeroHere();
  originEstablished = true;
}

/**
 * Validate `data` against `schema`. On success returns the parsed value; on
 * failure sends a 400 with a readable message and returns undefined — callers
 * must `return` immediately when they get undefined (the response is sent).
 */
function parseOrReject<T>(res: Response, schema: z.ZodType<T>, data: unknown): T | undefined {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  res.status(400).json({
    error: result.error.issues
      .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
      .join("; "),
  });
  return undefined;
}

// ---------- Routes ----------
app.get("/api/ports", async (_req, res) => {
  try {
    const ports = await listPorts();
    res.json({ ports, connected: driver.isOpen() });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/connect", async (req, res) => {
  const body = parseOrReject(res, ConnectSchema, req.body);
  if (!body) return;
  const portPath = body.path;
  try {
    autoConnectPaused = false;
    // Pick the driver for this port (by VID/PID) before opening.
    const ports = await listPorts();
    await ensureDriverFor(ports.find((p) => p.path === portPath) ?? { path: portPath });
    await driver.open(portPath);
    let version: string;
    try {
      version = await driver.handshake();
    } catch (verr) {
      await driver.close().catch(() => {});
      return res.status(502).json({
        error: `Connected to ${portPath} but firmware did not identify as a supported plotter. ${(verr as Error).message}`,
      });
    }
    await driver.setAbsoluteMode().catch(() => {});
    if (originEstablished) {
      // Reconnecting within a session — keep the origin the user already has.
      notify("warn", 'Reconnected; kept the existing origin. Use "Set origin here" to re-zero.');
    } else {
      // First connect of the session: treat the current pen position as origin.
      await setOriginHere().catch(() => {});
    }
    currentPath = portPath;
    currentVersion = version;
    broadcast({ type: "connection", connected: true, path: portPath, version, ...driverMeta() });
    res.json({ connected: true, path: portPath, version, ...driverMeta() });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/disconnect", async (_req, res) => {
  try {
    await driver.close();
    currentPath = null;
    currentVersion = null;
    // Explicit disconnect ends the session — the next connect re-zeros.
    originEstablished = false;
    autoConnectPaused = true;
    broadcast({ type: "connection", connected: false });
    res.json({ connected: false });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/pen", async (req, res) => {
  const body = parseOrReject(res, PenSchema, req.body);
  if (!body) return;
  const opts = parseOrReject(res, PlotOptionsBodySchema, (req.body as { options?: unknown }).options);
  if (!opts) return;
  try {
    if (body.state === "down") await plotter.penDown(opts);
    else await plotter.penUp(opts);
    res.json({ ok: true, state: body.state });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/motors", async (req, res) => {
  const { enable } = req.body as { enable?: boolean };
  try {
    if (enable === false) await plotter.sleep();
    // No explicit enable command in DrawCore; motors come back on with the next move.
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Diagnostic: compare the firmware's step counter with the host's tracked
// position. Read-only, and only meaningful right after a plot that started from
// a set origin — the origin clears both counters, so the two must then agree.
// Not every protocol exposes a counter, hence the 501.
app.get("/api/step-audit", async (_req, res) => {
  if (!driver.isOpen()) return res.status(400).json({ error: "not connected" });
  if (!driver.readStepAudit) {
    return res.status(501).json({ error: `${driverMeta().driverName} exposes no step counter` });
  }
  try {
    const audit = await driver.readStepAudit();
    console.log(
      `[step-audit] host=${audit.host.join(",")} device=${audit.device.join(",")} ` +
        `delta=${audit.deltaSteps.join(",")} steps` +
        (audit.deltaMm ? ` (${audit.deltaMm.x.toFixed(3)}, ${audit.deltaMm.y.toFixed(3)} mm)` : "")
    );
    res.json(audit);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/home", async (req, res) => {
  // Homing lifts the pen and travels, so it needs the operator's real pen and
  // speed settings — exactly like /api/pen. Running it on the defaults lifts an
  // EBB servo to the wrong height and commands a travel far faster than the
  // machine can start from a standstill.
  const opts = parseOrReject(res, PlotOptionsBodySchema, (req.body as { options?: unknown })?.options);
  if (!opts) return;
  try {
    await plotter.home(opts);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/set-origin", async (_req, res) => {
  try {
    await setOriginHere();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Resume-from-pin: establish the coordinate frame so a plot can continue from
// polyline N instead of the top-left origin. The operator lines the pen up over
// the END of the PREVIOUS segment (N-1) — the last point already inked on the
// paper, so there's something visible to align to — and confirms that here. We
// recompute that point from the SAME flatten → plan pipeline the plot uses (so
// it matches the plot loop exactly) and declare the pen to be there. Begin plot
// then runs with startPolylineIndex = N: its first move is the pen-up travel to
// N's start, exactly the inter-stroke travel of an uninterrupted plot, so the
// resumed strokes register with what's on the paper — no homing or re-zeroing.
// For N = 0 there is no previous stroke, so we fall back to segment 0's own
// start. `options.startPolylineIndex` selects N (0-based).
app.post("/api/set-origin-at", async (req, res) => {
  if (!driver.isOpen()) return res.status(400).json({ error: "not connected" });

  // Resume-align path: when a recovered plot exists (paused/resumable, not live
  // in this process), align to ITS baked reference point directly — no re-plan
  // from the SVG. This is the determinism win: the alignment target comes from
  // the exact geometry the plot will draw, immune to any flatten/optimize change.
  if (activePlot && !plotter.isRunning()) {
    const idx = activePlot.nextIndex;
    const ref = referencePointFor(activePlot.baked, idx);
    if (!ref) return res.status(400).json({ error: "no reference point for the active plot" });
    try {
      await plotter.setPositionHere(ref.x, ref.y, activePlot.options);
      activePlot.referencePoint = ref;
      originEstablished = true;
      return res.json({ ok: true, index: idx, x: ref.x, y: ref.y });
    } catch (err) {
      return res.status(500).json({ error: (err as Error).message });
    }
  }

  // Pin-before-plot path (no active plot): re-plan the posted svg+options and
  // align to the selected start index.
  const svg = parseOrReject(res, SvgFieldSchema, req.body?.svg);
  if (svg === undefined) return;
  const opts = parseOrReject(res, PlotOptionsBodySchema, req.body?.options);
  if (!opts) return;
  if (plotter.isRunning()) return res.status(409).json({ error: "already plotting" });
  try {
    const flat = await flattenSvg(svg, { mmPerUnit: opts.svgUnitsToMm });
    // Same pipeline the plot loop uses (transform → optimize → reverse → clamp),
    // so polyline endpoints match exactly what the plot will pen-down at.
    const polylines = planPolylines(flat, opts);
    const count = polylines.length;
    if (count === 0) return res.status(400).json({ error: "nothing to plot" });
    const idx = Math.max(0, Math.min(opts.startPolylineIndex | 0, count - 1));
    const ref = referencePointFor(polylines, idx);
    if (!ref) return res.status(400).json({ error: "segment has no reference point" });
    await plotter.setPositionHere(ref.x, ref.y, opts);
    originEstablished = true;
    res.json({ ok: true, index: idx, x: ref.x, y: ref.y });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/optimize", async (req, res) => {
  const svg = parseOrReject(res, SvgFieldSchema, req.body?.svg);
  if (svg === undefined) return;
  try {
    // Looser sampling — optimize stats only need the polyline topology, not
    // pen-quality density.
    const flat = await flattenSvg(svg, { maxChordMm: 0.5 });
    const { stats } = optimizePolylines(flat.polylines);
    res.json({ stats });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/plan", async (req, res) => {
  const svg = parseOrReject(res, SvgFieldSchema, req.body?.svg);
  if (svg === undefined) return;
  const opts = parseOrReject(res, PlotOptionsBodySchema, req.body?.options);
  if (!opts) return;
  try {
    const flat = await flattenSvg(svg, { mmPerUnit: opts.svgUnitsToMm });
    const polylines = planPolylines(flat, opts);
    res.json({ polylines });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/preview", async (req, res) => {
  const svg = parseOrReject(res, SvgFieldSchema, req.body?.svg);
  if (svg === undefined) return;
  try {
    // Preview is for the screen, not the plotter — coarser sampling keeps
    // the websocket payload small for huge SVGs.
    const flat = await flattenSvg(svg, { maxChordMm: 0.5 });
    res.json({
      viewBox: flat.viewBox,
      polylineCount: flat.polylines.length,
      polylines: flat.polylines,
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post("/api/plot", async (req, res) => {
  console.log(
    `[plot] request: svgBytes=${req.body?.svg?.length ?? 0} connected=${driver.isOpen()} plotting=${plotter.isRunning()}`
  );
  const projectId = typeof req.body?.projectId === "string" ? req.body.projectId : undefined;
  const opts = parseOrReject(res, PlotOptionsBodySchema, req.body?.options);
  if (!opts) {
    console.log(`[plot] rejected: invalid options`);
    return;
  }
  // svg is required for an ad-hoc plot; with a projectId the geometry comes from
  // the stored project, so svg may be omitted.
  let svg: string | undefined;
  if (!projectId) {
    svg = parseOrReject(res, SvgFieldSchema, req.body?.svg);
    if (svg === undefined) {
      console.log(`[plot] rejected: invalid svg`);
      return;
    }
  }
  if (!driver.isOpen()) {
    console.log(`[plot] rejected: not connected`);
    return res.status(400).json({ error: "not connected" });
  }
  if (plotter.isRunning() || plotStarting) {
    console.log(`[plot] rejected: already plotting`);
    return res.status(409).json({ error: "already plotting" });
  }
  plotStarting = true;

  try {
    // Resolve the project and the options its baked geometry belongs to. Loading
    // an existing project uses its own stored options (the baked was computed with
    // them); an ad-hoc plot bakes+saves the scratch project from the posted
    // svg+options. Either way the plot references a real project.
    let project;
    let plotOpts;
    if (projectId) {
      try {
        project = await readProject(projectId);
      } catch {
        return res.status(404).json({ error: "project not found" });
      }
      plotOpts = project.options;
    } else {
      project = await saveScratchSetup({
        name: "Untitled plot",
        sourceFilename: typeof req.body?.sourceFilename === "string" ? req.body.sourceFilename : "",
        svg: svg!,
        options: opts,
      });
      plotOpts = opts;
    }

    const count = project.baked.length;
    console.log(`[plot] starting: project=${project.id} polylines=${count} startIndex=${Math.min(plotOpts.startPolylineIndex | 0, count)}`);
    if (count === 0) {
      console.log(`[plot] warning: SVG flattened to 0 polylines — nothing to draw`);
    }
    res.json({ started: true, polylineCount: count, projectId: project.id });
    // beginPlot establishes the durable snapshot and flips `running` true
    // synchronously, so the reservation can drop right after (in finally).
    beginPlot(project.baked, plotOpts, project.id);
  } catch (err) {
    console.log(`[plot] failed to start: ${(err as Error).message}`);
    if (!res.headersSent) res.status(500).json({ error: (err as Error).message });
  } finally {
    plotStarting = false;
  }
});

// Scripted smoke-test: draws a small square via the same Plotter pipeline so
// you can prove the motion path works without involving the UI. Run with:
//   curl -X POST http://localhost:49787/api/plot-test
app.post("/api/plot-test", async (_req, res) => {
  console.log(`[plot-test] connected=${driver.isOpen()} plotting=${plotter.isRunning()}`);
  if (!driver.isOpen()) return res.status(400).json({ error: "not connected" });
  if (plotter.isRunning()) return res.status(409).json({ error: "already plotting" });
  const opts = parsePlotOptions({});
  const size = 20;
  const flat = {
    viewBox: { x: 0, y: 0, width: size, height: size },
    polylines: [
      [
        { x: 0, y: 0 },
        { x: size, y: 0 },
        { x: size, y: size },
        { x: 0, y: size },
        { x: 0, y: 0 },
      ],
    ],
  };
  res.json({ started: true, polylineCount: 1 });
  const onProgress = (p: PlotProgress) => {
    if (p.phase !== "drawing") console.log(`[plot-test] phase=${p.phase}${p.message ? ` msg=${p.message}` : ""}`);
    broadcast({ type: "progress", ...p });
  };
  const onStart = (polylines: { x: number; y: number }[][], startIndex: number) =>
    broadcast({ type: "plot-start", polylines, startIndex });
  // Test plots are a motion smoke-test, not a user plot — deliberately excluded
  // from the durable activePlot. plot() takes pre-planned polylines now.
  plotter.plot(planPolylines(flat, opts), opts, onProgress, onStart).catch((err) => {
    console.log(`[plot-test] failed: ${(err as Error).message}`);
    broadcast({ type: "progress", phase: "error", message: (err as Error).message });
  });
});

app.post("/api/cancel", (_req, res) => {
  plotter.cancel();
  // A live plot clears itself via the "cancelled" progress event. A RECOVERED
  // plot isn't running, so cancel() is a no-op there — clear the durable record
  // directly so the lock can't linger.
  if (activePlot && !plotter.isRunning()) {
    activePlot = null;
    persistActivePlot();
  }
  res.json({ ok: true });
});

app.post("/api/pause", (_req, res) => {
  plotter.pause();
  res.json({ ok: true });
});

app.post("/api/resume", (_req, res) => {
  plotter.resume();
  res.json({ ok: true });
});

// Resume a RECOVERED plot — one loaded from state.json after a restart, not live
// in this process. Starts a fresh plot of the snapshot's baked geometry from
// nextIndex. The operator must have re-aligned the pen first (via set-origin-at,
// which for an active plot uses the snapshot's reference point). A live pause
// uses /api/resume instead (it just unblocks the parked plot).
app.post("/api/resume-plot", (_req, res) => {
  if (!driver.isOpen()) return res.status(400).json({ error: "not connected" });
  if (plotter.isRunning() || plotStarting) return res.status(409).json({ error: "already plotting" });
  if (!activePlot) return res.status(400).json({ error: "no plot to resume" });
  plotStarting = true;
  try {
    const ap = activePlot;
    const plotOpts: PlotOptions = { ...ap.options, startPolylineIndex: ap.nextIndex };
    console.log(`[resume-plot] project=${ap.projectId} from ${ap.nextIndex}/${ap.baked.length}`);
    res.json({ started: true, polylineCount: ap.baked.length, projectId: ap.projectId, startIndex: ap.nextIndex });
    beginPlot(ap.baked, plotOpts, ap.projectId);
  } finally {
    plotStarting = false;
  }
});

app.get("/api/status", (_req, res) => {
  res.json({
    connected: driver.isOpen(),
    plotting: plotter.isRunning(),
    activePlot: activePlotSummary(),
    ...driverMeta(),
  });
});

// Full active-plot snapshot, including the `baked` instruction list, so a
// reloaded client can redraw the plot/progress overlay from the server's
// authoritative copy. Kept off /api/status (which is polled) to avoid shipping
// the heavy geometry on every poll — the client fetches this once on reconnect.
app.get("/api/active-plot", (_req, res) => {
  res.json({ activePlot });
});

// ---------- Projects (project) CRUD ----------
// REST over the Phase A store. The scratch project is hidden from listings by the
// store; these routes let the UI save/load/manage named projects.
//
// Gated behind FEATURES.projects, which is off for the 0.2.0 release: the
// feature is unfinished, so it must not be reachable even though the code ships.
// The guard runs ahead of every route below, so a client that calls one anyway
// gets a 404 rather than a partially working feature.
app.use("/api/projects", (_req, res, next) => {
  if (!FEATURES.projects) return res.status(404).json({ error: "not found" });
  next();
});

app.get("/api/projects", async (_req, res) => {
  try {
    res.json({ projects: await listProjects() });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get("/api/projects/:id", async (req, res) => {
  try {
    res.json(await readProject(req.params.id));
  } catch {
    res.status(404).json({ error: "project not found" });
  }
});

// Just the geometry + page size for a thumbnail — keeps the svg off the wire.
app.get("/api/projects/:id/baked", async (req, res) => {
  try {
    const s = await readProject(req.params.id);
    res.json({ baked: s.baked, pageWidthMm: s.options.pageWidthMm, pageHeightMm: s.options.pageHeightMm });
  } catch {
    res.status(404).json({ error: "project not found" });
  }
});

app.post("/api/projects", async (req, res) => {
  const body = parseOrReject(res, ProjectCreateSchema, req.body);
  if (!body) return;
  try {
    res.json(await createProject(body));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.patch("/api/projects/:id", async (req, res) => {
  const body = parseOrReject(res, ProjectUpdateSchema, req.body);
  if (!body) return;
  try {
    res.json(await updateProject(req.params.id, body));
  } catch {
    // updateProject reads the existing file first; a missing/corrupt one throws.
    res.status(404).json({ error: "project not found" });
  }
});

app.post("/api/projects/:id/duplicate", async (req, res) => {
  try {
    res.json(await duplicateProject(req.params.id));
  } catch {
    res.status(404).json({ error: "project not found" });
  }
});

app.delete("/api/projects/:id", async (req, res) => {
  try {
    await deleteProject(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

if (IS_PROD) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // In prod this file is built to server/dist/server/src/index.js (the nested
  // layout comes from rootDir being the repo root — see server/tsconfig.json),
  // so the web bundle at repo-root dist/web is four levels up.
  const webDist = path.resolve(here, "../../../../dist/web");
  app.use(express.static(webDist));
  app.get("*", (_req, res) => res.sendFile(path.join(webDist, "index.html")));
}

// ---------- Auto-connect ----------
// Periodically scan for a recognized plotter and connect if we're not already
// connected. Lets the server come up before the plotter is plugged in / powered
// on, and recovers automatically when the USB cable is reseated.
let autoConnectBusy = false;
let autoConnectPaused = false;

async function tryAutoConnect() {
  if (autoConnectBusy || autoConnectPaused) return;
  autoConnectBusy = true;
  try {
    if (driver.isOpen()) return;
    // Device is closed — make sure cached connection state agrees.
    if (currentPath !== null) {
      currentPath = null;
      currentVersion = null;
      broadcast({ type: "connection", connected: false });
    }
    let ports;
    try {
      ports = await listPorts();
    } catch (err) {
      console.log(`[auto-connect] listPorts failed: ${(err as Error).message}`);
      return;
    }
    const candidate = ports.find((p) => p.likelyPlotter);
    if (!candidate) return;
    console.log(`[auto-connect] trying ${candidate.path}`);
    await ensureDriverFor(candidate);
    try {
      await driver.open(candidate.path);
    } catch (err) {
      console.log(`[auto-connect] open failed: ${(err as Error).message}`);
      return;
    }
    let version: string;
    try {
      version = await driver.handshake();
    } catch (err) {
      console.log(`[auto-connect] handshake failed: ${(err as Error).message}`);
      await driver.close().catch(() => {});
      return;
    }
    await driver.setAbsoluteMode().catch(() => {});
    if (originEstablished) {
      // Reconnect after a transient drop (e.g. a CH340 cable hiccup). Preserve
      // the origin — re-zeroing here would silently move it to the pen's
      // current position and ruin a resumed/subsequent plot.
      notify("warn", `Auto-reconnected to ${candidate.path}; origin preserved. Re-zero if the plotter lost power.`);
    } else {
      await setOriginHere().catch(() => {});
      notify("info", `Auto-connected to ${candidate.path}; origin set at the current position.`);
    }
    currentPath = candidate.path;
    currentVersion = version;
    console.log(`[auto-connect] connected to ${candidate.path} (${version})`);
    broadcast({ type: "connection", connected: true, path: candidate.path, version, ...driverMeta() });
  } finally {
    autoConnectBusy = false;
  }
}

setInterval(tryAutoConnect, 5000);

server.listen(PORT, HOST, () => {
  console.log(`Plotter server listening on http://${HOST}:${PORT}`);
  if (!IS_PROD) console.log(`Dev UI: http://localhost:49173`);
  // Recover an interrupted plot from state.json (resumable, not auto-started).
  recoverActivePlot();
  // Kick off the first attempt right away — don't wait 5s.
  tryAutoConnect();
});
