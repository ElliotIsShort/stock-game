/** Demo stand-in for `firebase/firestore` (the subset the web app uses). */
import { clone, joinPath, lastSegment, isDocPath, store, type DocData, type QuerySpec, type WhereOp } from "../store";
import { ready } from "../backend";

export interface Firestore {
  type: "firestore";
}
const db: Firestore = { type: "firestore" };
export function getFirestore() {
  return db;
}
export function connectFirestoreEmulator() {
  /* no-op */
}

export class DocumentReference {
  readonly type = "document";
  constructor(readonly path: string) {}
  get id() {
    return lastSegment(this.path);
  }
}

export class Query {
  readonly type: string = "query";
  constructor(readonly spec: QuerySpec) {}
}

export class CollectionReference extends Query {
  override readonly type = "collection";
  constructor(readonly path: string) {
    super({ collection: path, filters: [], orders: [] });
  }
  get id() {
    return lastSegment(this.path);
  }
}

type Base = Firestore | DocumentReference | CollectionReference;
function basePath(base: Base): string {
  return base instanceof DocumentReference || base instanceof CollectionReference ? base.path : "";
}

export function doc(base: Base, ...segments: string[]) {
  const path = joinPath(basePath(base), ...segments);
  if (!isDocPath(path)) throw new Error(`demo firestore: "${path}" is not a document path`);
  return new DocumentReference(path);
}

export function collection(base: Base, ...segments: string[]) {
  return new CollectionReference(joinPath(basePath(base), ...segments));
}

type Constraint = (spec: QuerySpec) => QuerySpec;
export const where =
  (field: string, op: WhereOp, value: unknown): Constraint =>
  (spec) => ({ ...spec, filters: [...spec.filters, { field, op, value }] });
export const orderBy =
  (field: string, dir: "asc" | "desc" = "asc"): Constraint =>
  (spec) => ({ ...spec, orders: [...spec.orders, { field, dir }] });
export const limit =
  (n: number): Constraint =>
  (spec) => ({ ...spec, limit: n });

export function query(base: Query, ...constraints: Constraint[]) {
  return new Query(constraints.reduce((spec, c) => c(spec), base.spec));
}

function docSnapshot(ref: DocumentReference, value: DocData | undefined) {
  return {
    id: ref.id,
    ref,
    exists: () => value !== undefined,
    data: () => (value === undefined ? undefined : clone(value)),
  };
}

function querySnapshot(q: Query) {
  const docs = store.query(q.spec).map((r) => docSnapshot(new DocumentReference(r.path), r.data));
  return { docs, empty: docs.length === 0, size: docs.length, forEach: (fn: (d: (typeof docs)[number]) => void) => docs.forEach(fn) };
}

export async function getDoc(ref: DocumentReference) {
  await ready;
  return docSnapshot(ref, store.get(ref.path));
}

export async function getDocs(q: Query) {
  await ready;
  return querySnapshot(q);
}

/** Live listener: re-reads after every store change, emits only when the result changed. */
export function onSnapshot(target: DocumentReference | Query, next: (snap: any) => void, error?: (err: Error) => void) {
  let active = true;
  let last: string | null = null;
  const emit = () => {
    if (!active) return;
    try {
      const snap = target instanceof DocumentReference ? docSnapshot(target, store.get(target.path)) : querySnapshot(target);
      const key = JSON.stringify(target instanceof DocumentReference ? (snap as ReturnType<typeof docSnapshot>).data() ?? null : (snap as ReturnType<typeof querySnapshot>).docs.map((d) => [d.id, d.data()]));
      if (key === last) return;
      last = key;
      next(snap);
    } catch (err) {
      error?.(err as Error);
    }
  };
  let unsubscribe = () => {};
  ready.then(() => {
    if (!active) return;
    unsubscribe = store.subscribe(emit);
    emit();
  }, (err) => error?.(err as Error));
  return () => {
    active = false;
    unsubscribe();
  };
}
