/**
 * Demo mode: an in-memory stand-in for Firestore, shared by the fake client SDK
 * (what the web app reads) and the fake Admin SDK (what the real Cloud
 * Functions code, bundled into the demo, writes). Only the subset of
 * Firestore that this codebase uses is implemented; anything else throws a
 * clear "demo store doesn't support …" error so a gap is visible.
 *
 * Only ever bundled into demo builds (NEXT_PUBLIC_DEMO=true).
 */

export type DocData = Record<string, unknown>;

// ---------- Field values (sentinels) ----------

export class FieldValueSentinel {
  constructor(
    readonly kind: "delete" | "increment" | "arrayUnion" | "arrayRemove" | "serverTimestamp",
    readonly arg?: unknown,
  ) {}
}

// ---------- Paths ----------

export function joinPath(...segments: string[]): string {
  return segments
    .flatMap((s) => String(s).split("/"))
    .filter(Boolean)
    .join("/");
}

export function segmentsOf(path: string): string[] {
  return path.split("/").filter(Boolean);
}

export function isDocPath(path: string): boolean {
  const n = segmentsOf(path).length;
  return n > 0 && n % 2 === 0;
}

export function parentCollectionPath(docPath: string): string {
  return segmentsOf(docPath).slice(0, -1).join("/");
}

export function lastSegment(path: string): string {
  const s = segmentsOf(path);
  return s[s.length - 1] ?? "";
}

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export function autoId(): string {
  let id = "";
  for (let i = 0; i < 20; i++) id += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
  return id;
}

// ---------- Values ----------

export function clone<T>(v: T): T {
  if (v === undefined) return v;
  return JSON.parse(JSON.stringify(v)) as T;
}

export function getField(obj: unknown, field: string): unknown {
  let cur: unknown = obj;
  for (const part of field.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof FieldValueSentinel);
}

function typeRank(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "boolean") return 1;
  if (typeof v === "number") return 2;
  if (typeof v === "string") return 3;
  if (Array.isArray(v)) return 4;
  return 5;
}

export function compareValues(a: unknown, b: unknown): number {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Resolve a sentinel against the current value of the field. */
function resolveSentinel(s: FieldValueSentinel, current: unknown): unknown {
  switch (s.kind) {
    case "increment":
      return (typeof current === "number" ? current : 0) + Number(s.arg);
    case "arrayUnion": {
      const arr = Array.isArray(current) ? [...current] : [];
      for (const item of s.arg as unknown[]) if (!arr.some((x) => valuesEqual(x, item))) arr.push(item);
      return arr;
    }
    case "arrayRemove": {
      const arr = Array.isArray(current) ? current : [];
      const remove = s.arg as unknown[];
      return arr.filter((x) => !remove.some((r) => valuesEqual(x, r)));
    }
    case "serverTimestamp":
      return Date.now();
    default:
      throw new Error(`demo store: unexpected field value ${s.kind}`);
  }
}

/** Deep-merge `patch` into `target` (mutating target), resolving sentinels. */
function mergeInto(target: Record<string, unknown>, patch: Record<string, unknown>, deep: boolean): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value instanceof FieldValueSentinel) {
      if (value.kind === "delete") delete target[key];
      else target[key] = resolveSentinel(value, target[key]);
    } else if (deep && isPlainObject(value) && isPlainObject(target[key])) {
      mergeInto(target[key] as Record<string, unknown>, value, true);
    } else if (isPlainObject(value)) {
      const fresh: Record<string, unknown> = {};
      mergeInto(fresh, value, true);
      target[key] = fresh;
    } else {
      target[key] = clone(value);
    }
  }
}

/** Apply an update() patch: keys may be dotted field paths. */
function applyUpdate(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [path, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const parts = path.split(".");
    let cur = target;
    for (const part of parts.slice(0, -1)) {
      if (!isPlainObject(cur[part])) cur[part] = {};
      cur = cur[part] as Record<string, unknown>;
    }
    const leaf = parts[parts.length - 1];
    if (value instanceof FieldValueSentinel) {
      if (value.kind === "delete") delete cur[leaf];
      else cur[leaf] = resolveSentinel(value, cur[leaf]);
    } else if (isPlainObject(value)) {
      const fresh: Record<string, unknown> = {};
      mergeInto(fresh, value, true);
      cur[leaf] = fresh;
    } else {
      cur[leaf] = clone(value);
    }
  }
}

// ---------- Queries ----------

export type WhereOp = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not-in" | "array-contains" | "array-contains-any";

export interface QuerySpec {
  /** Collection path, or the collection id for a collection-group query. */
  collection: string;
  group?: boolean;
  filters: { field: string; op: WhereOp; value: unknown }[];
  orders: { field: string; dir: "asc" | "desc" }[];
  limit?: number;
}

function matchesFilter(data: DocData, f: QuerySpec["filters"][number]): boolean {
  const v = getField(data, f.field);
  switch (f.op) {
    case "==":
      return v !== undefined && valuesEqual(v, f.value);
    case "!=":
      return v !== undefined && !valuesEqual(v, f.value);
    case "<":
      return v !== undefined && typeRank(v) === typeRank(f.value) && compareValues(v, f.value) < 0;
    case "<=":
      return v !== undefined && typeRank(v) === typeRank(f.value) && compareValues(v, f.value) <= 0;
    case ">":
      return v !== undefined && typeRank(v) === typeRank(f.value) && compareValues(v, f.value) > 0;
    case ">=":
      return v !== undefined && typeRank(v) === typeRank(f.value) && compareValues(v, f.value) >= 0;
    case "in":
      return v !== undefined && (f.value as unknown[]).some((x) => valuesEqual(v, x));
    case "not-in":
      return v !== undefined && !(f.value as unknown[]).some((x) => valuesEqual(v, x));
    case "array-contains":
      return Array.isArray(v) && v.some((x) => valuesEqual(x, f.value));
    case "array-contains-any":
      return Array.isArray(v) && v.some((x) => (f.value as unknown[]).some((y) => valuesEqual(x, y)));
    default:
      throw new Error(`demo store doesn't support where op "${String(f.op)}"`);
  }
}

// ---------- Writes ----------

export type Write =
  | { type: "set"; path: string; data: DocData; merge?: boolean }
  | { type: "create"; path: string; data: DocData }
  | { type: "update"; path: string; data: DocData }
  | { type: "delete"; path: string };

export interface Change {
  path: string;
  before: DocData | undefined;
  after: DocData | undefined;
}

export class DemoStoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// ---------- Triggers ----------

export type TriggerKind = "created" | "updated" | "deleted" | "written";

interface Trigger {
  kind: TriggerKind;
  pattern: string[];
  handler: (change: Change, params: Record<string, string>) => unknown;
}

function matchPattern(pattern: string[], path: string): Record<string, string> | null {
  const segs = segmentsOf(path);
  if (segs.length !== pattern.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < segs.length; i++) {
    const p = pattern[i];
    if (p.startsWith("{") && p.endsWith("}")) params[p.slice(1, -1)] = segs[i];
    else if (p !== segs[i]) return null;
  }
  return params;
}

// ---------- The store ----------

const STORAGE_KEY = "demo:store:v1";

export class Store {
  private docs = new Map<string, DocData>();
  private versions = new Map<string, number>();
  private listeners = new Set<() => void>();
  private triggers: Trigger[] = [];
  private triggerQueue: { trigger: Trigger; change: Change; params: Record<string, string> }[] = [];
  private draining: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Documents written here since the last save, which another tab can't know about yet. */
  private unsaved = new Set<string>();
  /** While true (seeding), triggers wait for an explicit settle() instead of a timer. */
  manualTriggers = false;
  /** Persist to localStorage after writes. */
  persist = true;

  get(path: string): DocData | undefined {
    const d = this.docs.get(path);
    return d === undefined ? undefined : clone(d);
  }

  version(path: string): number {
    return this.versions.get(path) ?? 0;
  }

  query(spec: QuerySpec): { path: string; data: DocData }[] {
    const out: { path: string; data: DocData }[] = [];
    for (const [path, data] of this.docs) {
      const parent = parentCollectionPath(path);
      if (spec.group ? lastSegment(parent) !== spec.collection : parent !== spec.collection) continue;
      if (!spec.filters.every((f) => matchesFilter(data, f))) continue;
      if (!spec.orders.every((o) => getField(data, o.field) !== undefined)) continue;
      out.push({ path, data });
    }
    out.sort((a, b) => {
      for (const o of spec.orders) {
        const c = compareValues(getField(a.data, o.field), getField(b.data, o.field));
        if (c !== 0) return o.dir === "desc" ? -c : c;
      }
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    const limited = spec.limit !== undefined ? out.slice(0, spec.limit) : out;
    return limited.map((r) => ({ path: r.path, data: clone(r.data) }));
  }

  /** Every document path under a prefix (for recursiveDelete). */
  pathsUnder(prefix: string): string[] {
    const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
    return [...this.docs.keys()].filter((k) => k === prefix || k.startsWith(p));
  }

  /** Apply writes atomically. Throws (and applies nothing) if any write is invalid. */
  commit(writes: Write[]): Change[] {
    if (writes.length === 0) return [];
    const staged = new Map<string, DocData | undefined>();
    const current = (path: string) => (staged.has(path) ? staged.get(path) : this.docs.get(path));
    for (const w of writes) {
      if (!isDocPath(w.path)) throw new DemoStoreError("invalid-argument", `demo store: "${w.path}" is not a document path`);
      const existing = current(w.path);
      if (w.type === "delete") {
        staged.set(w.path, undefined);
      } else if (w.type === "create") {
        if (existing) throw new DemoStoreError("already-exists", `Document already exists: ${w.path}`);
        const next: DocData = {};
        mergeInto(next, w.data, true);
        staged.set(w.path, next);
      } else if (w.type === "set") {
        const next: DocData = w.merge && existing ? clone(existing) : {};
        mergeInto(next, w.data, Boolean(w.merge));
        staged.set(w.path, next);
      } else {
        if (!existing) throw new DemoStoreError("not-found", `No document to update: ${w.path}`);
        const next = clone(existing);
        applyUpdate(next, w.data);
        staged.set(w.path, next);
      }
    }
    const changes: Change[] = [];
    for (const [path, after] of staged) {
      const before = this.docs.get(path);
      if (after === undefined) this.docs.delete(path);
      else this.docs.set(path, after);
      this.versions.set(path, this.version(path) + 1);
      if (this.persist) this.unsaved.add(path);
      changes.push({ path, before: before && clone(before), after: after && clone(after) });
    }
    this.afterCommit(changes);
    return changes;
  }

  private afterCommit(changes: Change[]): void {
    for (const change of changes) {
      for (const trigger of this.triggers) {
        const params = matchPattern(trigger.pattern, change.path);
        if (!params) continue;
        const fires =
          trigger.kind === "written" ||
          (trigger.kind === "created" && !change.before && change.after) ||
          (trigger.kind === "updated" && change.before && change.after) ||
          (trigger.kind === "deleted" && change.before && !change.after);
        if (fires) this.triggerQueue.push({ trigger, change, params });
      }
    }
    if (this.triggerQueue.length && !this.manualTriggers) setTimeout(() => void this.settle(), 0);
    this.scheduleSave();
    // Listeners fire on a microtask so several commits in one tick render once.
    queueMicrotask(() => this.listeners.forEach((l) => l()));
  }

  onTrigger(kind: TriggerKind, document: string, handler: Trigger["handler"]): void {
    this.triggers.push({ kind, pattern: segmentsOf(document), handler });
  }

  /** Run queued triggers (and any they cause) until none are left. */
  settle(): Promise<void> {
    if (this.draining) return this.draining;
    // With nothing queued the drain below would finish before `draining` is assigned, leaving it
    // set for good, and no trigger would ever run again.
    if (!this.triggerQueue.length) return Promise.resolve();
    this.draining = (async () => {
      try {
        while (this.triggerQueue.length) {
          const { trigger, change, params } = this.triggerQueue.shift()!;
          try {
            await trigger.handler(change, params);
          } catch (err) {
            console.warn("[demo] trigger failed", change.path, err);
          }
        }
      } finally {
        this.draining = null;
      }
    })();
    return this.draining;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---------- Persistence ----------

  private scheduleSave(): void {
    if (!this.persist || typeof window === "undefined") return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 300);
  }

  save(): void {
    this.unsaved.clear();
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...this.docs]));
    } catch (err) {
      console.warn("[demo] couldn't save the demo world", err);
    }
  }

  /** Load a saved world. Returns false if there is none. */
  load(): boolean {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const entries = JSON.parse(raw) as [string, DocData][];
      this.docs = new Map(entries);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Follow other tabs of the same demo, so a second tab (the TV, another
   * player) updates live and never saves an old world over a newer one.
   */
  followOtherTabs(): void {
    window.addEventListener("storage", (e) => {
      if (e.key !== STORAGE_KEY || !e.newValue || !this.persist) return;
      try {
        this.receive(JSON.parse(e.newValue) as [string, DocData][]);
      } catch {
        /* ignore: the next save will bring a whole world again */
      }
    });
  }

  /** Take over another tab's saved world, keeping whatever this tab hasn't saved yet. Runs no triggers: the other tab did. */
  receive(entries: [string, DocData][]): void {
    const next = new Map(entries);
    for (const path of this.unsaved) {
      const mine = this.docs.get(path);
      if (mine) next.set(path, mine);
      else next.delete(path);
    }
    for (const path of new Set([...this.docs.keys(), ...next.keys()])) this.versions.set(path, this.version(path) + 1);
    this.docs = next;
    queueMicrotask(() => this.listeners.forEach((l) => l()));
  }

  clearSaved(): void {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }

  size(): number {
    return this.docs.size;
  }
}

export const store = new Store();
