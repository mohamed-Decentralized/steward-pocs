import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Process-local serialized JSON store using an async mutex queue, atomic
 * temp-file renames, and an mtime-validated in-memory snapshot cache to avoid
 * redundant disk reads/parses on hot page renders.
 */
export class AtomicJsonStore<T extends Record<string, unknown>> {
  readonly #filePath: string;
  readonly #defaultFactory: () => T;
  #queue: Promise<unknown> = Promise.resolve();
  #cached: T | undefined;
  #cachedMtimeMs = -1;
  #cachedSize = -1;

  constructor(filePath: string, defaultFactory: () => T) {
    this.#filePath = filePath;
    this.#defaultFactory = defaultFactory;
  }

  /** Reads and normalizes the current store snapshot (cached in RAM when unchanged on disk). */
  async read(): Promise<T> {
    return this.#enqueue(async () => structuredClone(await this.#readUnlocked()));
  }

  /** Applies an atomic read-modify-write update under the store mutex. */
  async update<R>(mutator: (draft: T) => Promise<R> | R): Promise<R> {
    return this.#enqueue(async () => {
      const snapshot = structuredClone(await this.#readUnlocked());
      const result = await mutator(snapshot);
      await this.#writeUnlocked(snapshot);
      return result;
    });
  }

  #enqueue<R>(task: () => Promise<R>): Promise<R> {
    const run = this.#queue.then(task, task);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #readUnlocked(): Promise<T> {
    try {
      const info = await stat(this.#filePath);
      if (this.#cached !== undefined && info.mtimeMs === this.#cachedMtimeMs && info.size === this.#cachedSize) {
        return this.#cached;
      }
      const raw = await readFile(this.#filePath, "utf8");
      const parsed = JSON.parse(raw) as T;
      this.#cached = parsed;
      this.#cachedMtimeMs = info.mtimeMs;
      this.#cachedSize = info.size;
      return parsed;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#cached = undefined;
        this.#cachedMtimeMs = -1;
        this.#cachedSize = -1;
        return this.#defaultFactory();
      }
      throw error;
    }
  }

  async #writeUnlocked(data: T): Promise<void> {
    await mkdir(dirname(this.#filePath), { recursive: true });
    const temporary = `${this.#filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, JSON.stringify(data, null, 2), "utf8");
    await rename(temporary, this.#filePath);
    this.#cached = structuredClone(data);
    try {
      const info = await stat(this.#filePath);
      this.#cachedMtimeMs = info.mtimeMs;
      this.#cachedSize = info.size;
    } catch {
      this.#cachedMtimeMs = -1;
      this.#cachedSize = -1;
    }
  }
}

export interface ActivityEntry {
  at: string;
  label: string;
  tone: "info" | "warning" | "success";
}

/** Creates a timestamped activity entry for case/request timelines. */
export function makeActivity(label: string, tone: ActivityEntry["tone"] = "info"): ActivityEntry {
  return { at: new Date().toISOString(), label, tone };
}

/** Appends an activity entry while keeping the trailing 12 entries. */
export function appendActivity<T extends { updatedAt: string; activity?: ActivityEntry[] }>(
  item: T,
  label: string,
  tone: ActivityEntry["tone"] = "info",
): void {
  item.updatedAt = new Date().toISOString();
  item.activity = [...(item.activity ?? []), makeActivity(label, tone)].slice(-12);
}
