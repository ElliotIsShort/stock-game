import { describe, expect, it, vi } from "vitest";
import { isRealAdmin } from "./previewAccess";

const user = { uid: "abc", getIdToken: async () => "token-1" };
const replies = (status: number) => vi.fn(async () => new Response("{}", { status })) as unknown as typeof fetch;

describe("admin-only previews", () => {
  it("lets in someone with an admin doc, asking as themselves", async () => {
    const fetcher = replies(200);
    expect(await isRealAdmin(user, "proj", fetcher)).toBe(true);
    const [url, init] = vi.mocked(fetcher).mock.calls[0];
    expect(url).toBe("https://firestore.googleapis.com/v1/projects/proj/databases/(default)/documents/admins/abc");
    expect(init?.headers).toEqual({ Authorization: "Bearer token-1" });
  });

  it("keeps out players with no admin doc, and anyone the rules refuse", async () => {
    expect(await isRealAdmin(user, "proj", replies(404))).toBe(false);
    expect(await isRealAdmin(user, "proj", replies(403))).toBe(false);
  });

  it("never treats a failed check as a yes", async () => {
    await expect(isRealAdmin(user, "proj", replies(500))).rejects.toThrow();
    await expect(isRealAdmin(user, "proj", replies(401))).rejects.toThrow();
  });
});
