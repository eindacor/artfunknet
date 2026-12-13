import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { MongoClient, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import ts from "typescript";

import { acknowledgeArchiveDiscoveries, getArchiveDiscoveries, type ArchiveDiscovery } from "./archive-discoveries.ts";
import { registerPendingArchiveItems } from "./archive-registration.ts";
import { resetPlayerArchive } from "./archive-reset.ts";
import { registerSeenArchiveItems } from "./archive-seen.ts";
import { generateDailyDrop, type GameItem } from "./gameplay.ts";
import { setupTestDb } from "./test-utils/db-setup.ts";

const require = createRequire(import.meta.url);
const { NextResponse } = require("next/server");
const generationMap = {
  rarity: { common: 1, uncommon: 0, rare: 0, legendary: 0, masterpiece: 0 },
  foil: 0, mint: 0, unlocked: 0, cardStyle: 0, misprint: 0,
};

async function routeHarness(db: Db) {
  let playerId: string | null = null;
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse },
    "@/server/mongodb": { getDatabase: async () => db },
    "@/server/session": {
      getPlayerSession: async () => playerId ? { playerId } : null,
    },
    "@/server/archive-reset": { resetPlayerArchive },
  };
  async function load(relative: string) {
    const source = ts.transpileModule(
      await readFile(new URL(relative, import.meta.url), "utf8"),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    return runInNewContext(`${source}\nexports`, {
      exports: {}, Date,
      require: (id: string) => {
        assert.ok(id in dependencies, `Unexpected dependency: ${id}`);
        return dependencies[id];
      },
    });
  }
  dependencies["@/server/player-api"] = await load("./player-api.ts");
  const route = await load("../app/api/play/archive/reset/route.ts") as {
    POST: (request: Request) => Promise<Response>;
  };
  return {
    asPlayer(id: string | null) { playerId = id; },
    post(body?: unknown) {
      return route.POST(new Request("http://localhost/api/play/archive/reset", {
        method: "POST",
        ...(body === undefined ? {} : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      }));
    },
  };
}

test("archive reset preserves normal gameplay authorization without requiring test-account status", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("archive-reset-access");
  await db.collection("players").insertMany([
    { _id: "normal", active: true, test_account: false },
    { _id: "missing-flag", active: true },
    { _id: "inactive-test", active: false, test_account: true },
    { _id: "test-player", active: true, test_account: true },
    { _id: "vintage-test", active: true, test_account: true, profile: {
      vintage_operation: { token: "in-progress", expires_at: new Date(Date.now() + 60_000).toISOString() },
    } },
  ]);
  for (const owner of ["normal", "missing-flag", "test-player"]) {
    await db.collection("player_artwork_archives").insertOne({ _id: `${owner}:art`, owner });
    await db.collection("archive_discoveries").insertOne({ _id: `discovery:${owner}`, owner });
    await db.collection("items").insertOne({
      _id: `item:${owner}`, owner, archive_discovery_owner: owner,
      archive_seen_at: "2026-12-10T12:00:00.000Z", archive_registration_pending: true,
    });
  }
  const names = ["players", "items", "player_artwork_archives", "archive_discoveries", "metadata"];
  const before = await Promise.all(names.map(name => db.collection(name).find().sort({ _id: 1 }).toArray()));
  const api = await routeHarness(db);
  for (const [playerId, status] of [
    [null, 401], ["inactive-test", 403], ["missing-player", 403], ["vintage-test", 409],
  ] as const) {
    await t.test(String(playerId), async () => {
      api.asPlayer(playerId);
      const response = await api.post({ playerId: "test-player", test_account: true });
      assert.equal(response.status, status);
      assert.equal(typeof (await response.json()).error, "string");
    });
  }
  assert.deepEqual(
    await Promise.all(names.map(name => db.collection(name).find().sort({ _id: 1 }).toArray())),
    before,
  );
  for (const playerId of ["normal", "missing-flag", "test-player"]) {
    await t.test(`resetting ${playerId}`, async () => {
      api.asPlayer(playerId);
      const response = await api.post({ playerId: "test-player" });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.archivesDeleted, 1);
      assert.equal(result.discoveriesDeleted, 1);
      assert.equal(result.itemsReset, 1);
    });
  }
});

test("authenticated reset clears only their progress and discovery markers, then permits fresh viewed discoveries", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("archive-reset-rediscovery");
  await setupTestDb(db, "test-player");
  await db.collection("players").updateOne({ _id: "test-player" }, {
    $set: { test_account: false, "profile.view_settings.enableReveals": false },
  });
  await db.collection("players").insertOne({
    _id: "other", active: true, test_account: false,
    profile: { view_settings: { enableReveals: false } },
  });
  const ids: string[] = [];
  for (const [index, status] of ([
    "claimed", "unclaimed", "for_sale", "won", "displayed", "auctioned", "claimed",
  ] as const).entries()) {
    const [item] = await generateDailyDrop(db, status === "auctioned" ? "system:auction-house" : "test-player", 0, {
      itemCount: 1, generationMap, targetArtworkId: `art-${index % 3 + 1}`,
      status: status === "won" || status === "displayed" ? "claimed" : status,
      ...(status === "auctioned" ? { discoveryPlayerId: "test-player" } : {}),
    });
    await db.collection<GameItem>("items").updateOne({ _id: item._id }, { $set: { status } });
    if (status === "auctioned") {
      await db.collection("auctions").insertOne({
        item_id: item._id, viewer: "test-player", seller_id: null,
        expiration: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    ids.push(item._id);
  }
  assert.deepEqual(new Set(await registerSeenArchiveItems(db, "test-player", ids)), new Set(ids));
  await db.collection<GameItem>("items").updateOne({ _id: ids.at(-1)! }, { $set: { owner: "other" } });
  const [unseen] = await generateDailyDrop(db, "test-player", 0, { itemCount: 1, generationMap });
  ids.push(unseen._id);
  const [foreign] = await generateDailyDrop(db, "other", 0, {
    itemCount: 1, generationMap, status: "claimed",
  });
  await registerSeenArchiveItems(db, "other", [foreign._id]);
  await db.collection<GameItem>("items").updateOne({ _id: foreign._id }, { $set: { owner: "test-player" } });
  const [publicLot] = await generateDailyDrop(db, "system:auction-house", 0, {
    itemCount: 1, generationMap, status: "auctioned",
  });
  await db.collection("player_artwork_archives").insertOne({
    _id: "test-player:disposed-art", owner: "test-player", artwork_id: "disposed-art",
    modifiers: ["standard", "foil"], art_styles: ["arcade"],
  });
  const older = await db.collection<ArchiveDiscovery>("archive_discoveries").findOne({ owner: "test-player" });
  assert.ok(older);
  await db.collection<ArchiveDiscovery>("archive_discoveries").insertOne({
    ...older, _id: "older-discovery", acknowledged: true, discovered_at: new Date(0).toISOString(),
  });
  const oldSnapshot = await getArchiveDiscoveries(db, "test-player");
  const previousSequence = (await db.collection<{ _id: string; sequence: number }>("metadata")
    .findOne({ _id: "archive-discovery-sequence:test-player" }))!.sequence;
  const beforeItems = await db.collection<GameItem>("items").find({ _id: { $in: ids } }).toArray();
  const preservedItems = await db.collection<GameItem>("items").find({ _id: { $in: [foreign._id, publicLot._id] } }).toArray();
  const otherArchives = await db.collection("player_artwork_archives").find({ owner: "other" }).toArray();
  const otherDiscoveries = await db.collection("archive_discoveries").find({ owner: "other" }).toArray();
  const players = await db.collection("players").find().toArray();
  const archivesDeleted = await db.collection("player_artwork_archives").countDocuments({ owner: "test-player" });
  const discoveriesDeleted = await db.collection("archive_discoveries").countDocuments({ owner: "test-player" });
  assert.ok(archivesDeleted > 1 && discoveriesDeleted > 1);

  const api = await routeHarness(db);
  api.asPlayer("test-player");
  const response = await api.post({ playerId: "other" });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.archivesDeleted, archivesDeleted);
  assert.equal(result.discoveriesDeleted, discoveriesDeleted);
  assert.equal(result.itemsReset, ids.length);
  assert.equal(await db.collection("player_artwork_archives").countDocuments({ owner: "test-player" }), 0);
  assert.equal(await db.collection("archive_discoveries").countDocuments({ owner: "test-player" }), 0);
  assert.deepEqual(await getArchiveDiscoveries(db, "test-player"), {
    recent: [], unacknowledgedItemIds: [], unread: false, latestId: null,
  });
  for (const before of beforeItems) {
    const expected = { ...before };
    delete expected.archive_seen_at;
    delete expected.archive_registration_pending;
    assert.deepEqual(await db.collection<GameItem>("items").findOne({ _id: before._id }), expected);
  }
  assert.deepEqual(await db.collection<GameItem>("items").find({ _id: { $in: [foreign._id, publicLot._id] } }).toArray(), preservedItems);
  assert.deepEqual(await db.collection("player_artwork_archives").find({ owner: "other" }).toArray(), otherArchives);
  assert.deepEqual(await db.collection("archive_discoveries").find({ owner: "other" }).toArray(), otherDiscoveries);
  assert.deepEqual(await db.collection("players").find().toArray(), players.map(player =>
    player._id === "test-player" ? { ...player, profile: { ...player.profile, archive_variant_count: 0 } } : player,
  ));

  const repeated = await api.post();
  assert.equal(repeated.status, 200);
  const repeatedResult = await repeated.json();
  assert.equal(repeatedResult.archivesDeleted, 0);
  assert.equal(repeatedResult.discoveriesDeleted, 0);
  assert.equal(repeatedResult.itemsReset, 0);
  await registerPendingArchiveItems(db, "test-player");
  assert.equal(await db.collection("player_artwork_archives").countDocuments({ owner: "test-player" }), 0,
    "pending registration cannot restore progress before another thumbnail view");
  assert.deepEqual(await registerSeenArchiveItems(db, "test-player", [foreign._id, publicLot._id, ids[6]]), [],
    "resetting cannot grant credit for another recipient's drops, public lots or transferred-away items");
  assert.deepEqual(new Set(await registerSeenArchiveItems(db, "test-player", [ids[1], ids[5]])), new Set([ids[1], ids[5]]));
  const rediscovered = await getArchiveDiscoveries(db, "test-player");
  assert.equal((await db.collection("players").findOne({ _id: "test-player" }))?.profile.archive_variant_count, 2);
  assert.equal(rediscovered.unread, true);
  assert.deepEqual(new Set(rediscovered.unacknowledgedItemIds), new Set([ids[1], ids[5]]));
  assert.ok((await db.collection<ArchiveDiscovery>("archive_discoveries").find({ owner: "test-player" }).toArray())
    .every(discovery => discovery.sequence > previousSequence));
  assert.equal((await acknowledgeArchiveDiscoveries(db, "test-player", oldSnapshot.latestId!)).unread, true,
    "old discovery acknowledgements cannot clear the new discoveries");
});
