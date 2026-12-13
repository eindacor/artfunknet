import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { Collection, MongoClient, ServerApiVersion } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import ts from "typescript";

import type { PlayerArtworkArchive } from "./archive-gameplay.ts";
import { ensureArchiveDiscoveryStorage } from "./archive-discoveries.ts";
import { getArchiveLeaderboardPage, migrateArchiveLeaderboard, refreshArchiveVariantCount } from "./archive-leaderboard.ts";
import { addItemToArchiveRecord } from "./archive-registration.ts";

const require = createRequire(import.meta.url);
const player = (_id: string, count?: number) => ({
  _id, active: true, test_account: false, screen_name: `Player ${_id}`,
  email: "private@example.test", password_hash: "not-public",
  profile: { bank_balance: 12345, ...(count !== undefined ? { archive_variant_count: count } : {}) },
});
const archive = (owner: string, artworkId: string, modifiers: string[] = ["standard"], artStyles: string[] = []) => ({
  _id: `${owner}:${artworkId}`, owner, artwork_id: artworkId, modifiers, art_styles: artStyles,
  created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
});

async function fixture(t: TestContext) {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  }).connect();
  const before = { NODE_ENV: process.env.NODE_ENV, APP_BASE_URL: process.env.APP_BASE_URL };
  process.env.NODE_ENV = "test";
  process.env.APP_BASE_URL = "http://localhost:3000";
  t.after(async () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await client.close();
    await server.stop();
  });
  const db = client.db("archive-leaderboard");
  await ensureArchiveDiscoveryStorage(db);
  await db.collection("player_artwork_archives").createIndex({ owner: 1, artwork_id: 1 }, { unique: true });
  const count = async (id = "player") => (await db.collection("players").findOne({ _id: id }))?.profile.archive_variant_count;
  const discover = (artworkId: string, modifiers: ("standard" | "foil" | "mint")[] = ["standard"], style = "museum") =>
    addItemToArchiveRecord(db, { _id: `item:${artworkId}`, owner: "player", artwork_id: artworkId },
      { modifiers, art_style: style });
  return { db, count, discover };
}

test("migration counts unique registered properties, retains historical credit, and initializes players without archives", async t => {
  const { db, count, discover } = await fixture(t);
  await db.collection("players").insertMany([player("player"), player("empty"), { ...player("inactive"), active: false }]);
  await db.collection("player_artwork_archives").insertMany([
    archive("player", "missing", ["standard", "foil", "foil", "obsolete"], ["museum", "retired", "retired"]),
    archive("player", "inactive", ["mint", "seasonal", "vintage"], ["terminal"]),
    archive("inactive", "work"),
  ]);
  await db.collection("artworks").insertOne({ _id: "inactive", active: false });
  await migrateArchiveLeaderboard(db);
  assert.equal(await count(), 7);
  assert.equal(await count("empty"), 0);
  assert.equal(await count("inactive"), 1);
  await discover("missing", ["standard", "foil", "mint"]);
  assert.equal(await count(), 8);
  await migrateArchiveLeaderboard(db);
  assert.equal(await count(), 8, "rerunning a completed migration must not undo new progress");
  assert.equal(await db.collection("player_artwork_archives").countDocuments(), 3);
});

test("an interrupted backfill is retryable without double counting or prematurely recording completion", async t => {
  const { db, count } = await fixture(t);
  await db.collection("players").insertMany([player("first"), player("second")]);
  await db.collection("player_artwork_archives").insertMany([archive("first", "a"), archive("second", "b")]);
  const original = Collection.prototype.updateOne;
  const failure = t.mock.method(Collection.prototype, "updateOne", function (...args) {
    if (this.collectionName === "players" && args[0]._id === "second") throw new Error("backfill interrupted");
    return original.apply(this, args);
  });
  await assert.rejects(migrateArchiveLeaderboard(db), /backfill interrupted/);
  assert.equal(await db.collection("metadata").findOne({ _id: "archive-variant-leaderboard-v1" }), null);
  failure.mock.restore();
  await migrateArchiveLeaderboard(db);
  await migrateArchiveLeaderboard(db);
  assert.equal(await count("first"), 1);
  assert.equal(await count("second"), 1);
});

test("duplicate and simultaneous discoveries across artworks update one player total without item histories", async t => {
  const { db, count, discover } = await fixture(t);
  await db.collection("players").insertOne(player("player", 0));
  const duplicates = await Promise.all(Array.from({ length: 8 }, () => discover("same", ["standard", "foil"])));
  assert.equal(duplicates.filter(Boolean).length, 1);
  await Promise.all(Array.from({ length: 12 }, (_, i) => discover(`other-${i}`, ["standard", "mint"], "terminal")));
  assert.equal(await count(), 38);
  await discover("same", ["standard", "foil"], "retired");
  assert.equal(await count(), 39);
  const records = await db.collection("player_artwork_archives").find().toArray();
  assert.equal(records.length, 13);
  assert.ok(records.every(record => !record.archive_count_pending && !record.pending_discovery && !record.entries));
});

test("counter failures do not block new discoveries or messages and recover without a physical item or notification", async t => {
  const { db, count, discover } = await fixture(t);
  await db.collection("players").insertOne(player("player", 0));
  await db.collection("artworks").insertOne({ _id: "first", title: "Work", rarity: "common" });
  let failure: "before" | "after" | "" = "before";
  const original = Collection.prototype.updateOne;
  t.mock.method(console, "error", () => {});
  t.mock.method(Collection.prototype, "updateOne", async function (...args) {
    if (this.collectionName === "players" && args[1].$max && failure) {
      const current = failure;
      failure = "";
      if (current === "after") await original.apply(this, args);
      throw new Error("counter write unavailable");
    }
    return original.apply(this, args);
  });
  await discover("first");
  assert.equal(await count(), 0);
  assert.equal(await db.collection("archive_discoveries").countDocuments(), 1);
  failure = "before";
  await discover("first", ["standard", "foil"]);
  assert.equal(await count(), 0);
  assert.equal(await db.collection("archive_discoveries").countDocuments(), 2);
  assert.equal((await db.collection("player_artwork_archives").findOne({ _id: "player:first" }))?.archive_count_pending, true);
  assert.equal((await getArchiveLeaderboardPage(db)).records[0].variantCount, 2);
  failure = "after";
  await discover("second");
  assert.equal(await count(), 3);
  assert.equal((await getArchiveLeaderboardPage(db)).records[0].variantCount, 3);
  assert.equal(await db.collection("player_artwork_archives").countDocuments({ archive_count_pending: { $exists: true } }), 0);
});

test("a stale recount cannot lower a newer total or clear recovery work belonging to a newer archive revision", async t => {
  const { db, count, discover } = await fixture(t);
  await db.collection("players").insertOne(player("player", 0));
  const initial = { ...archive("player", "same"), archive_count_pending: true } as PlayerArtworkArchive;
  await db.collection("player_artwork_archives").insertOne(initial);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const paused = new Promise<void>(resolve => { entered = resolve; });
  let first = true;
  let blockNewer = true;
  const original = Collection.prototype.updateOne;
  t.mock.method(console, "error", () => {});
  t.mock.method(Collection.prototype, "updateOne", async function (...args) {
    const total = args[1].$max?.["profile.archive_variant_count"];
    if (this.collectionName === "players" && total === 1 && first) {
      first = false; entered(); await gate;
    }
    if (this.collectionName === "players" && total === 2 && blockNewer) throw new Error("newer update interrupted");
    return original.apply(this, args);
  });
  const stale = refreshArchiveVariantCount(db, initial);
  await paused;
  await discover("same", ["standard", "foil"]);
  release();
  await stale;
  assert.equal((await db.collection("player_artwork_archives").findOne({ _id: initial._id }))?.archive_count_pending, true);
  blockNewer = false;
  await getArchiveLeaderboardPage(db);
  assert.equal(await count(), 2);
  await refreshArchiveVariantCount(db, initial);
  assert.equal(await count(), 2, "a stale $max must not reduce the recovered total");
});

test("rankings use indexed, deterministic server pages and reveal only public fields from eligible active players", async t => {
  const { db } = await fixture(t);
  const players = [
    ...Array.from({ length: 21 }, (_, i) => player(String(i).padStart(2, "0"), 50 - Math.floor(i / 2))),
    player("zero", 0), { ...player("inactive", 100), active: false },
    { ...player("deleting", 101), account_deletion: true }, { ...player("test", 102), test_account: true },
  ];
  await db.collection("players").insertMany(players);
  await db.collection("player_artwork_archives").insertMany(players.filter(row => row.profile.archive_variant_count).map(row =>
    archive(row._id, "work", ["standard"], Array.from({ length: row.profile.archive_variant_count! - 1 }, (_, i) => `style-${i}`)),
  ));
  await migrateArchiveLeaderboard(db);
  const local = await getArchiveLeaderboardPage(db);
  assert.equal(local.total, 23);
  assert.equal(local.records[0].playerId, "test");
  process.env.NODE_ENV = "production";
  const first = await getArchiveLeaderboardPage(db);
  const second = await getArchiveLeaderboardPage(db, 2);
  const last = await getArchiveLeaderboardPage(db, 100);
  assert.equal(first.total, 22);
  assert.equal(first.records.length, 10);
  assert.deepEqual(first.records.slice(0, 2).map(row => row.playerId), ["00", "01"]);
  assert.equal(second.records[0].rank, 11);
  assert.equal(last.page, 3);
  assert.equal(last.records.at(-1)?.variantCount, 0);
  assert.equal(new Set([...first.records, ...second.records, ...last.records].map(row => row.playerId)).size, 22);
  assert.doesNotMatch(JSON.stringify(first), /email|password|bank_balance|private@example|not-public/);
  const explain = await db.collection("players").find({
    active: true, account_deletion: { $ne: true }, test_account: { $ne: true }, "profile.archive_variant_count": { $gte: 0 },
  }).sort({ "profile.archive_variant_count": -1, _id: 1 }).limit(10).explain("executionStats");
  assert.match(JSON.stringify(explain.queryPlanner.winningPlan), /archive_variant_leaderboard/);
  await db.collection("players").updateMany({}, { $set: { active: false } });
  const empty = await getArchiveLeaderboardPage(db, 100);
  assert.equal(empty.page, 1);
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.records, []);
});

test("the leaderboard API requires authentication, validates pages before database access, and disables response caching", async () => {
  const source = ts.transpileModule(
    await readFile(new URL("../app/api/play/archive-leaderboard/route.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } },
  ).outputText;
  let allowed = false;
  let databaseReads = 0;
  const route = runInNewContext(`${source}\nexports`, {
    exports: {}, URL, Number,
    require(id: string) {
      if (id === "next/server") return require(id);
      if (id === "@/server/player-api") return { requirePlayerApi: async () => allowed
        ? { ok: true, session: { playerId: "player" } } : { ok: false, response: new Response(null, { status: 401 }) } };
      if (id === "@/server/mongodb") return { getDatabase: async () => { databaseReads++; return {}; } };
      if (id === "@/server/archive-storage") return { ensureArchiveStorage: async () => {} };
      if (id === "@/server/archive-leaderboard") return {
        getArchiveLeaderboardPage: async (_db: unknown, page: number) => ({ records: [], page, pageSize: 10, total: 0 }),
      };
      throw new Error(`Unexpected dependency ${id}`);
    },
  }) as { GET: (request: Request) => Promise<Response> };
  const request = (page: string) => new Request(`https://example.test/api/play/archive-leaderboard?page=${page}`);
  assert.equal((await route.GET(request("1"))).status, 401);
  allowed = true;
  for (const invalid of ["0", "-1", "1.5", "oops", "Infinity", "1000001", ""]) {
    assert.equal((await route.GET(request(invalid))).status, 400);
  }
  assert.equal(databaseReads, 0);
  const response = await route.GET(request("2"));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).page, 2);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
});
