import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { MongoClient, ServerApiVersion, type CommandStartedEvent } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import ts from "typescript";

import {
  ARCHIVE_BROWSE_COLLATION, ARCHIVE_BROWSE_INDEX, getArchivePage, getArchiveSummaries,
} from "./archive-browse.ts";
import {
  ARCHIVE_CATEGORIES, ARCHIVE_SORTS,
  getDefaultArchiveBrowseFilters, type ArchiveBrowseFilters, type ArchiveSort,
} from "./archive-gameplay.ts";
import { ARTWORK_RARITIES } from "./gameplay.ts";
import { ensureArchiveStorage } from "./archive-storage.ts";

const require = createRequire(import.meta.url);
const options = { activeArtStyles: ["museum", "terminal"], seasonalArtworkIds: ["work-30"] };

async function fixture(t: TestContext) {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    monitorCommands: true, serverApi: { version: ServerApiVersion.v1, strict: true },
  }).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("archive-browse");
  const commands: CommandStartedEvent[] = [];
  client.on("commandStarted", event => commands.push(event));
  await db.collection("player_artwork_archives").createIndexes([ARCHIVE_BROWSE_INDEX]);
  const works = Array.from({ length: 31 }, (_, index) => ({
    _id: `work-${index}`, active: true, title: `Work ${index}`, artist: `Artist ${index % 3}`,
    rarity: ARTWORK_RARITIES[index % ARTWORK_RARITIES.length], date: 1800 + index,
    market_data: { private: true }, serial_counter: 100,
  }));
  await db.collection("artworks").insertMany(works);
  const archives = works.map((work, index) => ({
    _id: `archive-${String(index).padStart(2, "0")}`, owner: "player", artwork_id: work._id,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
    modifiers: index === 30 ? [...ARCHIVE_CATEGORIES] : ["standard", index % 2 ? "mint" : "foil"],
    art_styles: index === 30 ? ["terminal", "retired"] : [],
  }));
  await db.collection("player_artwork_archives").insertMany([
    ...archives,
    { ...archives[0], _id: "other", owner: "other" },
    { ...archives[0], _id: "case-sensitive-owner", owner: "PLAYER" },
    ...Array.from({ length: 200 }, (_, index) => ({ ...archives[0], _id: `unrelated-${index}`, owner: `unrelated-${index}` })),
    { ...archives[0], _id: "missing-artwork", artwork_id: "missing" },
    { ...archives[0], _id: "inactive-artwork", artwork_id: "inactive" },
  ]);
  await db.collection("artworks").insertOne({ ...works[0], _id: "inactive", active: false });
  return { db, commands, archives };
}

test("archive pages reuse scaling's indexed 24-entry query without retaining or exposing item history", async t => {
  const { db, commands, archives } = await fixture(t);
  const first = await getArchivePage(db, "player", options);
  const pipeline = commands.find(event => event.command.aggregate === "player_artwork_archives")!.command.pipeline;
  const explain = await db.collection("player_artwork_archives")
    .aggregate(pipeline, { collation: ARCHIVE_BROWSE_COLLATION }).explain("executionStats");
  const cursor = explain.stages[0].$cursor;
  assert.ok(JSON.stringify(cursor.queryPlanner.winningPlan).includes("archive_owner_browse"));
  assert.ok(cursor.executionStats.totalDocsExamined < 50);
  const second = await getArchivePage(db, "player", { ...options, page: 2 });
  const beyondLast = await getArchivePage(db, "player", { ...options, page: 1_000_000 });
  assert.equal(first.total, 31);
  assert.equal(first.filtered, 31);
  assert.equal(first.records.length, 24);
  assert.equal(second.records.length, 7);
  assert.equal(second.page, 2);
  assert.deepEqual(beyondLast, second);
  assert.equal(new Set([...first.records, ...second.records].map(record => record._id)).size, 31);
  assert.deepEqual(first.artStyleIds, ["retired", "terminal"]);
  assert.equal(/source_item_id|entries|market_data|serial_counter/.test(JSON.stringify(first)), false);
  assert.deepEqual(await db.collection("player_artwork_archives").findOne({ _id: archives[0]._id }), archives[0]);
  const summaries = await getArchiveSummaries(db, "player", ["work-1"]);
  assert.deepEqual(summaries.map(record => [record.artwork_id, record.modifiers]), [["work-1", ["standard", "mint"]]]);
});

test("all archive sorts and filters apply across pages and preserve progress and historical style semantics", async t => {
  const { db } = await fixture(t);
  const first = await getArchivePage(db, "player", options);
  const ascending = Array.from({ length: 31 }, (_, i) => i);
  const newest = [...ascending].reverse();
  const titles = [0, 1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 2, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 3, 30, 4, 5, 6, 7, 8, 9];
  const expectedSorts: Record<ArchiveSort, number[]> = {
    newest, oldest: ascending, title: titles, "title-desc": [...titles].reverse(),
    artist: [0, 1, 2].flatMap(group => newest.filter(i => i % 3 === group)),
    "artist-desc": [2, 1, 0].flatMap(group => newest.filter(i => i % 3 === group)),
    rarity: [4, 3, 2, 1, 0].flatMap(group => newest.filter(i => i % 5 === group)),
    "rarity-low": [0, 1, 2, 3, 4].flatMap(group => newest.filter(i => i % 5 === group)),
    "progress-high": newest, "progress-low": [...newest.slice(1), 30],
    "artwork-newest": newest, "artwork-oldest": ascending,
  };
  const cases: [Partial<ArchiveBrowseFilters>, number[]][] = [
    ...ARCHIVE_SORTS.map(sort => [{ sort }, expectedSorts[sort]] as [Partial<ArchiveBrowseFilters>, number[]]),
    [{ search: "wOrK 30" }, [30]], [{ search: "Artist 1" }, newest.filter(i => i % 3 === 1)],
    [{ search: ".*" }, []], [{ rarity: "rare" }, [27, 22, 17, 12, 7, 2]],
    [{ completion: "complete" }, [30]], [{ completion: "incomplete" }, newest.slice(1)],
    [{ artStyle: "terminal" }, [30]], [{ artStyle: "retired" }, [30]],
    [{ variants: { ...getDefaultArchiveBrowseFilters().variants, mint: "only", foil: "exclude" } }, newest.filter(i => i % 2 === 1)],
    [{ variants: { ...getDefaultArchiveBrowseFilters().variants, seasonal: "only" } }, [30]],
  ];
  for (const [selection, expected] of cases) {
    const filters = { ...getDefaultArchiveBrowseFilters(), ...selection };
    const actual = await getArchivePage(db, "player", { ...options, filters });
    assert.deepEqual(actual.records.map(record => record._id),
      expected.slice(0, 24).map(i => `archive-${String(i).padStart(2, "0")}`), JSON.stringify(selection));
    assert.equal(actual.filtered, expected.length);
    assert.equal(actual.total, 31);
    assert.deepEqual(actual.artStyleIds, first.artStyleIds);
  }
  const missing = await getArchivePage(db, "player", { ...options, page: 50, filters: { search: "absent" } });
  assert.equal(missing.page, 1);
  assert.equal(missing.filtered, 0);
  assert.equal(missing.total, 31);
  assert.deepEqual(missing.records, []);
});

test("archive detail and forge lookups work off-page while keeping owner and identifiers exact", async t => {
  const { db } = await fixture(t);
  const first = await getArchivePage(db, "player", options);
  assert.equal(first.records.some(record => record.artwork_id === "work-0"), false);
  const linked = await getArchivePage(db, "player", { ...options, artworkId: "work-0" });
  assert.equal(linked.records[0]._id, "archive-00");
  const selected = await getArchivePage(db, "player", { ...options, archiveId: "archive-00" });
  assert.deepEqual(selected.records, linked.records);
  for (const selection of [{ archiveId: "other" }, { archiveId: "ARCHIVE-00" }, { artworkId: "WORK-0" }]) {
    assert.deepEqual((await getArchivePage(db, "player", { ...options, ...selection })).records, []);
  }
  assert.equal((await getArchivePage(db, "PLAYER", options)).total, 1);
  assert.equal((await getArchivePage(db, "missing-player", options)).total, 0);
});

test("archive initialization upgrades pending indexes and backfills rankings alongside scaling's browse index after prior migrations", async t => {
  const { db } = await fixture(t);
  await db.collection("players").insertMany([{ _id: "player", profile: {} }, { _id: "empty", profile: {} }]);
  await db.collection("player_artwork_archives").createIndex(
    { owner: 1 }, { name: "archive_pending_delivery", partialFilterExpression: { pending_discovery: { $exists: true } } },
  );
  await db.collection("metadata").insertMany([
    { _id: "legacy-archive-value-payout-v1", completed_at: "done" },
    { _id: "automatic-authenticated-archives-v1", completed_at: "done" },
    { _id: "seen-thumbnail-archive-provenance-v1", completed_at: "done" },
    { _id: "compact-variant-archives-v1", completed_at: "done" },
  ]);
  await db.collection("player_artwork_archives").dropIndex("archive_owner_browse");
  await ensureArchiveStorage(db);
  const index = (await db.collection("player_artwork_archives").indexes()).find(index => index.name === "archive_owner_browse");
  assert.deepEqual(index?.key, ARCHIVE_BROWSE_INDEX.key);
  assert.equal(index?.collation?.locale, "en");
  assert.equal(index?.collation?.strength, 2);
  const indexes = await db.collection("player_artwork_archives").indexes();
  assert.ok(indexes.some(index => index.name === "archive_pending_updates"));
  assert.equal(indexes.some(index => index.name === "archive_pending_delivery"), false);
  const stored = await db.collection("player_artwork_archives").find({ owner: "player" }).toArray();
  const total = stored.reduce((sum, record) => sum + record.modifiers.length + record.art_styles.length, 0);
  assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.archive_variant_count, total);
  assert.equal((await db.collection("players").findOne({ _id: "empty" }))?.profile.archive_variant_count, 0);
});

test("archive browse API authenticates, validates queries and scopes pages and off-page lookups to the session", async t => {
  const { db } = await fixture(t);
  await db.collection("metadata").insertOne({ _id: "loot-data", loot_data: {} });
  const code = ts.transpileModule(
    await readFile(new URL("../app/api/play/archives/route.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } },
  ).outputText;
  let allowed = true;
  const route = runInNewContext(`${code}\nexports`, {
    exports: {}, URL,
    require(id: string) {
      if (id === "next/server") return require(id);
      if (id === "@/server/archive-browse") return { getArchivePage };
      if (id === "@/server/archive-storage") return { ensureArchiveStorage: async () => {} };
      if (id === "@/server/card-renderer-settings") return { getCardRendererSettings: async () => ({ activeRendererIds: options.activeArtStyles }) };
      if (id === "@/server/seasonal-artwork") return { getSeasonalArtworkSelections: () => options.seasonalArtworkIds };
      if (id === "@/server/mongodb") return { getDatabase: async () => db };
      if (id === "@/server/player-api") return { requirePlayerApi: async () => allowed
        ? { ok: true, session: { playerId: "player" } }
        : { ok: false, response: new Response(null, { status: 401 }) } };
      throw new Error(`Unexpected dependency ${id}`);
    },
  }) as { GET: (request: Request) => Promise<Response> };
  const request = (query: unknown) => new Request(`https://example.test/api/play/archives?query=${encodeURIComponent(JSON.stringify(query))}`);
  const response = await route.GET(request({ archivePage: 2, owner: "other" }));
  assert.equal(response.status, 200);
  const second = await response.json();
  assert.equal(second.records.length, 7);
  assert.equal(second.total, 31);
  assert.ok(second.records.every((record: { owner: string }) => record.owner === "player"));
  const selected = await (await route.GET(request({ archiveId: "archive-00" }))).json();
  assert.equal(selected.records[0].artwork_id, "work-0");
  for (const invalid of [null, [], "bad"]) assert.equal((await route.GET(request(invalid))).status, 400);
  allowed = false;
  assert.equal((await route.GET(request({}))).status, 401);
});
