// Empty, loading and error states (Infographic-1, "Empty, Loading and Error
// States"), shared by every app page.
import type { ReactNode } from "react";
import { Icon } from "./Icon.tsx";
import type { IconName } from "../lib/icons.ts";

export function Empty({ icon = "box", title, children, action }: { icon?: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="state">
      <span className="state-icon"><Icon name={icon} size={28} /></span>
      <p className="state-title">{title}</p>
      {children && <div className="state-text">{children}</div>}
      {action && <div className="state-action">{action}</div>}
    </div>
  );
}

export function Loading({ label = "Loading…", rows = 3 }: { label?: string; rows?: number }) {
  return (
    <div className="state is-loading" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <p className="state-title">{label}</p>
      <div className="skeleton" aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => <span key={i} style={{ width: `${92 - i * 14}%` }} />)}
      </div>
    </div>
  );
}

export function Failed({ title = "Something went wrong", children, retry }: { title?: string; children?: ReactNode; retry?: () => void }) {
  return (
    <div className="state is-error" role="alert">
      <span className="state-icon bad"><Icon name="alert" size={28} /></span>
      <p className="state-title">{title}</p>
      <div className="state-text">{children ?? "We couldn't load this content. Please try again."}</div>
      <div className="state-action">
        {retry && <button type="button" className="btn primary" onClick={retry}><Icon name="refresh" size={16} />Try again</button>}
        <a className="btn" href="/dashboard/"><Icon name="home" size={16} />Go to Dashboard</a>
      </div>
    </div>
  );
}

export function Bar({ percent, label }: { percent: number; label?: string }) {
  return (
    <span className="bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <i style={{ width: `${percent}%` }} data-status={percent >= 100 ? "done" : undefined} />
    </span>
  );
}

export function Ring({ percent, size = 92, label }: { percent: number; size?: number; label?: string }) {
  const r = 42;
  const c = 2 * Math.PI * r;
  return (
    <span className="ring" style={{ width: size, height: size }} role="img" aria-label={label ?? `${percent}%`}>
      <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden="true">
        <circle cx="50" cy="50" r={r} className="ring-track" />
        <circle cx="50" cy="50" r={r} className="ring-fill" strokeDasharray={c} strokeDashoffset={c * (1 - percent / 100)} />
      </svg>
      <b>{percent}%</b>
    </span>
  );
}
