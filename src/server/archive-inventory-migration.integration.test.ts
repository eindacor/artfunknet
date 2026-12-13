import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Collection, MongoClient, ServerApiVersion } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

import {
  migrateAuthenticatedInventoryArchives,
  migrateAutomaticArchives,
} from "../../scripts/database-migrations.mjs";
import { getArchiveRecordModifiers, type PlayerArtworkArchive } from "./archive-gameplay.ts";
import { registerCollectedItem } from "./archive-registration.ts";
import type { GameItem } from "./gameplay.ts";

async function databaseFor(t: TestContext) {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  }).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  return client.db("inventory-archive-migration");
}

function owned(overrides: Partial<GameItem> = {}): GameItem {
  return {
    _id: "item", artwork_id: "art", owner: "player", status: "claimed",
    original: false, original_style: false, card_renderer: "zine",
    mint: false, foil: true, unlocked: false, seasonal: false, vintage: false, lottery: 0,
    authenticity: { identified: true, forgery: false },
    archive_acquisition: { modifiers: ["standard", "foil"], art_style: "arcade" },
    archive_discovery_owner: "previous-owner", archive_registration_pending: false,
    date_created: "2026-01-01T00:00:00.000Z", date_received: "2026-02-01T00:00:00.000Z",
    ...overrides,
  } as GameItem;
}

test("production inventory backfill credits current owners and Vintage silently, preserving frozen properties and existing progress", async t => {
  const db = await databaseFor(t);
  await db.collection("players").insertMany([
    { _id: "player", active: true, profile: { bank_balance: 500 } },
    { _id: "previous-owner", active: true, profile: { bank_balance: 100 } },
    { _id: "dormant", active: false, profile: { bank_balance: 50 } },
  ]);
  await migrateAutomaticArchives(db);
  const timestamp = "2026-01-01T00:00:00.000Z";
  const notice = {
    _id: "existing-notice", owner: "player", artwork_id: "art", source_item_id: "old-offer",
    title: "Existing discovery", rarity: "common", modifiers: ["seasonal"], art_style: null,
    discovered_at: timestamp, sequence: 7, acknowledged: false,
  };
  await db.collection("archive_discoveries").insertOne(notice);
  await db.collection("metadata").insertOne({ _id: "archive-discovery-sequence:player", sequence: 7 });
  const retired = {
    _id: "player:retired", owner: "player", artwork_id: "retired",
    modifiers: ["standard", "lottery"], art_styles: [], created_at: timestamp, updated_at: timestamp,
  };
  await db.collection("player_artwork_archives").insertMany([
    {
      _id: "player:art", owner: "player", artwork_id: "art",
      modifiers: ["standard", "seasonal"], art_styles: ["pop-art"],
      created_at: timestamp, updated_at: timestamp, pending_discovery: notice,
    },
    retired,
  ]);
  const legacy = owned({ _id: "legacy", artwork_id: "legacy", vintage: true, foil: false });
  delete legacy.archive_acquisition;
  const legacyMint = owned({
    _id: "legacy-mint", owner: "dormant", artwork_id: "legacy-mint",
    status: "displayed", card_renderer: "d3", mint: true, foil: false,
  });
  delete legacyMint.archive_acquisition;
  delete legacyMint.original_style;
  await db.collection<GameItem>("items").insertMany([
    owned({
      vintage: true, foil: false, unlocked: true,
      archive_acquisition: { modifiers: ["standard", "mint", "foil"], art_style: "arcade" },
    }),
    owned({ _id: "duplicate" }),
    legacy,
    legacyMint,
  ]);
  const items = await db.collection("items").find().sort({ _id: 1 }).toArray();
  assert.deepEqual(await migrateAuthenticatedInventoryArchives(db), {
    skipped: false, itemsProcessed: 4, playersProcessed: 2,
  });
  const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: "player:art" });
  assert.deepEqual(getArchiveRecordModifiers(archive!), ["standard", "mint", "foil", "seasonal", "vintage"]);
  assert.deepEqual(new Set(archive?.art_styles), new Set(["pop-art", "arcade"]));
  assert.equal(archive?.created_at, timestamp);
  assert.deepEqual(archive?.pending_discovery, notice, "a prior undelivered discovery is preserved");
  assert.equal(archive?.archive_count_pending, undefined);
  assert.deepEqual(await db.collection("player_artwork_archives").findOne({ _id: retired._id }), retired);
  const legacyArchive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: "player:legacy" });
  assert.deepEqual(getArchiveRecordModifiers(legacyArchive!), ["standard", "vintage"]);
  assert.deepEqual(legacyArchive?.art_styles, [], "an applied style on a legacy non-Mint item earns no credit");
  const mintArchive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: "dormant:legacy-mint" });
  assert.deepEqual(getArchiveRecordModifiers(mintArchive!), ["standard", "mint"]);
  assert.deepEqual(mintArchive?.art_styles, ["d3"]);
  assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.archive_variant_count, 11);
  assert.equal((await db.collection("players").findOne({ _id: "dormant" }))?.profile.archive_variant_count, 3);
  assert.equal((await db.collection("players").findOne({ _id: "previous-owner" }))?.profile.archive_variant_count, 0);
  assert.equal(await db.collection("player_artwork_archives").countDocuments({ owner: "previous-owner" }), 0);
  assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.bank_balance, 500);
  assert.deepEqual(await db.collection("items").find().sort({ _id: 1 }).toArray(), items);
  assert.deepEqual(await db.collection("archive_discoveries").find().toArray(), [notice]);
  assert.deepEqual(await db.collection("metadata").findOne({ _id: "archive-discovery-sequence:player" }), {
    _id: "archive-discovery-sequence:player", sequence: 7,
  });

  const collections = ["items", "players", "player_artwork_archives", "archive_discoveries", "metadata"];
  const migrated = await Promise.all(collections.map(name => db.collection(name).find().sort({ _id: 1 }).toArray()));
  assert.deepEqual(await migrateAuthenticatedInventoryArchives(db), {
    skipped: true, itemsProcessed: 0, playersProcessed: 0,
  });
  assert.deepEqual(await Promise.all(collections.map(name => db.collection(name).find().sort({ _id: 1 }).toArray())), migrated);

  const future = owned({ _id: "future", artwork_id: "future", archive_registration_pending: true });
  await db.collection<GameItem>("items").insertOne(future);
  assert.equal(await registerCollectedItem(db, future), false, "future inventory still requires its own thumbnail view");
  await migrateAuthenticatedInventoryArchives(db);
  assert.equal(await db.collection("player_artwork_archives").findOne({ _id: "player:future" }), null);
});

test("inventory backfill excludes unidentified items, all forgeries, Originals, offers, pending operations and non-player owners", async t => {
  const db = await databaseFor(t);
  await db.collection("players").insertMany([
    { _id: "player", profile: { archive_variant_count: 0 } },
    { _id: "deleting", account_deletion: true, profile: { archive_variant_count: 0 } },
  ]);
  const statuses: GameItem["status"][] = [
    "unclaimed", "for_sale", "won", "collector_pending", "auctioned", "event_settlement_pending",
    "forgery_return_pending", "forgery_reward_pending", "bulk_sale_pending", "bulk_donate_pending",
  ];
  await db.collection<GameItem>("items").insertMany([
    ...statuses.map(status => owned({ _id: status, artwork_id: status, status })),
    ...[
      { identified: false, forgery: false },
      { identified: true, forgery: true },
      { identified: false, forgery: true },
      { identified: true },
    ].map((authenticity, index) => owned({
      _id: `auth-${index}`, artwork_id: `auth-${index}`, authenticity: authenticity as GameItem["authenticity"],
    })),
    owned({ _id: "original", artwork_id: "original", original: true }),
    owned({ _id: "system", owner: "system:auction-house" }),
    owned({ _id: "missing", owner: "missing-player" }),
    owned({ _id: "deleted", owner: "deleting" }),
  ]);
  const before = await db.collection("items").find().sort({ _id: 1 }).toArray();
  assert.deepEqual(await migrateAuthenticatedInventoryArchives(db), {
    skipped: false, itemsProcessed: 0, playersProcessed: 0,
  });
  assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
  assert.equal(await db.collection("archive_discoveries").countDocuments(), 0);
  assert.deepEqual(await db.collection("items").find().sort({ _id: 1 }).toArray(), before);
});

test("interrupted inventory and leaderboard writes retry without lost progress, duplicate credit or premature completion", async t => {
  for (const stage of ["inventory", "leaderboard"] as const) {
    await t.test(stage, async t => {
      const db = await databaseFor(t);
      await db.collection("players").insertOne({ _id: "player", profile: { archive_variant_count: 0 } });
      await db.collection<GameItem>("items").insertMany([
        owned({ _id: "first", artwork_id: "first" }),
        owned({ _id: "second", artwork_id: "second" }),
      ]);
      const originalUpdate = Collection.prototype.updateOne;
      const failure = t.mock.method(Collection.prototype, "updateOne", function (...args) {
        if ((stage === "inventory" && this.collectionName === "player_artwork_archives" && args[0]._id === "player:second") ||
            (stage === "leaderboard" && this.collectionName === "players" && args[1].$max)) {
          throw new Error(`${stage} unavailable`);
        }
        return originalUpdate.apply(this, args);
      });
      await assert.rejects(migrateAuthenticatedInventoryArchives(db), new RegExp(`${stage} unavailable`));
      assert.equal(await db.collection("metadata").findOne({ _id: "authenticated-inventory-archive-backfill-v1" }), null);
      const first = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: "player:first" });
      assert.equal(first?.archive_count_pending, true, "partial progress retains a recoverable count marker");
      failure.mock.restore();
      await migrateAuthenticatedInventoryArchives(db);
      const repaired = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: "player:first" });
      assert.equal(repaired?.created_at, first?.created_at);
      assert.equal(repaired?.updated_at, first?.updated_at, "reprocessing identical variants preserves discovery time");
      assert.equal(await db.collection("player_artwork_archives").countDocuments(), 2);
      assert.equal(await db.collection("player_artwork_archives").countDocuments({ archive_count_pending: { $exists: true } }), 0);
      assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.archive_variant_count, 6);
      assert.equal(await db.collection("archive_discoveries").countDocuments(), 0);
      assert.ok(await db.collection("metadata").findOne({
        _id: "authenticated-inventory-archive-backfill-v1", completed_at: { $exists: true },
      }));
    });
  }
});

test("inventory backfill defers uncommitted Vintage conversions but accepts completed reservation cleanup leftovers", async t => {
  const db = await databaseFor(t);
  await db.collection("players").insertOne({
    _id: "player", profile: { vintage_operation: { token: "era" } },
  });
  await db.collection<GameItem>("items").insertOne(owned({ vintage: true, vintage_operation_token: "era" }));
  await assert.rejects(migrateAuthenticatedInventoryArchives(db), /unfinished Vintage transition/);
  assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
  assert.equal(await db.collection("metadata").findOne({ _id: "authenticated-inventory-archive-backfill-v1" }), null);
  await db.collection("players").updateOne({ _id: "player" }, { $unset: { "profile.vintage_operation": "" } });
  await migrateAuthenticatedInventoryArchives(db);
  const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: "player:art" });
  assert.deepEqual(getArchiveRecordModifiers(archive!), ["standard", "foil", "vintage"]);
  assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.archive_variant_count, 4);
});
