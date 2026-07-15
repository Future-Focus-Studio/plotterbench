import type { PlotSetupSummary } from "@shared/types.js";

type Props = {
  setups: PlotSetupSummary[];
  loading: boolean;
  onLoad: (id: string) => void;
  onRename: (id: string, currentName: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string, name: string) => void;
  /** Disable mutations while a plot is running. */
  disabled?: boolean;
};

function fmtDate(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : new Date(t).toLocaleString();
}

// NOTE: project thumbnails intentionally omitted for now — rendering each
// project's baked polylines as a live inline SVG is a performance problem. A
// cheaper preview (e.g. a cached raster) will be added later; the
// GET /api/setups/:id/baked endpoint remains available for it.

/**
 * The saved-projects list, rendered inside the "Open project" modal. Purely the
 * browser — the Save affordance and the modal chrome live in App.
 */
export default function SetupsBrowser({
  setups,
  loading,
  onLoad,
  onRename,
  onDuplicate,
  onDelete,
  disabled = false,
}: Props) {
  if (loading && setups.length === 0) return <p className="setup-empty">Loading…</p>;
  if (setups.length === 0) return <p className="setup-empty">No saved projects yet.</p>;

  return (
    <ul className="setup-list">
      {setups.map((s) => (
        <li key={s.id} className="setup-row">
          <button
            className="setup-load"
            onClick={() => onLoad(s.id)}
            disabled={disabled}
            title="Open this project"
          >
            <span className="setup-meta">
              <span className="setup-name" title={s.name}>{s.name}</span>
              <span className="setup-subline">
                {s.polylineCount} strokes · {fmtDate(s.updatedAt)}
              </span>
            </span>
          </button>
          <div className="setup-actions">
            <button onClick={() => onRename(s.id, s.name)} disabled={disabled} title="Rename">✎</button>
            <button onClick={() => onDuplicate(s.id)} disabled={disabled} title="Duplicate">⧉</button>
            <button onClick={() => onDelete(s.id, s.name)} disabled={disabled} title="Delete">✕</button>
          </div>
        </li>
      ))}
    </ul>
  );
}
