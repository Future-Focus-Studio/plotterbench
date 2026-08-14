// Transport abstraction.
//
// The React UI talks to the backend through a Transport, never directly through
// fetch/WebSocket. The source-available web build fulfills the contract over
// HTTP + WebSocket (createHttpTransport, below). The paid Electron build will
// fulfill the SAME contract over IPC — feature-identical, just a different wire
// When the Electron scaffold lands, add a createIpcTransport() and return it
// from selectTransport().

import type {
  ActivePlot,
  ActivePlotStatus,
  OptimizeStats,
  PlotOptions,
  Project,
  ProjectSummary,
  Point,
  PortInfo,
  WsEvent,
} from "@shared/types.js";

/** Fields a client sends to create/update a project (server bakes the rest). */
export interface SetupInput {
  name: string;
  sourceFilename?: string;
  svg: string;
  options: PlotOptions;
}
export type SetupPatch = Partial<SetupInput>;

/** The activePlot summary carried by /api/status (no heavy `baked` payload). */
export interface ActivePlotInfo {
  projectId: string;
  status: ActivePlotStatus;
  nextIndex: number;
  paused: boolean;
  /** Recovered after a restart — Resume needs align-then-resumePlot, not unblock. */
  resumable: boolean;
  polylineCount: number;
  referencePoint: Point | null;
}

export interface StatusResponse {
  connected: boolean;
  plotting: boolean;
  activePlot: ActivePlotInfo | null;
  driverId?: string;
  driverName?: string;
}

/**
 * The request/response surface the UI uses, independent of how it reaches the
 * backend. This is the contract any transport (HTTP, IPC, …) must satisfy, so it
 * doubles as the spec for the Electron IPC channel.
 */
export interface PlotterApi {
  ports(): Promise<{ ports: PortInfo[]; connected: boolean }>;
  connect(path: string): Promise<{ connected: boolean; version: string; driverId?: string; driverName?: string }>;
  disconnect(): Promise<{ connected: false }>;
  pen(state: "up" | "down", options: PlotOptions): Promise<{ ok: true }>;
  motors(enable: boolean): Promise<{ ok: true }>;
  /** Lift the pen and travel to the origin, using the operator's pen and
   *  speed settings — homing moves the machine, so it must not run on defaults. */
  home(options: PlotOptions): Promise<{ ok: true }>;
  setOrigin(): Promise<{ ok: true }>;
  /**
   * Resume-from-pin: declare the pen to be at the start of the polyline selected
   * by `options.startPolylineIndex`, so a subsequent plot(startPolylineIndex)
   * continues from that stroke without homing. Returns the (x, y) page-mm point
   * the server recomputed, for display/confirmation.
   */
  setStartPoint(svg: string, options: PlotOptions): Promise<{ ok: true; index: number; x: number; y: number }>;
  plot(svg: string, options: PlotOptions): Promise<{ started: true; polylineCount: number }>;
  cancel(): Promise<{ ok: true }>;
  pause(): Promise<{ ok: true }>;
  resume(): Promise<{ ok: true }>;

  // Active-plot recovery / resume (projects Phase D).
  status(): Promise<StatusResponse>;
  /** Full active-plot snapshot incl. `baked` — for overlay rehydration on reload. */
  activePlot(): Promise<{ activePlot: ActivePlot | null }>;
  /** Align the pen to the active plot's reference point (no svg needed). */
  alignActivePlot(): Promise<{ ok: true; index: number; x: number; y: number }>;
  /** Start a fresh plot of a recovered active plot from its nextIndex. */
  resumePlot(): Promise<{ started: true; polylineCount: number; startIndex: number }>;

  optimize(svg: string): Promise<{ stats: OptimizeStats }>;
  plan(svg: string, options: PlotOptions): Promise<{ polylines: { x: number; y: number }[][] }>;

  // Projects (projects). Save/load/manage named plot documents.
  listProjects(): Promise<{ projects: ProjectSummary[] }>;
  getProject(id: string): Promise<Project>;
  getProjectBaked(id: string): Promise<{ baked: { x: number; y: number }[][]; pageWidthMm: number; pageHeightMm: number }>;
  createProject(body: SetupInput): Promise<Project>;
  updateProject(id: string, patch: SetupPatch): Promise<Project>;
  duplicateProject(id: string): Promise<Project>;
  deleteProject(id: string): Promise<{ ok: true }>;
}

/** Subscribe to server-pushed events; returns an unsubscribe function. */
export type EventSubscribe = (onMessage: (e: WsEvent) => void) => () => void;

export interface Transport {
  api: PlotterApi;
  subscribe: EventSubscribe;
}

// --- HTTP + WebSocket transport (web / source-available build) -------------

async function req<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

function wsUrl(): string {
  // In dev, talk directly to the API server on :49787 instead of going through
  // Vite's WS proxy. The proxy hop adds no value and reliably emits EPIPE /
  // ECONNRESET noise on every HMR reload. In prod, both server and UI are on
  // the same origin so this resolves to the same place.
  const isDev = (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const host = isDev ? `${location.hostname}:49787` : location.host;
  return `${proto}://${host}/ws`;
}

export function createHttpTransport(): Transport {
  const api: PlotterApi = {
    ports: () => req("/api/ports"),
    connect: (path) => req("/api/connect", { method: "POST", body: JSON.stringify({ path }) }),
    disconnect: () => req("/api/disconnect", { method: "POST" }),
    pen: (state, options) => req("/api/pen", { method: "POST", body: JSON.stringify({ state, options }) }),
    motors: (enable) => req("/api/motors", { method: "POST", body: JSON.stringify({ enable }) }),
    home: (options) => req("/api/home", { method: "POST", body: JSON.stringify({ options }) }),
    setOrigin: () => req("/api/set-origin", { method: "POST" }),
    setStartPoint: (svg, options) => req("/api/set-origin-at", { method: "POST", body: JSON.stringify({ svg, options }) }),
    plot: (svg, options) => req("/api/plot", { method: "POST", body: JSON.stringify({ svg, options }) }),
    cancel: () => req("/api/cancel", { method: "POST" }),
    pause: () => req("/api/pause", { method: "POST" }),
    resume: () => req("/api/resume", { method: "POST" }),
    status: () => req("/api/status"),
    activePlot: () => req("/api/active-plot"),
    alignActivePlot: () => req("/api/set-origin-at", { method: "POST", body: "{}" }),
    resumePlot: () => req("/api/resume-plot", { method: "POST" }),
    optimize: (svg) => req("/api/optimize", { method: "POST", body: JSON.stringify({ svg }) }),
    plan: (svg, options) => req("/api/plan", { method: "POST", body: JSON.stringify({ svg, options }) }),
    listProjects: () => req("/api/projects"),
    getProject: (id) => req(`/api/projects/${encodeURIComponent(id)}`),
    getProjectBaked: (id) => req(`/api/projects/${encodeURIComponent(id)}/baked`),
    createProject: (body) => req("/api/projects", { method: "POST", body: JSON.stringify(body) }),
    updateProject: (id, patch) => req(`/api/projects/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    duplicateProject: (id) => req(`/api/projects/${encodeURIComponent(id)}/duplicate`, { method: "POST" }),
    deleteProject: (id) => req(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),
  };

  const subscribe: EventSubscribe = (onMessage) => {
    const url = wsUrl();
    let ws: WebSocket | null = null;
    let closed = false;
    let backoff = 500;

    const connect = () => {
      if (closed) return;
      ws = new WebSocket(url);
      ws.onopen = () => {
        backoff = 500;
      };
      ws.onmessage = (ev) => {
        try {
          onMessage(JSON.parse(ev.data));
        } catch {
          /* ignore */
        }
      };
      ws.onclose = () => {
        if (closed) return;
        const delay = backoff;
        backoff = Math.min(backoff * 2, 5000);
        setTimeout(connect, delay);
      };
      ws.onerror = () => {
        // onclose will follow and trigger reconnect.
      };
    };

    connect();

    return () => {
      closed = true;
      ws?.close();
    };
  };

  return { api, subscribe };
}

// --- Transport selection ---------------------------------------------------

/**
 * Pick the transport for the current runtime. Today there is only the HTTP/WS
 * transport. When the Electron build lands, detect the preload bridge
 * here (e.g. `window.plotterbenchIpc`) and return createIpcTransport() instead.
 */
export function selectTransport(): Transport {
  return createHttpTransport();
}
