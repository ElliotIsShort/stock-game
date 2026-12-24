"use client";

import { Feed } from "@/components/Feed";
import { CloseTimer } from "@/components/MarketStrip";
import { PostComposer } from "@/components/PostComposer";
import { useGame } from "@/components/GameProvider";
import { gbp } from "@/lib/format";

export default function FeedPage() {
  const { state } = useGame();
  return (
    <div className="stack">
      <div className="row between">
        <h1>Feed</h1>
        {state && (
          <div className="feed-pills">
            <span className="pill">Prize pool {gbp(state.prizePool)}</span>
            {/* Phones only: on wider screens the countdown is in the strip at the top. */}
            <span className="muted small phone-only"><CloseTimer prefix="Week closes in " /></span>
          </div>
        )}
      </div>
      <PostComposer />
      <Feed />
    </div>
  );
}
