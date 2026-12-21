/**
 * Builds the demo world by PLAYING it: personas register, get approved, trade,
 * post, react and short through the real Cloud Functions code, and the admin
 * runs three weekly closes. A simulated clock spreads it over ~3½ weeks, so
 * reports, awards, history charts and the leaderboard all have content.
 * Deterministic (seeded RNG) apart from ids, so every preview looks alike.
 */
import { store } from "./store";
import { invoke } from "./backend";
import { PERSONAS, USERS_COLLECTION } from "./personas";

const DAY = 24 * 60 * 60 * 1000;
const ADMIN = PERSONAS.find((p) => p.admin)!;

const POSTS = [
  "Heard they're getting a dog. Bullish.",
  "Turned up 40 minutes late again. Selling.",
  "Got a promotion apparently?? 📈",
  "Still hasn't paid me back for pizza",
  "Absolute legend at karaoke last night",
  "Said pineapple on pizza is fine. Dumping everything.",
  "New haircut. Not sure yet.",
  "Organised the whole trip, respect",
  "Fell asleep at the cinema 😴",
  "Buying the dip, trust me",
  "Ran a half marathon this weekend!",
  "Lost the pub quiz for us single-handedly",
  "They're moving closer to town, more nights out incoming",
  "Cooked for everyone, 10/10",
  "Left the group chat on read for 3 days",
];

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function seedDemo(): Promise<void> {
  const realNow = Date.now.bind(Date);
  const end = realNow();
  let clock = end - 3 * 7 * DAY - 2 * DAY;
  Date.now = () => clock;
  store.manualTriggers = true;
  store.persist = false;
  const rand = rng(20261219);
  const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)];
  const tick = (minMinutes: number, maxMinutes: number) => {
    clock += (minMinutes + rand() * (maxMinutes - minMinutes)) * 60 * 1000;
  };

  const call = async <T = any>(name: string, data: unknown, uid: string): Promise<T | null> => {
    try {
      const res = await invoke<T>(name, data, uid);
      await store.settle();
      return res;
    } catch (err) {
      await store.settle();
      console.debug(`[demo seed] ${name} skipped:`, err instanceof Error ? err.message : err);
      return null;
    }
  };

  try {
    // Accounts.
    store.commit([
      ...PERSONAS.map((p) => ({ type: "set" as const, path: `${USERS_COLLECTION}/${p.uid}`, data: { uid: p.uid, email: p.email, displayName: p.name } })),
      { type: "set", path: `admins/${ADMIN.uid}`, data: { addedBy: "demo" } },
    ]);

    // Two servers, so the admin sees the multi-server UI.
    const firstClose = clock + 7 * DAY;
    const { serverId: mainId } = await invoke<{ serverId: string }>("createServer", { name: "DYF", closesAt: firstClose }, ADMIN.uid);
    const { serverId: sideId } = await invoke<{ serverId: string }>("createServer", { name: "Work lot", closesAt: firstClose }, ADMIN.uid);

    // Everyone registers; the admin approves them into the main game.
    for (const p of PERSONAS) {
      tick(10, 120);
      await call("register", { displayName: p.name }, p.uid);
      await call("approvePlayer", { uid: p.uid, serverId: mainId }, ADMIN.uid);
    }
    for (const p of PERSONAS.filter((x) => ["demo-admin", "demo-bob", "demo-cara"].includes(x.uid))) {
      await call("addPlayerToServer", { uid: p.uid, serverId: sideId }, ADMIN.uid);
    }

    const players = PERSONAS.map((p) => p.uid);
    const stockOf = (serverId: string, uid: string) =>
      store.query({ collection: `servers/${serverId}/stocks`, filters: [{ field: "ownerId", op: "==", value: uid }], orders: [] })[0]?.path.split("/").pop();
    const cashOf = (serverId: string, uid: string) => Number(store.get(`servers/${serverId}/players/${uid}`)?.cash ?? 0);
    const priceOf = (serverId: string, stockId: string) => Number(store.get(`servers/${serverId}/stocks/${stockId}`)?.price ?? 0);
    const holdingsOf = (serverId: string, uid: string) =>
      store
        .query({ collection: `servers/${serverId}/holdings`, filters: [{ field: "uid", op: "==", value: uid }], orders: [] })
        .map((h) => h.data as { stockId: string; shares: number })
        .filter((h) => h.shares > 0.0001);
    const openShortsOf = (serverId: string, uid: string) =>
      store
        .query({ collection: `servers/${serverId}/shorts`, filters: [{ field: "ownerId", op: "==", value: uid }, { field: "status", op: "==", value: "open" }], orders: [] })
        .map((s) => s.path.split("/").pop()!);
    const recentPosts = (serverId: string) =>
      store.query({ collection: `servers/${serverId}/posts`, filters: [], orders: [{ field: "createdAt", dir: "desc" }], limit: 8 }).map((p) => p.path.split("/").pop()!);

    /** One random thing a random player does. */
    const act = async (serverId: string, members: string[]) => {
      const uid = pick(members);
      const own = stockOf(serverId, uid);
      const others = members.map((m) => stockOf(serverId, m)).filter((s): s is string => Boolean(s) && s !== own);
      const roll = rand();
      const postText = rand() < 0.3 ? pick(POSTS) : undefined;
      if (roll < 0.55) {
        const cash = cashOf(serverId, uid);
        if (cash < 5) return;
        const amount = Math.round(cash * (0.05 + rand() * 0.2) * 100) / 100;
        await call("trade", { serverId, stockId: pick(others), side: "buy", amount, postText }, uid);
      } else if (roll < 0.8) {
        const held = holdingsOf(serverId, uid);
        if (!held.length) return;
        const h = pick(held);
        const shares = rand() < 0.3 ? h.shares : Math.round(h.shares * (0.2 + rand() * 0.5) * 10000) / 10000;
        await call("trade", { serverId, stockId: h.stockId, side: "sell", amount: shares, postText }, uid);
      } else if (roll < 0.86) {
        const stockId = pick(others);
        const price = priceOf(serverId, stockId);
        if (!(price > 0)) return;
        const shares = Math.round(((cashOf(serverId, uid) * 0.05) / price) * 10000) / 10000;
        if (shares > 0) await call("openShort", { serverId, stockId, shares, postText }, uid);
      } else if (roll < 0.9) {
        const open = openShortsOf(serverId, uid);
        if (open.length) await call("closeShort", { serverId, shortId: open[0] }, uid);
      } else if (roll < 0.95) {
        const target = rand() < 0.6 ? pick(others) : own;
        await call("createPost", { serverId, text: pick(POSTS), taggedStockId: target }, uid);
      } else {
        const posts = recentPosts(serverId);
        if (posts.length) await call("toggleReaction", { serverId, postId: pick(posts), reaction: pick(["like", "laugh", "wow", "down"]) }, uid);
      }
      // A couple of reactions on fresh posts keep the feed lively.
      if (postText && rand() < 0.6) {
        const [latest] = recentPosts(serverId);
        if (latest) await call("toggleReaction", { serverId, postId: latest, reaction: pick(["like", "laugh", "wow", "down"]) }, pick(members));
      }
    };

    const sideMembers = ["demo-admin", "demo-bob", "demo-cara"];
    for (let week = 1; week <= 3; week++) {
      const closesAt = Number(store.get(`servers/${mainId}/meta/state`)?.closesAt ?? clock + 7 * DAY);
      const steps = 34 + Math.floor(rand() * 10);
      const span = closesAt - clock - 60 * 60 * 1000;
      for (let i = 0; i < steps; i++) {
        clock += span / steps;
        await act(mainId, players);
        if (rand() < 0.15) await act(sideId, sideMembers);
      }
      clock = closesAt + 2 * 60 * 1000;
      await call("runWeeklyClose", { serverId: mainId, expectedWeek: week }, ADMIN.uid);
      const sideState = store.get(`servers/${sideId}/meta/state`) as { closesAt?: number; currentWeek?: number } | undefined;
      if (sideState?.closesAt && sideState.closesAt <= clock + 30 * 60 * 1000) {
        clock = Math.max(clock, sideState.closesAt + 2 * 60 * 1000);
        await call("runWeeklyClose", { serverId: sideId, expectedWeek: sideState.currentWeek ?? week }, ADMIN.uid);
      }
      tick(10, 30);
    }

    // The current week: some activity up to about now.
    const steps = 14;
    const span = end - 20 * 60 * 1000 - clock;
    for (let i = 0; i < steps && span > 0; i++) {
      clock += span / steps;
      await act(mainId, players);
    }

    // A price alert so the alerts UI has something in it.
    const aliceStock = stockOf(mainId, "demo-alice");
    if (aliceStock) await call("createAlert", { serverId: mainId, stockId: aliceStock, direction: "above", price: Math.round(priceOf(mainId, aliceStock) * 1.2 * 100) / 100 }, ADMIN.uid);
  } finally {
    Date.now = realNow;
    store.manualTriggers = false;
    store.persist = true;
  }
}
