export type FeedAttachment = { id?: string; name: string; mimeType: string; contentUrl?: string };
export type Feed = { key: string; kind: "user" | "agent" | "command" | "file" | "system" | "progress"; text: string; attachments?: FeedAttachment[]; title?: string; status?: string; at?: string; turnId?: string; optimistic?: boolean };

export function mapItem(x: any, turnId?: string): Feed | null {
  const base = { key: `h-${x.id ?? `${turnId ?? "thread"}-${x.type ?? "activity"}`}`, turnId };
  if (x.type === "userMessage") {
    const content = Array.isArray(x.content) ? x.content : [];
    const attachments = content.filter((item: any) => item?.type === "attachment" || item?.type === "localImage" || item?.type === "mention").map((item: any) => ({
      id: typeof item.id === "string" ? item.id : undefined,
      name: typeof item.name === "string" ? item.name : item.type === "localImage" ? "Image" : "Attachment",
      mimeType: typeof item.mimeType === "string" ? item.mimeType : item.type === "localImage" ? "image/*" : "application/octet-stream",
      contentUrl: typeof item.contentUrl === "string" ? item.contentUrl : undefined,
    }));
    return { ...base, kind: "user", text: content.map((item: any) => typeof item?.text === "string" ? item.text : "").filter(Boolean).join("\n"), attachments };
  }
  if (x.type === "agentMessage") return { ...base, kind: "agent", text: x.text ?? "" };
  if (x.type === "commandExecution") return { ...base, kind: "command", title: x.command, text: x.aggregatedOutput ?? "", status: x.status };
  if (x.type === "fileChange") return { ...base, kind: "file", title: "File changes", text: (x.changes ?? []).map((c: any) => `${c.path}\n${c.diff ?? ""}`).join("\n\n"), status: x.status };
  if (x.type === "plan") return { ...base, kind: "progress", title: "Plan", text: x.text ?? "" };
  if (x.type === "reasoning") return { ...base, kind: "progress", title: "Reasoning summary", text: [...(x.summary ?? []), ...(x.content ?? [])].join("\n") };
  if (x.type === "mcpToolCall") return { ...base, kind: "progress", title: `${x.server ?? "MCP"} · ${x.tool ?? "tool"}`, text: activityText(x.result ?? x.error ?? x.arguments), status: x.status };
  if (x.type === "dynamicToolCall") return { ...base, kind: "progress", title: `${x.namespace ? `${x.namespace} · ` : ""}${x.tool ?? "tool"}`, text: activityText(x.contentItems ?? x.arguments), status: x.status ?? (x.success === false ? "failed" : undefined) };
  if (x.type === "collabAgentToolCall") return { ...base, kind: "progress", title: `Agent · ${x.tool ?? "activity"}`, text: [x.prompt, ...(x.receiverThreadIds ?? []).map((id: string) => `Agent: ${id}`)].filter(Boolean).join("\n"), status: x.status };
  if (x.type === "subAgentActivity") return { ...base, kind: "progress", title: "Agent activity", text: `${x.kind ?? "update"}${x.agentPath ? ` · ${x.agentPath}` : ""}` };
  if (x.type === "webSearch") return { ...base, kind: "progress", title: "Web search", text: x.query ?? x.action?.query ?? x.status ?? "Search completed", status: x.status };
  if (x.type === "imageView") return { ...base, kind: "progress", title: "Viewed image", text: x.path ?? "Image inspected" };
  if (x.type === "imageGeneration") return { ...base, kind: "progress", title: "Image generation", text: x.revisedPrompt ?? x.status ?? "Image generated", status: x.status };
  if (x.type === "contextCompaction") return { ...base, kind: "system", title: "Context compacted", text: "The agent compacted this conversation so it can continue." };
  if (x.type === "enteredReviewMode" || x.type === "exitedReviewMode") return { ...base, kind: "progress", title: x.type === "enteredReviewMode" ? "Review started" : "Review finished", text: x.review ?? "" };
  return { ...base, kind: "progress", title: humanize(x.type ?? "Activity"), text: x.status ? `Status: ${x.status}` : "The agent recorded an activity update." };
}

export function mergeHistory(current: Feed[], turns: any[]): Feed[] {
  const all: Feed[] = [];
  for (const turn of turns) {
    for (const item of turn.items ?? []) { const mapped = mapItem(item, turn.id); if (mapped) all.push(mapped); }
    if (turn.error?.message) all.push({ key: `error-${turn.id}`, kind: "system", turnId: turn.id, text: turn.error.message });
  }
  const keys = new Set(all.map(x => x.key));
  const userTurns = new Set(all.filter(x => x.kind === "user").map(x => x.turnId).filter(Boolean));
  // A history read can finish after newer SSE deltas. Never roll back live text.
  return [...all.map(item => {
    const live = current.find(x => x.key === item.key);
    return live && (live.text.length > item.text.length || (!item.attachments?.length && live.attachments?.length))
      ? { ...item, text: live.text.length > item.text.length ? live.text : item.text, attachments: item.attachments?.length ? item.attachments : live.attachments, status: live.status }
      : item;
  }), ...current.filter(x => !keys.has(x.key) && !(x.optimistic && x.turnId && userTurns.has(x.turnId)))];
}

export function updateFeed(current: Feed[], event: any): Feed[] {
  const p = event.params ?? {}, item = p.item;
  if ((event.method === "item/started" || event.method === "item/completed") && item) {
    const mapped = mapItem(item, p.turnId); if (!mapped) return current;
    const next = current.filter(x => !(x.optimistic && x.turnId && x.turnId === p.turnId && mapped.kind === "user"));
    return next.some(x => x.key === mapped.key) ? next.map(x => x.key === mapped.key ? mapped : x) : [...next, mapped];
  }
  if (event.method === "turn/completed") {
    const next = current.map(x => x.turnId === p.turn?.id && x.status === "inProgress" ? { ...x, status: p.turn.status } : x);
    return p.turn?.error?.message ? [...next, { key: `error-${p.turn.id}`, kind: "system", turnId: p.turn.id, text: p.turn.error.message }] : next;
  }
  let key: string, kind: Feed["kind"], text: string, replace = false;
  if (event.method === "item/agentMessage/delta") { key = `h-${p.itemId}`; kind = "agent"; text = p.delta; }
  else if (event.method === "item/commandExecution/outputDelta") { key = `h-${p.itemId}`; kind = "command"; text = p.delta; }
  else if (["item/fileChange/patchUpdated", "turn/diff/updated"].includes(event.method)) { key = `diff-${p.itemId ?? p.turnId}`; kind = "file"; text = p.patch ?? p.diff ?? "Files changed"; replace = true; }
  else if (event.method === "item/plan/delta") { key = `h-${p.itemId}`; kind = "progress"; text = p.delta; }
  else if (event.method === "item/mcpToolCall/progress") { key = `h-${p.itemId}`; kind = "progress"; text = p.message ?? p.progress ?? "Tool is working…"; replace = true; }
  else if (event.method === "error") return [...current, { key: `error-${p.turnId ?? Date.now()}`, kind: "system", text: p.error?.message ?? "Turn failed" }];
  else if (event.method === "agent/notice") { key = `notice-${p.key ?? p.turnId}`; kind = "system"; text = p.text ?? ""; replace = true; }
  else return current;
  const found = current.some(x => x.key === key);
  return found ? current.map(x => x.key === key ? { ...x, text: replace ? text : x.text + (text ?? "") } : x) : [...current, { key, kind, text: text ?? "", turnId: p.turnId, status: kind === "file" || kind === "system" ? undefined : "inProgress" }];
}

function activityText(value: unknown): string {
  if (value == null) return "No additional details.";
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return "Activity details are unavailable."; }
}
function humanize(value: string): string { return value.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").replace(/^./, letter => letter.toUpperCase()); }
