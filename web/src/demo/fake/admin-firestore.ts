/**
 * Demo stand-in for `firebase-admin/firestore`, so the real Cloud Functions
 * code can run in the browser against the in-memory store.
 */
import {
  DemoStoreError,
  FieldValueSentinel,
  autoId,
  clone,
  getField,
  isDocPath,
  joinPath,
  lastSegment,
  parentCollectionPath,
  segmentsOf,
  store,
  type DocData,
  type QuerySpec,
  type WhereOp,
  type Write,
} from "../store";

export const FieldValue = {
  delete: () => new FieldValueSentinel("delete"),
  increment: (n: number) => new FieldValueSentinel("increment", n),
  arrayUnion: (...items: unknown[]) => new FieldValueSentinel("arrayUnion", items),
  arrayRemove: (...items: unknown[]) => new FieldValueSentinel("arrayRemove", items),
  serverTimestamp: () => new FieldValueSentinel("serverTimestamp"),
};

export class DocumentSnapshot {
  constructor(
    readonly ref: DocumentReference,
    private readonly value: DocData | undefined,
  ) {}
  get id() {
    return this.ref.id;
  }
  get exists() {
    return this.value !== undefined;
  }
  data(): DocData | undefined {
    return this.value === undefined ? undefined : clone(this.value);
  }
  get(field: string): unknown {
    return clone(getField(this.value, field));
  }
}

export class QuerySnapshot {
  constructor(readonly docs: DocumentSnapshot[]) {}
  get empty() {
    return this.docs.length === 0;
  }
  get size() {
    return this.docs.length;
  }
  forEach(fn: (d: DocumentSnapshot) => void) {
    this.docs.forEach(fn);
  }
}

export class DocumentReference {
  constructor(readonly path: string) {
    if (!isDocPath(path)) throw new DemoStoreError("invalid-argument", `demo store: "${path}" is not a document path`);
  }
  get id() {
    return lastSegment(this.path);
  }
  get parent(): CollectionReference {
    return new CollectionReference(parentCollectionPath(this.path));
  }
  collection(name: string) {
    return new CollectionReference(joinPath(this.path, name));
  }
  withConverter() {
    return this;
  }
  async get() {
    return new DocumentSnapshot(this, store.get(this.path));
  }
  async set(data: DocData, opts?: { merge?: boolean }) {
    store.commit([{ type: "set", path: this.path, data, merge: opts?.merge }]);
    return { writeTime: Date.now() };
  }
  async create(data: DocData) {
    store.commit([{ type: "create", path: this.path, data }]);
    return { writeTime: Date.now() };
  }
  async update(data: DocData) {
    store.commit([{ type: "update", path: this.path, data }]);
    return { writeTime: Date.now() };
  }
  async delete() {
    store.commit([{ type: "delete", path: this.path }]);
    return { writeTime: Date.now() };
  }
  isEqual(other: DocumentReference) {
    return other.path === this.path;
  }
}

export class Query {
  constructor(readonly spec: QuerySpec) {}
  where(field: string, op: WhereOp, value: unknown): Query {
    return new Query({ ...this.spec, filters: [...this.spec.filters, { field, op, value }] });
  }
  orderBy(field: string, dir: "asc" | "desc" = "asc"): Query {
    return new Query({ ...this.spec, orders: [...this.spec.orders, { field, dir }] });
  }
  limit(n: number): Query {
    return new Query({ ...this.spec, limit: n });
  }
  withConverter() {
    return this;
  }
  async get() {
    return runQuery(this);
  }
  count() {
    return { get: async () => ({ data: () => ({ count: store.query({ ...this.spec, limit: undefined }).length }) }) };
  }
}

function runQuery(q: Query): QuerySnapshot {
  return new QuerySnapshot(store.query(q.spec).map((r) => new DocumentSnapshot(new DocumentReference(r.path), r.data)));
}

export class CollectionReference extends Query {
  constructor(readonly path: string) {
    super({ collection: path, filters: [], orders: [] });
  }
  get id() {
    return lastSegment(this.path);
  }
  get parent(): DocumentReference | null {
    const segs = segmentsOf(this.path);
    return segs.length > 1 ? new DocumentReference(segs.slice(0, -1).join("/")) : null;
  }
  doc(id?: string) {
    return new DocumentReference(joinPath(this.path, id ?? autoId()));
  }
  async add(data: DocData) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

type Target = DocumentReference | Query;

class WriteBuffer {
  protected writes: Write[] = [];
  set(ref: DocumentReference, data: DocData, opts?: { merge?: boolean }) {
    this.writes.push({ type: "set", path: ref.path, data, merge: opts?.merge });
    return this;
  }
  create(ref: DocumentReference, data: DocData) {
    this.writes.push({ type: "create", path: ref.path, data });
    return this;
  }
  update(ref: DocumentReference, data: DocData) {
    this.writes.push({ type: "update", path: ref.path, data });
    return this;
  }
  delete(ref: DocumentReference) {
    this.writes.push({ type: "delete", path: ref.path });
    return this;
  }
}

export class WriteBatch extends WriteBuffer {
  async commit() {
    store.commit(this.writes);
    this.writes = [];
    return [];
  }
}

export class BulkWriter extends WriteBuffer {
  async flush() {
    // Bulk writes aren't atomic: apply one by one, like the real thing.
    for (const w of this.writes) store.commit([w]);
    this.writes = [];
  }
  async close() {
    await this.flush();
  }
  onWriteError() {
    return this;
  }
}

export class Transaction extends WriteBuffer {
  readonly reads = new Map<string, number>();
  private wrote = false;
  async get(target: Target): Promise<any> {
    if (this.wrote) throw new DemoStoreError("invalid-argument", "Firestore transactions require all reads to be executed before all writes.");
    if (target instanceof DocumentReference) {
      this.reads.set(target.path, store.version(target.path));
      return new DocumentSnapshot(target, store.get(target.path));
    }
    const snap = runQuery(target);
    for (const d of snap.docs) this.reads.set(d.ref.path, store.version(d.ref.path));
    return snap;
  }
  async getAll(...refs: DocumentReference[]) {
    return Promise.all(refs.map((r) => this.get(r)));
  }
  override set(ref: DocumentReference, data: DocData, opts?: { merge?: boolean }) {
    this.wrote = true;
    return super.set(ref, data, opts);
  }
  override create(ref: DocumentReference, data: DocData) {
    this.wrote = true;
    return super.create(ref, data);
  }
  override update(ref: DocumentReference, data: DocData) {
    this.wrote = true;
    return super.update(ref, data);
  }
  override delete(ref: DocumentReference) {
    this.wrote = true;
    return super.delete(ref);
  }
  /** Commit if nothing read has changed meanwhile; false means retry. */
  tryCommit(): boolean {
    for (const [path, v] of this.reads) if (store.version(path) !== v) return false;
    store.commit(this.writes);
    return true;
  }
}

export class Firestore {
  collection(path: string) {
    return new CollectionReference(path);
  }
  doc(path: string) {
    return new DocumentReference(path);
  }
  collectionGroup(id: string) {
    return new Query({ collection: id, group: true, filters: [], orders: [] });
  }
  batch() {
    return new WriteBatch();
  }
  bulkWriter() {
    return new BulkWriter();
  }
  async getAll(...refs: DocumentReference[]) {
    return refs.map((r) => new DocumentSnapshot(r, store.get(r.path)));
  }
  async recursiveDelete(ref: DocumentReference | CollectionReference) {
    for (const path of store.pathsUnder(ref.path)) store.commit([{ type: "delete", path }]);
  }
  async runTransaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const tx = new Transaction();
      const result = await fn(tx);
      if (tx.tryCommit()) return result;
    }
    throw new DemoStoreError("aborted", "Transaction kept conflicting; try again.");
  }
  settings() {
    /* no-op */
  }
}

const db = new Firestore();
export function getFirestore() {
  return db;
}

export const Timestamp = {
  now: () => ({ toMillis: () => Date.now() }),
  fromMillis: (ms: number) => ({ toMillis: () => ms }),
};
