"use client";

import dynamic from "next/dynamic";

// Only demo builds (PR previews) include the bar: in a normal build the
// condition is `"false" === "true"` at compile time and the import is dropped.
const DemoBar = process.env.NEXT_PUBLIC_DEMO === "true" ? dynamic(() => import("@/demo/DemoBar"), { ssr: false }) : null;

export function DemoBarSlot() {
  return DemoBar ? <DemoBar /> : null;
}
