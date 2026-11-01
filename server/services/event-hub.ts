import { EventEmitter } from "node:events";
import type { Response } from "express";

export type WorkspaceEvent = { id: number; type: string; data: Record<string, unknown>; at: string };

export class EventHub {
  private emitter = new EventEmitter();
  private history: WorkspaceEvent[] = [];
  private sequence = 0;
  private historyBytes = 0;

  publish(type: string, data: Record<string, unknown>): WorkspaceEvent {
    const event = { id: ++this.sequence, type, data, at: new Date().toISOString() };
    this.history.push(event);
    this.historyBytes += Buffer.byteLength(JSON.stringify(event));
    while (this.history.length > 500 || this.historyBytes > 4 * 1024 * 1024) this.historyBytes -= Buffer.byteLength(JSON.stringify(this.history.shift()!));
    this.emitter.emit("event", event);
    return event;
  }

  /** `visible` filters which events this stream receives (the project account sees only its own). */
  attach(res: Response, lastEventId = 0, authorized: () => boolean = () => true, visible: (event: WorkspaceEvent) => boolean = () => true): () => void {
    const allowed = () => { try { return authorized(); } catch { return false; } };
    const send = (event: WorkspaceEvent) => {
      if (res.writableEnded || res.destroyed) return;
      if (!allowed()) { res.end(); return; }
      if (!visible(event)) return;
      if (res.writableLength > 1024 * 1024) { res.destroy(); return; }
      res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify({ ...event.data, at: event.at })}\n\n`);
    };
    // Fresh connections hydrate canonical history; replaying all deltas duplicates it.
    if (lastEventId > 0) for (const event of this.history) if (event.id > lastEventId) send(event);
    const heartbeat = setInterval(() => { if (!allowed()) res.end(); else if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n"); }, 20_000);
    this.emitter.on("event", send);
    return () => { clearInterval(heartbeat); this.emitter.off("event", send); };
  }
}
