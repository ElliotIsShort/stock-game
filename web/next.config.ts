import path from "node:path";
import type { NextConfig } from "next";
import demoAliases from "./src/demo/aliases.json";

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";

// Demo builds (PR previews): Firebase is swapped for in-memory fakes and the
// real Cloud Functions code runs in the page. See docs/PR_PREVIEWS.md.
const demo = process.env.NEXT_PUBLIC_DEMO === "true";
const aliases = Object.fromEntries(Object.entries(demoAliases).filter(([k]) => !k.startsWith("//")));
// "@demo-bar" is the orange demo bar in demo builds and an empty component
// otherwise, so a normal build never even resolves the demo code (it pulls in
// the Cloud Functions code, which needs Node-only modules).
// "@preview-gate" (admins only) works the same way.
const slots: Record<string, string> = {
  "@demo-bar": demo ? "./src/demo/DemoBar.tsx" : "./src/components/NoDemoBar.tsx",
  "@preview-gate": demo ? "./src/demo/PreviewGate.tsx" : "./src/components/NoPreviewGate.tsx",
};

const nextConfig: NextConfig = {
  // GitHub Pages serves static files only: all server logic lives in Cloud Functions.
  output: "export",
  basePath: basePath || undefined,
  trailingSlash: true,
  images: { unoptimized: true },
  transpilePackages: ["@fsm/shared"],
  turbopack: {
    ...(demo ? { root: path.resolve(__dirname, "..") } : {}),
    resolveAlias: { ...slots, ...(demo ? aliases : {}) },
  },
  webpack: (config: { resolve: { alias: Record<string, string> } }) => {
    // "$" = exact match, so "firebase-functions" doesn't swallow "firebase-functions/v2/https".
    const all: Record<string, string> = { ...slots, ...(demo ? aliases : {}) };
    for (const [k, v] of Object.entries(all)) config.resolve.alias[`${k}$`] = new URL(v, `file://${__dirname}/`).pathname;
    return config;
  },
};

export default nextConfig;
