/** The fake people you can sign in as in the demo. */
export interface Persona {
  uid: string;
  name: string;
  email: string;
  admin?: boolean;
}

export const PERSONAS: Persona[] = [
  { uid: "demo-admin", name: "Elliot", email: "admin@example.com", admin: true },
  { uid: "demo-alice", name: "Alice", email: "alice@example.com" },
  { uid: "demo-bob", name: "Bob", email: "bob@example.com" },
  { uid: "demo-cara", name: "Cara", email: "cara@example.com" },
  { uid: "demo-dan", name: "Dan", email: "dan@example.com" },
  { uid: "demo-erin", name: "Erin", email: "erin@example.com" },
  { uid: "demo-finn", name: "Finn", email: "finn@example.com" },
  { uid: "demo-gus", name: "Gus", email: "gus@example.com" },
];

/** A user account in the demo (personas, plus anyone who signs up in the demo). */
export interface DemoUser {
  uid: string;
  email: string;
  displayName: string | null;
}

export const USERS_COLLECTION = "_demoUsers";
