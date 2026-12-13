import { useState } from "react";
import type { Approval } from "./api";

type Question = { id: string; question: string; header?: string; multiSelect?: boolean; options?: Array<{ label: string; description: string }> | null };
type DecisionOption = { token: string; label: string; tone: "primary" | "secondary" | "danger"; description?: string };
export function ApprovalCard({ approval, decide, agentName }: { approval: Approval; decide: (a: Approval, d: string, response?: unknown) => Promise<unknown>; agentName: string }) {
  const [answers, setAnswers] = useState<Record<string, string[]>>({}), [other, setOther] = useState<Record<string, string>>({}), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const params = approval.params;
  const asking = approval.method === "claude/askUserQuestion";
  const questions = asking && Array.isArray(params.questions) ? params.questions as Question[] : [];
  const toolName = typeof params.toolName === "string" ? params.toolName : "tool";
  const supplied = Array.isArray(params.decisionOptions) ? params.decisionOptions.filter((value): value is DecisionOption => Boolean(value && typeof value === "object" && typeof (value as DecisionOption).token === "string" && typeof (value as DecisionOption).label === "string" && ["primary", "secondary", "danger"].includes((value as DecisionOption).tone))) : [];
  // Without server-supplied choices, offer only refusal: the server rejects any token it did not offer.
  const decisions: DecisionOption[] = supplied.length ? supplied : [{ token: asking ? "cancel" : "decline", label: asking ? "Dismiss" : "Decline", tone: "danger" }];
  const chosen = (q: Question) => [...(answers[q.id] ?? []), ...(other[q.id]?.trim() ? [other[q.id]!.trim()] : [])];
  function toggle(q: Question, label: string) {
    setAnswers(current => {
      const existing = current[q.id] ?? [];
      const next = q.multiSelect ? (existing.includes(label) ? existing.filter(item => item !== label) : [...existing, label]) : [label];
      return { ...current, [q.id]: next };
    });
    if (!q.multiSelect) setOther(current => ({ ...current, [q.id]: "" }));
  }
  async function submit(decision: string) {
    setError("");
    const response = decision === "accept" && questions.length ? Object.fromEntries(questions.map(q => [q.id, { answers: chosen(q) }])) : undefined;
    setBusy(true); try { await decide(approval, decision, response); } catch (problem) { setError((problem as Error).message); } finally { setBusy(false); }
  }
  const heading = asking ? `${agentName} has a question`
    : toolName === "Bash" ? "Run this command?"
    : ["Edit", "Write", "NotebookEdit"].includes(toolName) ? "Allow file changes?"
    : toolName === "SandboxNetworkAccess" ? "Allow network access?"
    : toolName === "WebFetch" || toolName === "WebSearch" ? "Allow web access?"
    : `Allow ${typeof params.displayName === "string" ? params.displayName : toolName}?`;
  const summary = params.command ?? params.host ?? params.url ?? params.path ?? params.description;
  const grants = Array.isArray(params.sessionGrants) ? params.sessionGrants.filter((item): item is string => typeof item === "string") : [];
  return <article className="approval-card"><div className="approval-icon">!</div><div><p className="eyebrow">{asking ? "YOUR INPUT IS NEEDED" : "APPROVAL REQUIRED"}</p><h3>{heading}</h3>
    {typeof params.title === "string" && !asking && <p className="muted">{params.title}</p>}
    {!asking && summary != null && <pre>{String(summary)}</pre>}
    {typeof params.reason === "string" && <small>Reason: {params.reason}</small>}
    {typeof params.blockedPath === "string" && <small>Path: {params.blockedPath}</small>}
    {typeof params.cwd === "string" && <small>Directory: {params.cwd}</small>}
    {!asking && typeof params.input === "string" && <details><summary>Full request</summary><pre>{params.input}</pre></details>}
    {questions.map(q => <fieldset className="approval-question" key={q.id}><legend>{q.header ? <strong>{q.header} · </strong> : null}{q.question}</legend>
      {(q.options ?? []).map(option => <label key={option.label} className="approval-option"><input type={q.multiSelect ? "checkbox" : "radio"} name={`${approval.id}-${q.id}`} checked={(answers[q.id] ?? []).includes(option.label)} onChange={() => toggle(q, option.label)} /><span><strong>{option.label}</strong>{option.description ? ` — ${option.description}` : ""}</span></label>)}
      <input type="text" autoComplete="off" placeholder={q.options?.length ? "Or type another answer" : "Type your answer"} value={other[q.id] ?? ""} onChange={e => { const value = e.target.value; setOther(current => ({ ...current, [q.id]: value })); if (!q.multiSelect && value.trim()) setAnswers(current => ({ ...current, [q.id]: [] })); }} />
    </fieldset>)}
    {grants.length > 0 && <small>Allowing for this conversation also permits: {grants.join(", ")}</small>}
    {error && <p className="error">{error}</p>}
    {decisions.some(option => option.description) && <div className="approval-decision-notes">{decisions.filter(option => option.description).map(option => <small key={option.token}><strong>{option.label}:</strong> {option.description}</small>)}</div>}
    <div className="approval-actions">{decisions.map(option => <button key={option.token} title={option.description} disabled={busy || (option.token === "accept" && questions.some(q => !chosen(q).length))} className={option.tone} onClick={() => void submit(option.token)}>{option.label}</button>)}</div>
  </div></article>;
}
