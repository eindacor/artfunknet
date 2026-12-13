import assert from "node:assert/strict";
import test from "node:test";
import { Collection, MongoClient, ServerApiVersion } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

import {
  acknowledgeArchiveDiscoveries,
  acknowledgeItemDiscoveries,
  createArchiveDiscovery,
  ensureArchiveDiscoveryStorage,
  getArchiveDiscoveries,
  type ArchiveDiscovery,
} from "./archive-discoveries.ts";
import { getArchiveAcquisitionUpdate, getVintageArchiveUpdate, type ArchiveAcquisition, type PlayerArtworkArchive } from "./archive-gameplay.ts";
import { registerCollectedItem, registerPendingArchiveItems } from "./archive-registration.ts";
import { registerSeenArchiveItems } from "./archive-seen.ts";
import { migrateArchiveStorage, migrateCompactArchives, migrateDropDiscoveries } from "./archive-storage.ts";
import { generateDailyDrop, type GameItem } from "./gameplay.ts";
import { setupTestDb, STARTING_INVENTORY_TEST_OPTIONS } from "./test-utils/db-setup.ts";

const generationMap = {
  rarity: { common: 1, uncommon: 0, rare: 0, legendary: 0, masterpiece: 0 },
  foil: 0, mint: 0, unlocked: 0, cardStyle: 0, misprint: 0,
};
const emptySnapshot = { recent: [], unacknowledgedItemIds: [], unread: false, latestId: null };

test("player-specific drops only discover properties after revealed thumbnails are seen, including private lots", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    serverApi: { version: ServerApiVersion.v1, strict: true },
  }).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("drop-discovery");
  await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
  for (const [source, status] of [
    ["art donor", "unclaimed"], ["art dealer", "for_sale"],
    ["daily drop", "unclaimed"], ["crate", "unclaimed"], ["quest", "unclaimed"],
    ["private auction", "auctioned"],
  ] as const) {
    const [item] = await generateDailyDrop(db, status === "auctioned" ? "system:auction-house" : "player", 0, {
      source, status, itemCount: 1, generationMap,
      ...(status === "auctioned" ? { discoveryPlayerId: "player" } : {}),
    });
    const before = await db.collection("player_artwork_archives").find({}).toArray();
    const countBefore = (await db.collection("players").findOne({ _id: "player" }))?.profile.archive_variant_count ?? 0;
    assert.equal(await registerCollectedItem(db, item), false, "acquisition cannot substitute for seeing the thumbnail");
    await registerPendingArchiveItems(db, "player");
    assert.deepEqual(await db.collection("player_artwork_archives").find({}).toArray(), before);
    assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.archive_variant_count ?? 0, countBefore);
    if (source === "art donor") assert.equal((await getArchiveDiscoveries(db, "player")).unread, false);
    if (status === "auctioned") {
      await db.collection("auctions").insertOne({
        item_id: item._id, viewer: "player", seller_id: null,
        expiration: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    assert.deepEqual(await registerSeenArchiveItems(db, "player", [item._id]), [item._id]);
    const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives")
      .findOne({ owner: "player", artwork_id: item.artwork_id });
    assert.ok(archive?.modifiers.includes("standard"), source);
    const expectedCount = (await db.collection<PlayerArtworkArchive>("player_artwork_archives").find({ owner: "player" }).toArray())
      .reduce((total, record) => total + record.modifiers.length + record.art_styles.length, 0);
    assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.archive_variant_count, expectedCount, source);
    assert.equal("entries" in archive!, false);
    assert.equal(item.archive_discovery_owner, "player");
    assert.equal((await db.collection<GameItem>("items").findOne({ _id: item._id }))?.status, status);
    await registerCollectedItem(db, {
      ...item, archive_seen_at: new Date().toISOString(),
      owner: "buyer", status: "claimed", foil: true, card_renderer: "arcade",
    });
    assert.equal(await db.collection("player_artwork_archives").countDocuments({ owner: "buyer" }), 0);
    assert.deepEqual(await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: archive!._id }), archive);
  }
  const [publicLot] = await generateDailyDrop(db, "system:auction-house", 0, {
    source: "public auction", status: "auctioned", itemCount: 1, generationMap,
  });
  assert.equal(publicLot.archive_discovery_owner, null);
  await registerCollectedItem(db, { ...publicLot, owner: "buyer", status: "claimed" });
  assert.equal(await db.collection("player_artwork_archives").countDocuments({ owner: "buyer" }), 0);
});

test("discovery retains authentication requirements and credits only the drop recipient after transfer", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("discovery-authentication");
  await db.collection("players").insertOne({ _id: "player", active: true });
  await db.collection("artworks").insertOne({ _id: "art", title: "Work", rarity: "common" });
  const base = {
    _id: "unknown", artwork_id: "art", owner: "player", archive_discovery_owner: "player",
    original: false, original_style: true, card_renderer: "arcade",
    status: "for_sale", foil: true, mint: false, unlocked: false, seasonal: false, vintage: false, lottery: 0,
    authenticity: { identified: false, forgery: false },
    date_created: new Date().toISOString(), date_received: new Date().toISOString(),
  } as GameItem;
  const unknown = { ...base, ...getArchiveAcquisitionUpdate(base) };
  await db.collection<GameItem>("items").insertOne(unknown);
  assert.equal(await registerCollectedItem(db, unknown), false);
  assert.deepEqual(await registerSeenArchiveItems(db, "player", [unknown._id]), [unknown._id]);
  assert.equal((await getArchiveDiscoveries(db, "player")).unread, false);
  await db.collection<GameItem>("items").updateOne({ _id: unknown._id }, {
    $set: { owner: "buyer", status: "claimed", card_renderer: "zine", "authenticity.identified": true },
  });
  await registerPendingArchiveItems(db, "player");
  const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
  assert.deepEqual(archive?.art_styles, ["arcade"]);
  assert.equal(await db.collection("player_artwork_archives").countDocuments({ owner: "buyer" }), 0);
  assert.equal((await getArchiveDiscoveries(db, "player")).unread, true);
  for (const overrides of [
    { original: true }, { authenticity: { identified: true, forgery: true } },
    { authenticity: { identified: false, forgery: true } },
  ]) {
    assert.equal(await registerCollectedItem(db, { ...unknown, _id: JSON.stringify(overrides), ...overrides } as GameItem), false);
  }
  assert.equal((await getArchiveDiscoveries(db, "player")).recent.length, 1);
});

test("already-authenticated auction wins recover on viewing, but old auction history cannot authorize later transfers", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("legacy-auction-discovery");
  await db.collection("players").insertOne({ _id: "winner", active: true });
  await db.collection("artworks").insertOne({ _id: "art", title: "Work", rarity: "common" });
  const transaction = {
    type: "auction" as const, from_owner: "seller", to_owner: "winner",
    occurred_at: "2026-12-12T12:00:00.000Z", source: "auction house",
  };
  const item = {
    _id: "old-win", artwork_id: "art", owner: "winner", status: "claimed",
    authenticity: { identified: true, forgery: false },
    archive_discovery_owner: "seller", archive_seen_at: "2026-09-01T00:00:00.000Z",
    archive_registration_pending: false, original_style: true, card_renderer: "arcade",
    transaction_history: [transaction],
  } as GameItem;
  await db.collection<GameItem>("items").insertMany([
    item,
    { ...item, _id: "transferred", transaction_history: [transaction, { ...transaction, type: "transfer" }] },
    { ...item, _id: "detected-forgery", authenticity: { ...item.authenticity, forgery: true } },
  ]);
  assert.deepEqual(await registerSeenArchiveItems(db, "winner", ["transferred"]), []);
  assert.deepEqual(await registerSeenArchiveItems(db, "seller", [item._id]), []);
  assert.deepEqual(await registerSeenArchiveItems(db, "winner", ["detected-forgery"]), ["detected-forgery"]);
  assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
  assert.deepEqual(await registerSeenArchiveItems(db, "winner", [item._id]), [item._id]);
  const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "winner" });
  assert.deepEqual(archive?.modifiers, ["standard"]);
  assert.deepEqual(archive?.art_styles, ["arcade"]);
  const discoveries = await getArchiveDiscoveries(db, "winner");
  assert.equal(discoveries.recent.length, 1);
  assert.equal(discoveries.recent[0].sourceItemId, item._id);
  const registered = await db.collection<GameItem>("items").findOne({ _id: item._id });
  assert.equal(registered?.archive_registration_pending, false);
  assert.equal(registered?.archive_discovery_owner, "winner");
  assert.deepEqual(await registerSeenArchiveItems(db, "winner", [item._id]), [item._id]);
  assert.deepEqual(await getArchiveDiscoveries(db, "winner"), discoveries);
});

test("concurrent duplicates attribute one discovery, and acknowledgement affects notifications, not progress", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("discovery-log");
  await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
  await ensureArchiveDiscoveryStorage(db);
  const [generated] = await generateDailyDrop(db, "player", 0, {
    source: "art donor", itemCount: 1, generationMap, targetArtworkId: "art-1",
  });
  const candidates = Array.from({ length: 10 }, (_, index) => ({
    ...generated, _id: `copy-${index}`, archive_seen_at: new Date().toISOString(),
  }));
  await Promise.all(candidates.map((item) => registerCollectedItem(db, item)));
  const initial = await getArchiveDiscoveries(db, "player");
  assert.equal(initial.unread, true);
  assert.equal(initial.recent.length, 1);
  assert.ok(candidates.some((item) => item._id === initial.recent[0].sourceItemId));
  assert.deepEqual(initial.unacknowledgedItemIds, [initial.recent[0].sourceItemId]);
  const foil = {
    ...candidates[0], _id: "foil",
    archive_acquisition: { ...candidates[0].archive_acquisition!, modifiers: ["standard", "foil"] },
  } as GameItem;
  await registerCollectedItem(db, foil);
  const next = await getArchiveDiscoveries(db, "player");
  const viewed = await acknowledgeArchiveDiscoveries(db, "player", initial.latestId!);
  assert.equal(viewed.unread, true);
  assert.deepEqual(viewed.unacknowledgedItemIds, ["foil"], "newer discoveries remain animated");
  assert.equal(viewed.recent.find((entry) => entry.id === initial.latestId)?.acknowledged, true);
  await acknowledgeArchiveDiscoveries(db, "other-player", next.latestId!);
  assert.equal((await getArchiveDiscoveries(db, "player")).unread, true);
  const acknowledged = await acknowledgeArchiveDiscoveries(db, "player", next.latestId!);
  assert.equal(acknowledged.unread, false);
  assert.deepEqual(acknowledged.unacknowledgedItemIds, []);
  assert.equal(acknowledged.recent.length, 2, "acknowledging does not remove recent discoveries");
  const progress = await db.collection("player_artwork_archives").find({}).toArray();
  await db.collection("archive_discoveries").updateMany({}, {
    $set: { discovered_at: new Date(0).toISOString(), acknowledged: false },
  });
  assert.equal((await getArchiveDiscoveries(db, "player")).recent.length, 2, "age alone never expires discoveries");
  assert.equal((await acknowledgeArchiveDiscoveries(db, "player", next.latestId!)).unread, false);
  await db.collection("archive_discoveries").deleteMany({});
  await Promise.all(candidates.map((item) => registerCollectedItem(db, item)));
  assert.deepEqual(await getArchiveDiscoveries(db, "player"), emptySnapshot,
    "deleted notifications cannot cause known items to rediscover properties");
  assert.deepEqual(await db.collection("player_artwork_archives").find({}).toArray(), progress);
  const indexes = await db.collection("archive_discoveries").indexes();
  assert.ok(indexes.every((index) => index.expireAfterSeconds === undefined));
});

test("the latest hundred discoveries retain indicators independently of the twelve-entry recent list", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("many-discoveries");
  await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
  const [base] = await generateDailyDrop(db, "player", 0, { itemCount: 1, generationMap });
  const ids = Array.from({ length: 105 }, (_, i) => `art-${i}`);
  for (const [index, artworkId] of ids.entries()) {
    await db.collection("artworks").updateOne({ _id: artworkId }, {
      $set: { title: artworkId, rarity: "common" },
    }, { upsert: true });
    await registerCollectedItem(db, { ...base, _id: `item-${artworkId}`, artwork_id: artworkId, archive_seen_at: new Date().toISOString() });
    if (index === 24) {
      const loading = await getArchiveDiscoveries(db, "player");
      assert.equal(loading.recent.length, 12);
      assert.equal(loading.unacknowledgedItemIds.length, 25);
      assert.ok(loading.unacknowledgedItemIds.includes("item-art-0"),
        "loading more than twenty thumbnails must not evict the earlier indicators");
    }
  }
  await registerCollectedItem(db, {
    ...base, _id: "other-player-item", archive_seen_at: new Date().toISOString(), archive_discovery_owner: "other-player",
  });
  const snapshot = await getArchiveDiscoveries(db, "player");
  assert.deepEqual(snapshot.recent.map((entry) => entry.artworkId), ids.slice(-12).reverse());
  assert.deepEqual(snapshot.unacknowledgedItemIds, ids.slice(-100).reverse().map(id => `item-${id}`));
  assert.ok(!snapshot.unacknowledgedItemIds.includes("item-art-0"));
  assert.ok(!snapshot.unacknowledgedItemIds.includes("other-player-item"));
  assert.equal(await db.collection("archive_discoveries").countDocuments({ owner: "player" }), 100);
  assert.equal(await db.collection("archive_discoveries").countDocuments({ owner: "other-player" }), 1);
  assert.equal(await db.collection("player_artwork_archives").countDocuments({ owner: "player" }), 105,
    "eviction removes notifications, never permanent variant progress");
  assert.equal(await db.collection("archive_discoveries").countDocuments({ expires_at: { $exists: true } }), 0);
  await acknowledgeItemDiscoveries(db, "player", ["item-art-5"]);
  const handled = await getArchiveDiscoveries(db, "player");
  assert.deepEqual(handled.recent, snapshot.recent, "handling a discovery outside the display window does not alter the list");
  assert.equal(handled.unacknowledgedItemIds.length, 99);
  assert.ok(!handled.unacknowledgedItemIds.includes("item-art-5"));
  await acknowledgeItemDiscoveries(db, "player", snapshot.recent.map(entry => entry.sourceItemId));
  const hiddenUnread = await getArchiveDiscoveries(db, "player");
  assert.ok(hiddenUnread.recent.every(entry => entry.acknowledged));
  assert.equal(hiddenUnread.unacknowledgedItemIds.length, 87);
  assert.equal(hiddenUnread.unread, true, "discoveries outside the list still drive the Archive CTA");
  const acknowledged = await acknowledgeArchiveDiscoveries(db, "player", hiddenUnread.latestId!);
  assert.equal(acknowledged.recent.length, 12);
  assert.equal(acknowledged.unread, false, "visiting Archive acknowledges all retained discoveries, not just the twelve displayed");
  assert.deepEqual(acknowledged.unacknowledgedItemIds, []);
  assert.equal(await db.collection("archive_discoveries").countDocuments({ owner: "player" }), 100);
});

test("handling an item acknowledges only its discoveries without advancing the archive-wide watermark", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("item-acknowledgement");
  await db.collection("artworks").insertOne({ _id: "art", title: "Work", rarity: "common" });
  await createArchiveDiscovery(db, "player", "art", "older", ["standard"], null);
  await createArchiveDiscovery(db, "player", "art", "handled", ["foil"], null);
  await createArchiveDiscovery(db, "player", "art", "handled", ["vintage"], "arcade");
  await createArchiveDiscovery(db, "player", "art", "newer", ["mint"], null);
  await createArchiveDiscovery(db, "other-player", "art", "handled", ["standard"], null);

  await acknowledgeItemDiscoveries(db, "player", ["handled", "missing"]);
  await acknowledgeItemDiscoveries(db, "player", ["handled"]);
  await acknowledgeItemDiscoveries(db, "player", []);
  const snapshot = await getArchiveDiscoveries(db, "player");
  assert.equal(snapshot.recent.length, 4);
  assert.deepEqual(snapshot.unacknowledgedItemIds, ["newer", "older"]);
  assert.ok(snapshot.recent.filter(entry => entry.sourceItemId === "handled").every(entry => entry.acknowledged));
  assert.equal((await getArchiveDiscoveries(db, "other-player")).unread, true);
  assert.equal((await db.collection("metadata").findOne({ _id: "archive-discovery-sequence:player" }))?.acknowledged_through, undefined);
});

test("item acknowledgement survives delayed pending delivery, including an already in-flight insert", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const stage of ["failed", "in-flight"] as const) {
    await t.test(stage, async t => {
      const db = client.db(`item-acknowledgement-${stage}`);
      await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
      const [generated] = await generateDailyDrop(db, "player", 0, { itemCount: 1, generationMap });
      const item = { ...generated, archive_seen_at: new Date().toISOString() };
      let release!: () => void;
      let waiting!: () => void;
      const paused = new Promise<void>(resolve => { waiting = resolve; });
      const resume = new Promise<void>(resolve => { release = resolve; });
      const originalInsert = Collection.prototype.insertOne;
      const delivery = t.mock.method(Collection.prototype, "insertOne", async function (...args) {
        if (this.collectionName === "archive_discoveries") {
          if (stage === "failed") throw new Error("temporary notification failure");
          waiting();
          await resume;
        }
        return originalInsert.apply(this, args);
      });
      t.mock.method(console, "error", () => {});
      const registration = registerCollectedItem(db, item);
      if (stage === "failed") await registration;
      else await paused;
      try {
        await acknowledgeItemDiscoveries(db, "other-player", [item._id]);
        const before = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
        assert.equal(before?.pending_discovery?.acknowledged, false);
        await acknowledgeItemDiscoveries(db, "player", [item._id]);
        const after = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
        assert.equal(after?.pending_discovery?.acknowledged, true);
        await db.collection("items").deleteOne({ _id: item._id });
      } finally {
        delivery.mock.restore();
        release();
        await registration;
      }
      const snapshot = await getArchiveDiscoveries(db, "player");
      assert.equal(snapshot.recent.length, 1);
      assert.equal(snapshot.recent[0].acknowledged, true);
      assert.equal(snapshot.unread, false);
      assert.deepEqual(snapshot.unacknowledgedItemIds, []);
      assert.equal((await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" }))?.pending_discovery, undefined);
    });
  }
});

test("concurrent discoveries and a delayed older insert retain the newest sequences without losing recent records", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("concurrent-retention");
  await ensureArchiveDiscoveryStorage(db);
  await db.collection("metadata").insertOne({
    _id: "gameplay-settings", gameplay: { configs: { actual: { archive_discovery_limit: 20 } } },
  });
  await db.collection("artworks").insertOne({ _id: "art", title: "Work", rarity: "common" });
  let release!: () => void;
  let waiting!: () => void;
  const paused = new Promise<void>(resolve => { waiting = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const originalInsert = Collection.prototype.insertOne;
  t.mock.method(Collection.prototype, "insertOne", async function (...args) {
    if (this.collectionName === "archive_discoveries" && args[0].source_item_id === "delayed") {
      waiting();
      await resume;
    }
    return originalInsert.apply(this, args);
  });
  const delayed = createArchiveDiscovery(db, "player", "art", "delayed", ["standard"], null);
  await paused;
  try {
    await Promise.all(Array.from({ length: 30 }, (_, i) =>
      createArchiveDiscovery(db, "player", "art", `item-${i}`, ["foil"], null)));
  } finally {
    release();
  }
  await delayed;
  const records = await db.collection<ArchiveDiscovery>("archive_discoveries")
    .find({ owner: "player" }).sort({ sequence: -1 }).toArray();
  assert.deepEqual(records.map(record => record.sequence), Array.from({ length: 20 }, (_, i) => 31 - i));
  assert.ok(records.every(record => record.source_item_id !== "delayed"));
  const snapshot = await getArchiveDiscoveries(db, "player");
  assert.deepEqual(snapshot.recent.map(record => record.id), records.slice(0, 12).map(record => record._id));
  assert.deepEqual(snapshot.unacknowledgedItemIds, records.map(record => record.source_item_id));
});

test("active configuration changes bound stored discoveries, acknowledgement and indicators without resurrecting evicted records", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("configured-retention");
  await db.collection("artworks").insertOne({ _id: "art", title: "Work", rarity: "common" });
  await db.collection("metadata").insertOne({
    _id: "gameplay-settings", gameplay: { configs: {
      actual: { archive_discovery_limit: 3 }, debug: { archive_discovery_limit: 2 },
    } },
  });
  for (let i = 0; i < 5; i += 1) {
    await createArchiveDiscovery(db, "player", "art", `item-${i}`, ["standard"], null);
  }
  let snapshot = await getArchiveDiscoveries(db, "player");
  assert.deepEqual(snapshot.unacknowledgedItemIds, ["item-4", "item-3", "item-2"]);
  const oldReceipt = snapshot.latestId!;
  await acknowledgeArchiveDiscoveries(db, "player", oldReceipt);
  await createArchiveDiscovery(db, "player", "art", "item-5", ["foil"], null);
  assert.deepEqual((await getArchiveDiscoveries(db, "player")).unacknowledgedItemIds, ["item-5"]);
  await db.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
    $set: { "gameplay.configs.actual.archive_discovery_limit": 1 },
  });
  snapshot = await getArchiveDiscoveries(db, "player");
  assert.deepEqual(snapshot.unacknowledgedItemIds, ["item-5"]);
  assert.equal(await db.collection("archive_discoveries").countDocuments({ owner: "player" }), 1);
  assert.equal((await acknowledgeArchiveDiscoveries(db, "player", oldReceipt)).unread, true,
    "an evicted receipt cannot acknowledge newer discoveries");
  await db.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
    $set: { "gameplay.configs.actual.archive_discovery_limit": 4 },
  });
  await createArchiveDiscovery(db, "player", "art", "item-6", ["mint"], null);
  await createArchiveDiscovery(db, "player", "art", "item-7", ["vintage"], null);
  assert.deepEqual((await getArchiveDiscoveries(db, "player")).unacknowledgedItemIds, ["item-7", "item-6", "item-5"]);
  await db.collection("metadata").updateOne({ _id: "gameplay-settings" }, { $set: { "gameplay.debug_enabled": true } });
  snapshot = await getArchiveDiscoveries(db, "player");
  assert.deepEqual(snapshot.unacknowledgedItemIds, ["item-7", "item-6"]);
  assert.equal(await db.collection("archive_discoveries").countDocuments({ owner: "player" }), 2);
  assert.equal((await acknowledgeArchiveDiscoveries(db, "player", snapshot.latestId!)).unread, false);
});

test("retention migration removes legacy TTL and expiry fields, trims each player and preserves compact progress and sequence counters", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  }).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("retention-migration");
  const timestamp = new Date(0).toISOString();
  await db.collection("archive_discoveries").createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
  await db.collection("archive_discoveries").createIndex({ owner: 1, acknowledged: 1, expires_at: 1 });
  await db.collection("archive_discoveries").createIndex({ owner: 1, sequence: -1 });
  await db.collection("metadata").insertMany([
    { _id: "gameplay-settings", gameplay: { configs: { actual: { archive_discovery_limit: 20 } } } },
    ...["legacy-archive-value-payout-v1", "automatic-authenticated-archives-v1",
      "seen-thumbnail-archive-provenance-v1", "compact-variant-archives-v1"]
      .map(_id => ({ _id, completed_at: timestamp })),
    ...["first", "second"].map(owner => ({ _id: `archive-discovery-sequence:${owner}`, sequence: 25 })),
  ]);
  for (const owner of ["first", "second"]) {
    await db.collection("archive_discoveries").insertMany(Array.from({ length: 25 }, (_, i) => ({
      _id: `${owner}-${i}`, owner, artwork_id: "art", source_item_id: `${owner}-item-${i}`,
      title: "Work", rarity: "common", modifiers: ["standard"], art_style: null,
      discovered_at: timestamp, sequence: i + 1, acknowledged: i % 2 === 0,
      expires_at: new Date(Date.now() + 60_000),
    })));
  }
  await db.collection("player_artwork_archives").insertOne({
    _id: "first:art", owner: "first", artwork_id: "art",
    modifiers: ["standard", "foil"], art_styles: ["arcade"], created_at: timestamp, updated_at: timestamp,
  });
  const progress = await db.collection("player_artwork_archives").find({}).toArray();
  await migrateArchiveStorage(db);
  for (const owner of ["first", "second"]) {
    assert.equal(await db.collection("archive_discoveries").countDocuments({ owner }), 20);
    assert.equal((await getArchiveDiscoveries(db, owner)).recent.length, 12, "old discovery timestamps remain valid while the list stays compact");
    assert.equal((await db.collection("metadata").findOne({ _id: `archive-discovery-sequence:${owner}` }))!.sequence, 25);
  }
  assert.equal(await db.collection("archive_discoveries").countDocuments({ expires_at: { $exists: true } }), 0);
  const indexes = await db.collection("archive_discoveries").indexes();
  assert.ok(indexes.every(index => index.expireAfterSeconds === undefined));
  assert.ok(indexes.some(index => index.key.owner === 1 && index.key.sequence === -1 && index.key._id === -1));
  const retained = await db.collection("archive_discoveries").find({}).sort({ _id: 1 }).toArray();
  await migrateArchiveStorage(db);
  assert.deepEqual(await db.collection("archive_discoveries").find({}).sort({ _id: 1 }).toArray(), retained);
  assert.deepEqual(await db.collection("player_artwork_archives").find({}).toArray(), progress);
});

test("notification write failures cannot lose archive progress or create permanent item receipts", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("discovery-notification-failure");
  await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
  const [base] = await generateDailyDrop(db, "player", 0, { itemCount: 1, generationMap });
  const item = { ...base, archive_seen_at: new Date().toISOString() };
  const originalInsert = Collection.prototype.insertOne;
  const failure = t.mock.method(Collection.prototype, "insertOne", function (...args) {
    if (this.collectionName === "archive_discoveries") throw new Error("temporary log failure");
    return originalInsert.apply(this, args);
  });
  const log = t.mock.method(console, "error", () => {});
  assert.equal(await registerCollectedItem(db, item), true);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(await registerCollectedItem(db, { ...item, _id: "known-copy" }), false,
    "a pending message cannot block disposal of already-known variants");
  const saved = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
  assert.deepEqual(saved?.pending_discovery?.modifiers, ["standard"]);
  const pendingId = saved!.pending_discovery!._id;
  await db.collection("items").deleteOne({ _id: item._id });
  failure.mock.restore();
  const recovered = await getArchiveDiscoveries(db, "player");
  assert.equal(recovered.recent.length, 1, "message delivery survives disposal of the physical item");
  assert.equal(recovered.latestId, pendingId);
  await acknowledgeArchiveDiscoveries(db, "player", pendingId);
  assert.equal(await registerCollectedItem(db, item), false);
  assert.equal((await getArchiveDiscoveries(db, "player")).unread, false);
  const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
  assert.deepEqual(archive?.modifiers, ["standard"]);
  assert.equal("pending_discoveries" in archive!, false);
  assert.equal("entries" in archive!, false);
  assert.equal("pending_discovery" in archive!, false);
});

test("lost discovery confirmations and cleanup failures retain one message without losing new variants", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const stage of ["archive", "message", "cleanup"] as const) {
    await t.test(stage, async t => {
      const db = client.db(`discovery-recovery-${stage}`);
      await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
      const [generated] = await generateDailyDrop(db, "player", 0, { itemCount: 1, generationMap });
      const item = { ...generated, archive_seen_at: new Date().toISOString() };
      const originalUpdate = Collection.prototype.updateOne;
      const originalInsert = Collection.prototype.insertOne;
      const updateFailure = t.mock.method(Collection.prototype, "updateOne", async function (...args) {
        if (this.collectionName === "player_artwork_archives") {
          if (stage === "archive" && args[1].$set?.pending_discovery) {
            await originalUpdate.apply(this, args);
            throw new Error("archive confirmation lost");
          }
          if (stage === "cleanup" && args[1].$unset?.pending_discovery === "") throw new Error("cleanup unavailable");
        }
        return originalUpdate.apply(this, args);
      });
      const insertFailure = t.mock.method(Collection.prototype, "insertOne", async function (...args) {
        const result = await originalInsert.apply(this, args);
        if (stage === "message" && this.collectionName === "archive_discoveries") throw new Error("message confirmation lost");
        return result;
      });
      t.mock.method(console, "error", () => {});
      if (stage === "archive") await assert.rejects(registerCollectedItem(db, item), /confirmation lost/);
      else assert.equal(await registerCollectedItem(db, item), true);
      const pending = (await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" }))!.pending_discovery!;
      assert.ok(pending);
      if (stage === "cleanup") {
        await acknowledgeArchiveDiscoveries(db, "player", pending._id);
        const next = {
          ...item, _id: "foil", archive_acquisition: { modifiers: ["standard", "foil"], art_style: "museum" },
        } as GameItem;
        await assert.rejects(registerCollectedItem(db, next), /cleanup unavailable/,
          "unfinished delivery cannot be overwritten by another variant");
      }
      updateFailure.mock.restore();
      insertFailure.mock.restore();
      await Promise.all([registerPendingArchiveItems(db, "player"), getArchiveDiscoveries(db, "player")]);
      assert.equal(await registerCollectedItem(db, item), false);
      const recovered = await getArchiveDiscoveries(db, "player");
      assert.equal(recovered.recent.length, 1);
      assert.equal(recovered.latestId, pending._id);
      assert.equal(recovered.recent[0].discoveredAt, pending.discovered_at);
      if (stage === "cleanup") assert.equal(recovered.unread, false, "retry cannot unacknowledge a delivered message");
      assert.equal((await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" }))!.pending_discovery, undefined);
    });
  }
});

test("retrying an evicted discovery after a retention increase cannot resurrect its notification", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("evicted-recovery");
  await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
  await db.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
    $set: { "gameplay.configs.actual.archive_discovery_limit": 20 },
  }, { upsert: true });
  const [base] = await generateDailyDrop(db, "player", 0, { itemCount: 1, generationMap });
  const original = Collection.prototype.updateOne;
  const failure = t.mock.method(Collection.prototype, "updateOne", function (...args) {
    if (this.collectionName === "player_artwork_archives" && args[1].$unset?.pending_discovery === "") throw new Error("cleanup unavailable");
    return original.apply(this, args);
  });
  t.mock.method(console, "error", () => {});
  await registerCollectedItem(db, { ...base, archive_seen_at: new Date().toISOString() });
  const archive = (await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" }))!;
  for (let i = 0; i < 20; i++) await createArchiveDiscovery(db, "player", base.artwork_id, `later-${i}`, ["foil"], null);
  assert.equal(await db.collection("archive_discoveries").countDocuments({ _id: archive.pending_discovery!._id }), 0);
  await db.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
    $set: { "gameplay.configs.actual.archive_discovery_limit": 30 },
  }, { upsert: true });
  failure.mock.restore();
  const snapshot = await getArchiveDiscoveries(db, "player");
  assert.equal(snapshot.recent.length, 12);
  assert.equal(snapshot.unacknowledgedItemIds.length, 20);
  assert.ok(snapshot.recent.every(record => record.id !== archive.pending_discovery!._id));
});

test("discovery logs retain only newly unlocked properties, including Vintage and original styles", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("discovery-property-deltas");
  await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
  const [base] = await generateDailyDrop(db, "player", 0, { itemCount: 1, generationMap });
  function variant(id: string, modifiers: ArchiveAcquisition["modifiers"], style = "museum") {
    return {
      ...base, _id: id, archive_seen_at: new Date().toISOString(),
      archive_acquisition: { modifiers, art_style: style },
    };
  }
  await registerCollectedItem(db, variant("standard", ["standard"]));
  const foil = variant("foil", ["standard", "foil"]);
  await registerCollectedItem(db, foil);
  await registerCollectedItem(db, variant("seasonal", ["standard", "seasonal"]));
  let state = await getArchiveDiscoveries(db, "player");
  await acknowledgeArchiveDiscoveries(db, "player", state.latestId!);
  await registerCollectedItem(db, variant("known-combination", ["standard", "foil", "seasonal"]));
  state = await getArchiveDiscoveries(db, "player");
  assert.equal(state.recent.length, 3);
  assert.equal(state.unread, false);
  await registerCollectedItem(db, variant("new-style", ["standard", "foil"], "arcade"));
  state = await getArchiveDiscoveries(db, "player");
  assert.deepEqual(state.recent[0].modifiers, []);
  assert.equal(state.recent[0].artStyle, "arcade");
  await registerCollectedItem(db, {
    ...foil, vintage: true, card_renderer: "zine", ...getVintageArchiveUpdate(foil),
  });
  state = await getArchiveDiscoveries(db, "player");
  assert.deepEqual(state.recent[0].modifiers, ["vintage"]);
  assert.equal(state.recent[0].artStyle, null);
  const record = await db.collection<ArchiveDiscovery>("archive_discoveries").findOne({ _id: state.latestId! });
  assert.equal(record?.source_item_id, "foil");
  assert.equal("entry" in record!, false, "even temporary notifications store deltas, not full item snapshots");
});

test("discovery migration records provenance without registering unseen offers or crediting later owners", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("discovery-migration");
  await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
  await db.collection("players").insertOne({ _id: "buyer" });
  const [offer, lot, traded] = await generateDailyDrop(db, "player", 0, { itemCount: 3, generationMap });
  await db.collection<GameItem>("items").updateMany({}, {
    $unset: { archive_discovery_owner: "", archive_acquisition: "", archive_registration_pending: "" },
  });
  await db.collection<GameItem>("items").updateOne({ _id: lot._id }, {
    $set: { owner: "system:auction-house", status: "auctioned", "transaction_history.0.to_owner": "system:auction-house" },
  });
  await db.collection<GameItem>("items").updateOne({ _id: traded._id }, { $set: { owner: "buyer", status: "claimed" } });
  const unknownRecipient = {
    ...offer, _id: "unknown-recipient", owner: "buyer", status: "claimed" as const,
    transaction_history: [], authenticity: { ...offer.authenticity, original_owner: "" },
  };
  delete unknownRecipient.archive_discovery_owner;
  delete unknownRecipient.archive_acquisition;
  await db.collection<GameItem>("items").insertOne(unknownRecipient);
  await db.collection("auctions").insertOne({
    item_id: lot._id, seller_id: null, viewer: "player", expiration: new Date(Date.now() + 60_000).toISOString(),
  });
  await migrateDropDiscoveries(db);
  assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
  assert.equal((await getArchiveDiscoveries(db, "player")).unread, false);
  assert.equal((await db.collection<GameItem>("items").findOne({ _id: traded._id }))?.archive_discovery_owner, "player");
  assert.equal((await db.collection<GameItem>("items").findOne({ _id: unknownRecipient._id }))?.archive_discovery_owner, null);
  assert.deepEqual(new Set(await registerSeenArchiveItems(db, "player", [offer._id, lot._id, traded._id])),
    new Set([offer._id, lot._id]));
  const archives = await db.collection("player_artwork_archives").find({}).toArray();
  assert.ok(archives.every((archive) => !("entries" in archive)));
  assert.equal(await db.collection("player_artwork_archives").countDocuments({ owner: "buyer" }), 0);
  await migrateDropDiscoveries(db);
  assert.deepEqual(await db.collection("player_artwork_archives").find({}).toArray(), archives);
});

test("compact migration preserves progress and valid notifications while removing every permanent item reference", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  }).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("compact-migration");
  const timestamp = new Date().toISOString();
  const entry = (id: string, modifiers: ArchiveAcquisition["modifiers"]) => ({
    source_item_id: id, modifiers, art_style: "museum", archived_at: timestamp,
  });
  const first = entry("first", ["standard"]);
  const second = entry("second", ["standard", "vintage"]);
  const firstVintage = entry("first", ["standard", "vintage"]);
  await db.collection("artworks").insertOne({ _id: "art", title: "Work", rarity: "common" });
  await db.collection("player_artwork_archives").insertMany([
    {
      _id: "player:art", owner: "player", artwork_id: "art", created_at: timestamp, updated_at: timestamp,
      entries: [firstVintage, second, { ...entry("third", ["foil"]), art_style: "retired-style" }],
      pending_discoveries: [
        { id: "pending-foil", entry: entry("third", ["standard", "foil"]), discovered_at: timestamp, new_modifiers: ["foil"], new_art_style: null },
        { id: "old-pending", entry: first, discovered_at: new Date(0).toISOString(), new_modifiers: ["standard"] },
      ],
    },
    {
      _id: "player:compact", owner: "player", artwork_id: "compact", created_at: timestamp, updated_at: timestamp,
      modifiers: ["standard", "mint"], art_styles: ["arcade"],
    },
    {
      _id: "player:missing", owner: "player", artwork_id: "missing", created_at: timestamp, updated_at: timestamp,
      entries: [{ ...entry("missing-item", ["foil"]), art_style: "arcade" }],
      pending_discoveries: [{ id: "missing-artwork", entry: first, discovered_at: timestamp }],
    },
  ]);
  await db.collection("metadata").insertOne({ _id: "archive-discovery-sequence:player", sequence: 3 });
  await db.collection("archive_discoveries").insertMany([
    { _id: "second-log", sequence: 1, entry: second, seen: true },
    { _id: "first-log", sequence: 2, entry: first, seen: false },
    { _id: "vintage-log", sequence: 3, entry: firstVintage, seen: false },
  ].map(log => ({
    ...log, owner: "player", artwork_id: "art", title: "Work", rarity: "common",
    discovered_at: timestamp, expires_at: new Date(Date.now() + 60_000),
  })));
  await migrateCompactArchives(db);
  const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: "player:art" });
  assert.deepEqual(archive?.modifiers, ["standard", "foil", "vintage"]);
  assert.deepEqual(archive?.art_styles, ["retired-style"]);
  assert.equal(archive?.created_at, timestamp);
  assert.equal(archive?.updated_at, timestamp);
  assert.equal("entries" in archive!, false);
  assert.equal("pending_discoveries" in archive!, false);
  assert.doesNotMatch(JSON.stringify(archive), /first|second|third|source_item_id|archived_at/);
  const missing = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: "player:missing" });
  assert.deepEqual(missing?.modifiers, ["standard", "foil"]);
  assert.deepEqual(missing?.art_styles, ["arcade"]);
  assert.equal("pending_discoveries" in missing!, false, "undeliverable notifications must not retain item metadata");
  const snapshot = await getArchiveDiscoveries(db, "player");
  assert.deepEqual(snapshot.recent.find(log => log.id === "second-log")?.modifiers, ["vintage"]);
  assert.equal(snapshot.recent.find(log => log.id === "second-log")?.acknowledged, true);
  assert.deepEqual(new Set(snapshot.unacknowledgedItemIds), new Set(["first", "third"]));
  assert.deepEqual(snapshot.recent.find(log => log.id === "first-log")?.modifiers, ["standard"]);
  assert.ok(!snapshot.recent.some(log => log.id === "vintage-log"));
  assert.ok(snapshot.recent.some(log => log.id === "old-pending"), "legacy notifications are no longer discarded by age");
  const migrated = await db.collection("player_artwork_archives").find({}).toArray();
  await migrateCompactArchives(db);
  assert.deepEqual(await db.collection("player_artwork_archives").find({}).toArray(), migrated);
  assert.deepEqual(await getArchiveDiscoveries(db, "player"), snapshot);
});

test("seen registration rejects hidden, expired and other players' offers and does not repeat acknowledged discoveries", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("seen-eligibility");
  await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
  const generated = await generateDailyDrop(db, "player", 0, { itemCount: 6, generationMap });
  const [inventory, hidden, expired, otherDrop, transferred, pending] = generated;
  await db.collection<GameItem>("items").updateOne({ _id: inventory._id }, { $set: { status: "claimed" } });
  await db.collection<GameItem>("items").updateOne({ _id: hidden._id }, {
    $set: { revealed: false, drop_chance_coefficient: 1e-12 },
  });
  await db.collection<GameItem>("items").updateOne({ _id: expired._id }, { $set: { expires_at: new Date(0).toISOString() } });
  await db.collection<GameItem>("items").updateOne({ _id: otherDrop._id }, { $set: { archive_discovery_owner: "other-player" } });
  await db.collection<GameItem>("items").updateOne({ _id: transferred._id }, { $set: { owner: "other-player" } });
  await db.collection<GameItem>("items").updateOne({ _id: pending._id }, { $set: { status: "bulk_sale_pending" } });
  assert.deepEqual(await registerSeenArchiveItems(db, "player", generated.map((item) => item._id)), [inventory._id]);
  assert.equal((await db.collection<GameItem>("items").findOne({ _id: hidden._id }))?.archive_seen_at, undefined);
  assert.equal((await db.collection<GameItem>("items").findOne({ _id: transferred._id }))?.archive_seen_at, undefined);
  const seenAt = (await db.collection<GameItem>("items").findOne({ _id: inventory._id }))!.archive_seen_at;
  const first = await getArchiveDiscoveries(db, "player");
  await acknowledgeArchiveDiscoveries(db, "player", first.latestId!);
  const originalUpdate = Collection.prototype.findOneAndUpdate;
  const writes: string[] = [];
  const repeatedWrites = t.mock.method(Collection.prototype, "findOneAndUpdate", function (...args) {
    if (this.collectionName === "items" || this.collectionName === "player_artwork_archives") {
      writes.push(this.collectionName);
    }
    return originalUpdate.apply(this, args);
  });
  await registerSeenArchiveItems(db, "player", [inventory._id], new Date(Date.now() + 1_000));
  assert.deepEqual(writes, [], "already registered thumbnails do not rewrite item or archive records on each visit");
  repeatedWrites.mock.restore();
  assert.equal((await db.collection<GameItem>("items").findOne({ _id: inventory._id }))?.archive_seen_at, seenAt);
  assert.equal((await getArchiveDiscoveries(db, "player")).unread, false);
  await db.collection<GameItem>("items").updateOne({ _id: hidden._id }, { $set: { revealed: true } });
  assert.deepEqual(await registerSeenArchiveItems(db, "player", [hidden._id]), [hidden._id]);
});

test("seeing a thumbnail again retries unfinished archive registration without resetting its seen timestamp", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("seen-registration-retry");
  await setupTestDb(db, "player", STARTING_INVENTORY_TEST_OPTIONS);
  const [item] = await generateDailyDrop(db, "player", 0, { itemCount: 1, generationMap });
  const originalUpdate = Collection.prototype.updateOne;
  const failure = t.mock.method(Collection.prototype, "updateOne", function (...args) {
    if (this.collectionName === "player_artwork_archives") throw new Error("temporary archive failure");
    return originalUpdate.apply(this, args);
  });
  await assert.rejects(registerSeenArchiveItems(db, "player", [item._id]), /temporary archive failure/);
  failure.mock.restore();
  const pending = (await db.collection<GameItem>("items").findOne({ _id: item._id }))!;
  assert.ok(pending.archive_seen_at);
  assert.equal(pending.archive_registration_pending, true);
  assert.deepEqual(await registerSeenArchiveItems(db, "player", [item._id]), [item._id]);
  const registered = (await db.collection<GameItem>("items").findOne({ _id: item._id }))!;
  assert.equal(registered.archive_seen_at, pending.archive_seen_at);
  assert.equal(registered.archive_registration_pending, false);
  assert.equal((await getArchiveDiscoveries(db, "player")).recent.length, 1);
});
