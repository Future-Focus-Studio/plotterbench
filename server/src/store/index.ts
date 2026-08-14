// The projects store: durable CRUD for projects plus atomic read/write of the
// singleton active-plot state. This is the on-disk foundation every other
// projects phase builds on; it intentionally does NOT touch /api/plot, the
// Plotter, or any route/WS behavior (that's Phase B).
//
// Durability discipline: every file is written temp-then-rename so a crash
// mid-write can't leave a torn/partial file (rename is atomic within a
// filesystem). Every file is validated against the shared zod schema on read;
// a corrupt or hand-edited file is rejected (readProject/readState) or skipped
// (listProjects) rather than crashing the server or feeding bad geometry to the
// motors.

import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { flattenSvg } from "../svg.js";
import { planPolylines } from "../plotter.js";
import {
  ActivePlotState,
  PROJECT_FORMAT_VERSION,
  PlotOptions,
  Project,
  ProjectSummary,
  Point,
} from "../../../shared/types.js";
import {
  ActivePlotStateSchema,
  ProjectHeaderSchema,
  ProjectSchema,
} from "../../../shared/schema.js";
import { ensureDataDir, setupsDir, stateFilePath } from "./data-dir.js";

export { resolveDataDir } from "./data-dir.js";

/**
 * The single reserved id for the "scratch" project — the current unsaved ad-hoc
 * plot (drag an SVG, hit Plot without saving). Overwritten on each ad-hoc plot
 * and hidden from listProjects, so there is exactly one and it never clutters the
 * browser. A future "Save" promotes it to a named project. Keeping it a real file
 * means every plot references a valid project (`activePlot.projectId`).
 */
export const SCRATCH_SETUP_ID = "scratch";

export interface CreateSetupInput {
  name: string;
  sourceFilename?: string;
  svg: string;
  options: PlotOptions;
}

export interface UpdateSetupPatch {
  name?: string;
  sourceFilename?: string;
  svg?: string;
  options?: PlotOptions;
}

// ---- Projects CRUD ----

export async function createProject(input: CreateSetupInput): Promise<Project> {
  const { baked, contentHash } = await bake(input.svg, input.options);
  const now = new Date().toISOString();
  const project: Project = {
    formatVersion: PROJECT_FORMAT_VERSION,
    id: randomUUID(),
    name: input.name,
    sourceFilename: input.sourceFilename ?? "",
    createdAt: now,
    updatedAt: now,
    svg: input.svg,
    options: input.options,
    baked,
    contentHash,
  };
  await writeSetupFile(project);
  return project;
}

export async function readProject(id: string): Promise<Project> {
  const raw = await fs.promises.readFile(setupFilePath(id), "utf8");
  return ProjectSchema.parse(JSON.parse(raw));
}

/**
 * Create-or-overwrite the reserved scratch project from an ad-hoc plot's
 * svg+options. Always the same id (SCRATCH_SETUP_ID), so ad-hoc plots don't
 * pile up files, and it's excluded from listProjects.
 */
export async function saveScratchSetup(input: CreateSetupInput): Promise<Project> {
  const { baked, contentHash } = await bake(input.svg, input.options);
  const now = new Date().toISOString();
  const project: Project = {
    formatVersion: PROJECT_FORMAT_VERSION,
    id: SCRATCH_SETUP_ID,
    name: input.name,
    sourceFilename: input.sourceFilename ?? "",
    createdAt: now,
    updatedAt: now,
    svg: input.svg,
    options: input.options,
    baked,
    contentHash,
  };
  await writeSetupFile(project);
  return project;
}

/** Newest-first summaries. Unreadable/invalid files are skipped, not fatal. */
export async function listProjects(): Promise<ProjectSummary[]> {
  await ensureDataDir();
  const dir = setupsDir();
  const files = await fs.promises.readdir(dir);
  const out: ProjectSummary[] = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    if (f === `${SCRATCH_SETUP_ID}.json`) continue; // the unsaved ad-hoc plot
    try {
      const raw = await fs.promises.readFile(path.join(dir, f), "utf8");
      const h = ProjectHeaderSchema.parse(JSON.parse(raw));
      out.push({
        id: h.id,
        name: h.name,
        sourceFilename: h.sourceFilename,
        createdAt: h.createdAt,
        updatedAt: h.updatedAt,
        polylineCount: h.baked.length,
        pageWidthMm: h.options.pageWidthMm,
        pageHeightMm: h.options.pageHeightMm,
      });
    } catch (err) {
      console.warn(`[store] skipping unreadable project file ${f}: ${(err as Error).message}`);
    }
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return out;
}

export async function updateProject(id: string, patch: UpdateSetupPatch): Promise<Project> {
  const existing = await readProject(id);
  const next: Project = { ...existing };
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.sourceFilename !== undefined) next.sourceFilename = patch.sourceFilename;
  if (patch.svg !== undefined) next.svg = patch.svg;
  if (patch.options !== undefined) next.options = patch.options;

  // Re-bake only when the inputs that determine geometry actually changed.
  const newHash = computeContentHash(next.svg, next.options);
  if (newHash !== existing.contentHash) {
    const { baked, contentHash } = await bake(next.svg, next.options);
    next.baked = baked;
    next.contentHash = contentHash;
  }
  next.updatedAt = new Date().toISOString();
  await writeSetupFile(next);
  return next;
}

export async function deleteProject(id: string): Promise<void> {
  await fs.promises.rm(setupFilePath(id), { force: true });
}

export async function duplicateProject(id: string): Promise<Project> {
  const src = await readProject(id);
  const now = new Date().toISOString();
  const copy: Project = {
    ...src,
    id: randomUUID(),
    name: `Copy of ${src.name}`,
    createdAt: now,
    updatedAt: now,
  };
  await writeSetupFile(copy);
  return copy;
}

// ---- Singleton active-plot state ----

export async function readState(): Promise<ActivePlotState> {
  await ensureDataDir();
  try {
    const raw = await fs.promises.readFile(stateFilePath(), "utf8");
    return ActivePlotStateSchema.parse(JSON.parse(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaultState();
    // A torn or hand-broken state.json must not brick startup — fall back to a
    // clean default rather than throwing.
    console.warn(`[store] state.json unreadable, using default: ${(err as Error).message}`);
    return defaultState();
  }
}

/**
 * Persist the singleton state atomically. Validation defaults on, but the
 * throttled progress writes during a live plot pass `{ validate: false }` — the
 * in-memory state is built from already-validated data and re-deep-validating a
 * large `baked` array on every progress tick would burn CPU on the plot's hot
 * path for no safety gain.
 */
export async function writeState(
  state: ActivePlotState,
  opts: { validate?: boolean } = {},
): Promise<void> {
  await ensureDataDir();
  const data = opts.validate === false ? state : ActivePlotStateSchema.parse(state);
  await atomicWriteFile(stateFilePath(), JSON.stringify(data, null, 2));
}

function defaultState(): ActivePlotState {
  return { formatVersion: PROJECT_FORMAT_VERSION, activePlot: null };
}

// ---- Internals ----

/**
 * Flatten + plan the SVG into page-mm polylines (the same transform → optimize
 * → reverse → clamp pipeline the plot loop uses via planPolylines), and hash the
 * inputs. Mirrors how /api/plot flattens (mmPerUnit = svgUnitsToMm) so a project's
 * baked geometry matches what an uninterrupted plot of the same svg+options
 * would draw.
 */
async function bake(svg: string, options: PlotOptions): Promise<{ baked: Point[][]; contentHash: string }> {
  const flat = await flattenSvg(svg, { mmPerUnit: options.svgUnitsToMm });
  const baked = planPolylines(flat, options);
  return { baked, contentHash: computeContentHash(svg, options) };
}

function computeContentHash(svg: string, options: PlotOptions): string {
  return createHash("sha256")
    .update(svg)
    .update(" ")
    .update(canonicalOptions(options))
    .digest("hex");
}

/** Key-sorted JSON so a hash is stable regardless of key insertion order. */
function canonicalOptions(options: PlotOptions): string {
  const src = options as unknown as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(src).sort()) sorted[k] = src[k];
  return JSON.stringify(sorted);
}

async function writeSetupFile(project: Project): Promise<void> {
  await ensureDataDir();
  const validated = ProjectSchema.parse(project);
  await atomicWriteFile(setupFilePath(validated.id), JSON.stringify(validated, null, 2));
}

function setupFilePath(id: string): string {
  assertSafeId(id);
  return path.join(setupsDir(), `${id}.json`);
}

/** Guard against path traversal — ids are uuids, but reads take external input. */
function assertSafeId(id: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`invalid project id: ${JSON.stringify(id)}`);
}

let tmpSeq = 0;

/** Write via a unique temp file in the same dir, then atomically rename over it. */
async function atomicWriteFile(file: string, data: string): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${tmpSeq++}.tmp`);
  await fs.promises.writeFile(tmp, data, "utf8");
  try {
    await fs.promises.rename(tmp, file);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
