import type { ReactNode } from "react";

/** Stands in for the preview gate in normal builds (see "@preview-gate" in next.config.ts). */
export default function NoPreviewGate({ children }: { children: ReactNode }) {
  return children;
}
