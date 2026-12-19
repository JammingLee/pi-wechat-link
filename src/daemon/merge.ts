export type MergeKind = "image" | "text" | "command";

export interface MergeTimings {
  imageWaitMs: number;
  textWaitMs: number;
  maxBatchMs: number;
}

export interface MergeEntry<T> {
  peerId: string;
  at: number;
  kind: MergeKind;
  item: T;
}

export interface MergeBatch<T> {
  peerId: string;
  kind: "merge" | "command";
  items: T[];
  startedAt: number;
  deadline: number;
}

interface OpenBatch<T> {
  peerId: string;
  items: T[];
  startedAt: number;
  deadline: number;
}

export class InboundMergeQueue<T> {
  private readonly open = new Map<string, OpenBatch<T>>();
  private readonly ready: MergeBatch<T>[] = [];
  private readonly timings: MergeTimings;

  constructor(timings: MergeTimings) {
    this.timings = {
      imageWaitMs: Math.max(0, timings.imageWaitMs),
      textWaitMs: Math.max(0, timings.textWaitMs),
      maxBatchMs: Math.max(0, timings.maxBatchMs),
    };
  }

  private waitFor(kind: "image" | "text"): number {
    return kind === "image" ? this.timings.imageWaitMs : this.timings.textWaitMs;
  }

  private close(peerId: string): void {
    const batch = this.open.get(peerId);
    if (!batch) return;
    this.open.delete(peerId);
    this.ready.push({ ...batch, kind: "merge" });
  }

  push(entry: MergeEntry<T>): boolean {
    if (entry.kind === "command") {
      this.close(entry.peerId);
      this.ready.push({
        peerId: entry.peerId,
        kind: "command",
        items: [entry.item],
        startedAt: entry.at,
        deadline: entry.at,
      });
      return true;
    }
    let batch = this.open.get(entry.peerId);
    if (batch && entry.at > batch.deadline) {
      this.close(entry.peerId);
      batch = undefined;
    }
    if (!batch) {
      const deadline = Math.min(entry.at + this.waitFor(entry.kind), entry.at + this.timings.maxBatchMs);
      this.open.set(entry.peerId, {
        peerId: entry.peerId,
        items: [entry.item],
        startedAt: entry.at,
        deadline,
      });
      return true;
    }
    batch.items.push(entry.item);
    const candidate = entry.at + this.waitFor(entry.kind);
    batch.deadline = Math.min(candidate, batch.startedAt + this.timings.maxBatchMs);
    return false;
  }

  finalizeDue(now: number): void {
    const due: OpenBatch<T>[] = [];
    for (const batch of this.open.values()) {
      if (batch.deadline <= now) due.push(batch);
    }
    due.sort((a, b) => a.deadline - b.deadline || a.startedAt - b.startedAt);
    for (const batch of due) {
      this.open.delete(batch.peerId);
      this.ready.push({ ...batch, kind: "merge" });
    }
  }

  nextReady(): MergeBatch<T> | undefined {
    return this.ready.shift();
  }

  nextDeadline(): number | undefined {
    let deadline: number | undefined;
    for (const batch of this.open.values()) {
      if (deadline === undefined || batch.deadline < deadline) deadline = batch.deadline;
    }
    return deadline;
  }

  hasPending(): boolean {
    return this.open.size > 0 || this.ready.length > 0;
  }

  reset(): void {
    this.open.clear();
    this.ready.length = 0;
  }
}
