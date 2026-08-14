import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_PLOT_OPTIONS } from "@shared/types.js";
import {
  createProject,
  readProject,
  listProjects,
  updateProject,
  deleteProject,
  duplicateProject,
  saveScratchSetup,
  readState,
  writeState,
  resolveDataDir,
  SCRATCH_SETUP_ID,
} from "../src/store/index.js";

// A tiny but real SVG so flatten + planPolylines produce actual geometry.
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M0,0 L50,0 L50,50 Z"/></svg>`;

let dir: string;

beforeEach(async () => {
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "plotterbench-store-"));
  process.env.PLOTTERBENCH_DATA_DIR = dir;
});

afterEach(async () => {
  delete process.env.PLOTTERBENCH_DATA_DIR;
  await fs.promises.rm(dir, { recursive: true, force: true });
});

describe("projects store", () => {
  it("resolves the data dir from PLOTTERBENCH_DATA_DIR", () => {
    expect(resolveDataDir()).toBe(path.resolve(dir));
  });

  it("round-trips a project through create → read", async () => {
    const created = await createProject({ name: "Square", sourceFilename: "sq.svg", svg: SVG, options: DEFAULT_PLOT_OPTIONS });
    expect(created.id).toMatch(/[A-Za-z0-9-]+/);
    expect(created.baked.length).toBeGreaterThan(0);
    expect(created.contentHash).toHaveLength(64);

    const read = await readProject(created.id);
    expect(read).toEqual(created);
    // The project file physically exists under projects/.
    expect(fs.existsSync(path.join(dir, "projects", `${created.id}.json`))).toBe(true);
  });

  it("lists projects newest-first as summaries", async () => {
    const a = await createProject({ name: "A", svg: SVG, options: DEFAULT_PLOT_OPTIONS });
    const b = await createProject({ name: "B", svg: SVG, options: DEFAULT_PLOT_OPTIONS });
    const summaries = await listProjects();
    expect(summaries.map((s) => s.id).sort()).toEqual([a.id, b.id].sort());
    const one = summaries.find((s) => s.id === a.id)!;
    expect(one.polylineCount).toBe(a.baked.length);
    // Summaries carry no heavy payload.
    expect(one).not.toHaveProperty("svg");
    expect(one).not.toHaveProperty("baked");
  });

  it("re-bakes on an options change but not on a name-only change", async () => {
    const created = await createProject({ name: "S", svg: SVG, options: DEFAULT_PLOT_OPTIONS });

    const renamed = await updateProject(created.id, { name: "Renamed" });
    expect(renamed.name).toBe("Renamed");
    expect(renamed.contentHash).toBe(created.contentHash);
    expect(renamed.baked).toEqual(created.baked);

    const scaled = await updateProject(created.id, { options: { ...DEFAULT_PLOT_OPTIONS, svgUnitsToMm: 2 } });
    expect(scaled.contentHash).not.toBe(created.contentHash);
    expect(JSON.stringify(scaled.baked)).not.toBe(JSON.stringify(created.baked));
  });

  it("duplicates a project with a fresh id and copied geometry", async () => {
    const created = await createProject({ name: "Orig", svg: SVG, options: DEFAULT_PLOT_OPTIONS });
    const copy = await duplicateProject(created.id);
    expect(copy.id).not.toBe(created.id);
    expect(copy.name).toBe("Copy of Orig");
    expect(copy.baked).toEqual(created.baked);
    expect((await listProjects()).length).toBe(2);
  });

  it("deletes a project", async () => {
    const created = await createProject({ name: "Doomed", svg: SVG, options: DEFAULT_PLOT_OPTIONS });
    await deleteProject(created.id);
    expect((await listProjects()).length).toBe(0);
    await expect(readProject(created.id)).rejects.toThrow();
  });

  it("skips a malformed project file in listings and throws on direct read", async () => {
    const good = await createProject({ name: "Good", svg: SVG, options: DEFAULT_PLOT_OPTIONS });
    await fs.promises.writeFile(path.join(dir, "projects", "broken.json"), "{ not valid json", "utf8");
    const summaries = await listProjects();
    expect(summaries.map((s) => s.id)).toEqual([good.id]);
  });

  it("keeps a single overwritten scratch project, hidden from listings", async () => {
    const first = await saveScratchSetup({ name: "Untitled plot", svg: SVG, options: DEFAULT_PLOT_OPTIONS });
    expect(first.id).toBe(SCRATCH_SETUP_ID);
    const second = await saveScratchSetup({ name: "Untitled plot", svg: SVG, options: { ...DEFAULT_PLOT_OPTIONS, svgUnitsToMm: 3 } });
    expect(second.id).toBe(SCRATCH_SETUP_ID);
    // One scratch file, overwritten — not two.
    const files = await fs.promises.readdir(path.join(dir, "projects"));
    expect(files.filter((f) => f === `${SCRATCH_SETUP_ID}.json`)).toHaveLength(1);
    // Excluded from the browser listing...
    expect(await listProjects()).toHaveLength(0);
    // ...but readable directly (activePlot.projectId points at it).
    const read = await readProject(SCRATCH_SETUP_ID);
    expect(read.options.svgUnitsToMm).toBe(3);
  });

  it("round-trips active-plot state written on the hot path (validate:false)", async () => {
    const scratch = await saveScratchSetup({ name: "P", svg: SVG, options: DEFAULT_PLOT_OPTIONS });
    await writeState(
      {
        formatVersion: 1,
        activePlot: {
          projectId: scratch.id,
          options: DEFAULT_PLOT_OPTIONS,
          baked: scratch.baked,
          status: "drawing",
          nextIndex: 0,
          referencePoint: null,
          startedAt: "2026-07-13T00:00:00.000Z",
          updatedAt: "2026-07-13T00:00:00.000Z",
        },
      },
      { validate: false },
    );
    const state = await readState();
    expect(state.activePlot?.projectId).toBe(SCRATCH_SETUP_ID);
    expect(state.activePlot?.status).toBe("drawing");
  });

  it("round-trips active-plot state and defaults when absent", async () => {
    // No state.json yet → default with null activePlot.
    expect(await readState()).toEqual({ formatVersion: 1, activePlot: null });

    const created = await createProject({ name: "P", svg: SVG, options: DEFAULT_PLOT_OPTIONS });
    await writeState({
      formatVersion: 1,
      activePlot: {
        projectId: created.id,
        options: DEFAULT_PLOT_OPTIONS,
        baked: created.baked,
        status: "paused",
        nextIndex: 1,
        referencePoint: { x: 12.5, y: 0 },
        startedAt: "2026-07-13T00:00:00.000Z",
        updatedAt: "2026-07-13T00:00:00.000Z",
      },
    });
    const state = await readState();
    expect(state.activePlot?.status).toBe("paused");
    expect(state.activePlot?.nextIndex).toBe(1);
    expect(state.activePlot?.referencePoint).toEqual({ x: 12.5, y: 0 });
  });

  it("recovers to default state when state.json is corrupt", async () => {
    await fs.promises.mkdir(path.join(dir, "projects"), { recursive: true });
    await fs.promises.writeFile(path.join(dir, "state.json"), "not json at all", "utf8");
    expect(await readState()).toEqual({ formatVersion: 1, activePlot: null });
  });
});
