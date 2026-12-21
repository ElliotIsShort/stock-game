/** Demo stand-in for `firebase-functions/v2/firestore`: triggers run off the in-memory store. */
import { store, type Change, type TriggerKind } from "../store";
import { DocumentReference, DocumentSnapshot } from "./admin-firestore";

type Opts = string | { document: string };
type Handler = (event: any) => unknown;

function register(kind: TriggerKind, opts: Opts, handler: Handler) {
  const document = typeof opts === "string" ? opts : opts.document;
  store.onTrigger(kind, document, (change: Change, params) => {
    const ref = new DocumentReference(change.path);
    const before = new DocumentSnapshot(ref, change.before);
    const after = new DocumentSnapshot(ref, change.after);
    const data = kind === "created" ? after : kind === "deleted" ? before : { before, after };
    return handler({ params, data });
  });
  return { __demoTrigger: true };
}

export const onDocumentCreated = (opts: Opts, handler: Handler) => register("created", opts, handler);
export const onDocumentUpdated = (opts: Opts, handler: Handler) => register("updated", opts, handler);
export const onDocumentDeleted = (opts: Opts, handler: Handler) => register("deleted", opts, handler);
export const onDocumentWritten = (opts: Opts, handler: Handler) => register("written", opts, handler);
