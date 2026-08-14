// Resolves where projects live on disk. This is the server's first-ever
// persistent-storage location, so it establishes the convention:
//   <dataDir>/projects/<id>.json   — the project collection (one file per project)
//   <dataDir>/state.json         — the singleton active-plot state
//
// The directory is resolved fresh on every call (never cached at module load)
// so a test can point PLOTTERBENCH_DATA_DIR at a temp dir per-case and the store
// picks it up. The packaged Electron app sets PLOTTERBENCH_DATA_DIR to its
// userData path; only the path differs — this module and the store are shared.

import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const APP_DIR_NAME = "Plotterbench";

/**
 * The projects data directory: `PLOTTERBENCH_DATA_DIR` if set, else the
 * OS-conventional app-data location.
 */
export function resolveDataDir(): string {
  const override = process.env.PLOTTERBENCH_DATA_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return defaultDataDir();
}

function defaultDataDir(): string {
  const home = os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", APP_DIR_NAME);
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA?.trim() || path.join(home, "AppData", "Roaming");
    return path.join(appData, APP_DIR_NAME);
  }
  // Linux / other: follow the XDG base-dir spec.
  const xdg = process.env.XDG_DATA_HOME?.trim();
  return path.join(xdg || path.join(home, ".local", "share"), "plotterbench");
}

export function setupsDir(): string {
  return path.join(resolveDataDir(), "projects");
}

export function stateFilePath(): string {
  return path.join(resolveDataDir(), "state.json");
}

/** Create `<dataDir>/projects/` (and thus the data dir) if it doesn't exist. */
export async function ensureDataDir(): Promise<void> {
  await fs.promises.mkdir(setupsDir(), { recursive: true });
}
