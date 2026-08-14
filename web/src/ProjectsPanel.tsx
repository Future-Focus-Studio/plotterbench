import type { ProjectSummary } from "@shared/types.js";

type Props = {
  projects: ProjectSummary[];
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
// GET /api/projects/:id/baked endpoint remains available for it.

/**
 * The saved-projects list, rendered inside the "Open project" modal. Purely the
 * browser — the Save affordance and the modal chrome live in App.
 */
export default function ProjectsBrowser({
  projects,
  loading,
  onLoad,
  onRename,
  onDuplicate,
  onDelete,
  disabled = false,
}: Props) {
  if (loading && projects.length === 0) return <p className="project-empty">Loading…</p>;
  if (projects.length === 0) return <p className="project-empty">No saved projects yet.</p>;

  return (
    <ul className="project-list">
      {projects.map((s) => (
        <li key={s.id} className="project-row">
          <button
            className="project-load"
            onClick={() => onLoad(s.id)}
            disabled={disabled}
            title="Open this project"
          >
            <span className="project-meta">
              <span className="project-name" title={s.name}>{s.name}</span>
              <span className="project-subline">
                {s.polylineCount} strokes · {fmtDate(s.updatedAt)}
              </span>
            </span>
          </button>
          <div className="project-actions">
            <button onClick={() => onRename(s.id, s.name)} disabled={disabled} title="Rename">✎</button>
            <button onClick={() => onDuplicate(s.id)} disabled={disabled} title="Duplicate">⧉</button>
            <button onClick={() => onDelete(s.id, s.name)} disabled={disabled} title="Delete">✕</button>
          </div>
        </li>
      ))}
    </ul>
  );
}
