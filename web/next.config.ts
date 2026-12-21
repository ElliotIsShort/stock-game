import path from "node:path";
import type { NextConfig } from "next";
import demoAliases from "./src/demo/aliases.json";

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";

// Demo builds (PR previews): Firebase is swapped for in-memory fakes and the
// real Cloud Functions code runs in the page. See docs/PR_PREVIEWS.md.
const demo = process.env.NEXT_PUBLIC_DEMO === "true";
const aliases = Object.fromEntries(Object.entries(demoAliases).filter(([k]) => !k.startsWith("//")));

const nextConfig: NextConfig = {
  // GitHub Pages serves static files only: all server logic lives in Cloud Functions.
  output: "export",
  basePath: basePath || undefined,
  trailingSlash: true,
  images: { unoptimized: true },
  transpilePackages: ["@fsm/shared"],
  ...(demo
    ? {
        turbopack: { root: path.resolve(__dirname, ".."), resolveAlias: aliases },
        webpack: (config: { resolve: { alias: Record<string, string> } }) => {
          // "$" = exact match, so "firebase-functions" doesn't swallow "firebase-functions/v2/https".
          for (const [k, v] of Object.entries(aliases)) config.resolve.alias[`${k}$`] = new URL(v, `file://${__dirname}/`).pathname;
          return config;
        },
      }
    : {}),
};

export default nextConfig;
