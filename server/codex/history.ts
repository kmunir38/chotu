import type { AgentPrompt, FeedItem, FeedTurn } from "../agent/driver.js";

/** A Codex `Turn` as returned by `thread/turns/list` or `turn/completed`. Its items already use the feed's vocabulary. */
export type CodexTurnRecord = { id: string; status?: string; items?: Array<Record<string, unknown>>; error?: { message?: string } | null };

const imageTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** Items that are Codex plumbing rather than conversation content. */
const hiddenItems = new Set(["hookPrompt", "functionCallOutput", "subAgentActivity"]);

/**
 * Converts Codex turns into feed turns. A turn takes the client ID of its first prompt, which is the
 * operation-derived UUID the workspace used for it, so live events and history agree on turn IDs.
 */
export function codexFeedTurns(turns: CodexTurnRecord[]): FeedTurn[] {
  return turns.map(turn => {
    const items = (turn.items ?? []).filter(item => typeof item.type === "string" && typeof item.id === "string" && !hiddenItems.has(item.type)) as FeedItem[];
    const prompt = items.find(item => item.type === "userMessage" && typeof item.clientId === "string");
    return { id: (prompt?.clientId as string | undefined) ?? turn.id, status: turn.status ?? "completed", items };
  });
}

/** The prompt as Codex input: text (with the attachment manifest) plus supported images as local files Codex reads itself. */
export function codexInput(prompt: AgentPrompt): Array<Record<string, unknown>> {
  return [
    { type: "text", text: prompt.text, text_elements: [] },
    ...prompt.attachments.filter(item => imageTypes.has(item.mimeType)).map(item => ({ type: "localImage", path: item.storedPath })),
  ];
}

/**
 * Codex reports shell commands as `/bin/bash -lc '<command>'`. Approval policy and confinement checks look at
 * the command itself, so the wrapper is removed when it is unambiguous; anything else is kept verbatim.
 */
export function unwrapShellCommand(command: string): string {
  const match = /^\/(?:usr\/)?bin\/(?:ba|z)?sh -l?c (.+)$/s.exec(command.trim());
  if (!match) return command;
  const argument = match[1]!;
  if (/^'(?:[^']|'\\'')*'$/s.test(argument)) return argument.slice(1, -1).replace(/'\\''/g, "'");
  if (/^"(?:[^"\\]|\\.)*"$/s.test(argument)) return argument.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  return command;
}
