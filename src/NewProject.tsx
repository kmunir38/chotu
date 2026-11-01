import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, type Project } from "./api";

export function NewProject({ created, close }: { created: (project: Project) => void; close: () => void }) {
  const [name, setName] = useState(""), [slug, setSlug] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const focusable = () => [...(panel.current?.querySelectorAll<HTMLElement>("button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex='-1'])") ?? [])];
    focusable()[0]?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); close(); return; }
      if (event.key !== "Tab") return;
      const items = focusable(); if (!items.length) return;
      const first = items[0]!, last = items[items.length - 1]!;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => { document.removeEventListener("keydown", keydown); previous?.focus(); };
  }, [close]);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try { created((await api<{ project: Project }>("/api/projects", { method: "POST", body: JSON.stringify({ displayName: name, slug }) })).project); }
    catch (error) { setError((error as Error).message); } finally { setBusy(false); }
  }
  return <div className="review-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}><section ref={panel} tabIndex={-1} className="login-card" role="dialog" aria-modal="true" aria-labelledby="new-project-title"><h2 id="new-project-title">Create a project</h2><p className="muted">Create a clean private workspace with project knowledge files. Codex will work directly in this directory.</p><form className="stack" onSubmit={submit}><label>Project name<input autoFocus required maxLength={120} value={name} onChange={e => { setName(e.target.value); setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64)); }} /></label><label>Directory name<input required maxLength={64} pattern="[a-z0-9]+(-[a-z0-9]+)*" value={slug} onChange={e => setSlug(e.target.value)} /></label>{error && <p className="error" role="alert">{error}</p>}<button className="primary" disabled={busy}>{busy ? "Creating…" : "Create project"}</button><button type="button" className="ghost" disabled={busy} onClick={close}>Cancel</button></form></section></div>;
}
