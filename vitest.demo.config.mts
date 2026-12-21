import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Demo mode (PR previews): runs the real Cloud Functions code against the
// in-memory fakes, so a backend change that breaks the demo fails CI.
const web = fileURLToPath(new URL("./web/", import.meta.url));
const aliases = JSON.parse(readFileSync(new URL("./web/src/demo/aliases.json", import.meta.url), "utf8")) as Record<string, string>;
const alias = [
  // Exact-match only, so "firebase-functions" doesn't also capture "firebase-functions/v2/https".
  ...Object.entries(aliases)
    .filter(([k]) => !k.startsWith("//"))
    .map(([find, rel]) => ({ find: new RegExp(`^${find.replace(/[/-]/g, "\\$&")}$`), replacement: fileURLToPath(new URL(rel, `file://${web}`)) })),
  { find: /^@\//, replacement: `${web}src/` },
];

export default defineConfig({
  resolve: { alias },
  test: { include: ["web/src/demo/**/*.test.ts"], testTimeout: 60_000 },
});
