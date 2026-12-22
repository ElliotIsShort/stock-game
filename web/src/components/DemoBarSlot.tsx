"use client";

import dynamic from "next/dynamic";

// "@demo-bar" resolves to the orange demo bar in demo builds (PR previews) and
// to an empty component otherwise (next.config.ts), so a normal build contains
// no demo code at all.
const DemoBar = dynamic(() => import("@demo-bar"), { ssr: false });

export function DemoBarSlot() {
  return <DemoBar />;
}
