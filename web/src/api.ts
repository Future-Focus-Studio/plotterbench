// Public client API surface. This module is intentionally thin: it selects a
// transport (HTTP/WS today, IPC in the Electron build — see transport.ts and
// docs/STRATEGY.md) and re-exports the pieces the UI imports. Existing imports
// (App.tsx, etc.) keep importing `api`, `openWs`, and the shared types from
// "./api.js" unchanged.
import type { ActivePlot, OptimizeStats, PlotOptions, PlotSetup, PlotSetupSummary, PortInfo, WsEvent } from "@shared/types.js";
import { selectTransport } from "./transport.js";
export type { ActivePlot, OptimizeStats, PlotOptions, PlotSetup, PlotSetupSummary, PortInfo, WsEvent };
export type { ActivePlotInfo, PlotterApi, SetupInput, SetupPatch, StatusResponse, Transport } from "./transport.js";

const transport = selectTransport();

export const api = transport.api;

export function openWs(onMessage: (e: WsEvent) => void): () => void {
  return transport.subscribe(onMessage);
}
