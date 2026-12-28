// The "Activity" sidebar tab: what agents changed on this board, newest first,
// each with Undo (or Redo once undone). Hovering a change outlines its elements.
import { useEffect, useState } from "react";
import type { Change } from "./api";
import { RedoIcon, UndoIcon } from "./icons";

type Props = {
  changes: Change[] | null;
  /** The change being undone or redone right now. */
  busy: string | null;
  onUndo(change: Change): void;
  onRedo(change: Change): void;
  onHover(change: Change | null): void;
};

/** "just now", "5 min ago", "3 h ago", then the date. */
export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The current time, updated every `ms`, for relative times that stay true. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function AgentAvatar({ name }: { name: string }) {
  return (
    <span className="ap-avatar" aria-hidden="true">
      {name.trim().charAt(0).toUpperCase() || "A"}
    </span>
  );
}

export function ActivityPanel({ changes, busy, onUndo, onRedo, onHover }: Props) {
  const now = useNow(30_000);
  useEffect(() => () => onHover(null), [onHover]); // no outline left behind when the tab closes

  if (changes === null) return <div className="ap" />;
  return (
    <div className="ap">
      <p className="ap-hint">
        Every change an agent makes here. Undo puts back only what that change did: anything you changed since stays as it is.
      </p>
      {changes.length === 0 ? (
        <p className="bp-empty">No agent changes on this board yet.</p>
      ) : (
        <ul className="ap-list">
          {changes.map((c) => (
            <li
              key={c.id}
              className={c.undone ? "ap-item is-undone" : "ap-item"}
              onPointerEnter={() => onHover(c)}
              onPointerLeave={() => onHover(null)}
            >
              <div className="ap-head">
                <AgentAvatar name={c.agent} />
                <span className="ap-agent">{c.agent}</span>
                <span className="ap-time" title={new Date(c.at).toLocaleString()}>
                  {ago(c.at, now)}
                </span>
              </div>
              <div className="ap-summary">{c.summary}</div>
              <div className="ap-foot">
                {c.undone && <span className="ap-tag">Undone {ago(c.undone, now)}</span>}
                <button
                  type="button"
                  className="ap-btn"
                  disabled={busy !== null}
                  aria-busy={busy === c.id}
                  onClick={() => (c.undone ? onRedo(c) : onUndo(c))}
                >
                  {c.undone ? RedoIcon : UndoIcon}
                  <span>{c.undone ? "Redo" : "Undo"}</span>
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
