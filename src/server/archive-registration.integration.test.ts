import assert from "node:assert/strict";
import test from "node:test";
import { Collection, MongoClient, MongoServerError, ServerApiVersion } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

import { getArchiveAcquisitionUpdate, getArchiveRecordArtStyles, getArchiveRecordModifiers, getVintageArchiveUpdate, type PlayerArtworkArchive } from "./archive-gameplay.ts";
import { registerCollectedItem, registerPendingArchiveItems } from "./archive-registration.ts";
import { ensureArchiveStorage, migrateArchiveStorage, migrateLegacyArchiveCompensation } from "./archive-storage.ts";
import {
  migrateAutomaticArchives as runProductionArchiveMigration,
  migrateLegacyArchiveCompensation as runSeedArchiveCompensation,
} from "../../scripts/database-migrations.mjs";
import type { GameItem } from "./gameplay.ts";

function collected(overrides: Partial<GameItem> = {}): GameItem {
  const item = {
    _id: "item", artwork_id: "art", owner: "player", status: "claimed",
    archive_discovery_owner: "player",
    original: false, original_style: true, card_renderer: "arcade",
    mint: false, foil: true, unlocked: false, vintage: false, lottery: 0, seasonal: false,
    authenticity: { identified: true, forgery: false },
    date_received: "2026-12-10T12:00:00.000Z",
    archive_seen_at: "2026-12-10T12:00:00.000Z",
    date_created: "2026-12-10T11:00:00.000Z",
    ...overrides,
  } as GameItem;
  return { ...item, ...getArchiveAcquisitionUpdate(item) };
}

test("archive initialization migrates legacy records despite completed pre-hot-reload caches", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  const globals = global as typeof global & { artfunkelArchiveStoragePromise?: Promise<void> };
  const previous = global.artfunkelArchiveStorage;
  const previousPromise = globals.artfunkelArchiveStoragePromise;
  t.after(async () => {
    global.artfunkelArchiveStorage = previous;
    globals.artfunkelArchiveStoragePromise = previousPromise;
    await client.close();
    await server.stop();
  });
  for (const cache of ["legacy-singleton", "older-version"] as const) {
    const db = client.db(cache);
    const clients = new WeakMap([[client, new Map([[db.databaseName, Promise.resolve()]])]]);
    global.artfunkelArchiveStorage = cache === "older-version"
      ? { version: "older-archive-schema", clients } : undefined;
    globals.artfunkelArchiveStoragePromise = Promise.resolve();
    await db.collection("player_artwork_archives").insertOne({
      _id: "player:art", owner: "player", artwork_id: "art",
      entries: [{
        source_item_id: "disposed-item", modifiers: ["foil"], art_style: "arcade",
        archived_at: "2026-01-01T00:00:00.000Z",
      }],
    });
    await ensureArchiveStorage(db);
    const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ _id: "player:art" });
    assert.deepEqual(getArchiveRecordModifiers(archive!), ["standard", "foil"]);
    assert.deepEqual(getArchiveRecordArtStyles(archive!), ["arcade"]);
    assert.equal("entries" in archive!, false);
  }
});

test("archive initialization shares concurrent handles, initializes each database, and retries failures", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const originalFind = Collection.prototype.findOne;
  let initializations = 0;
  t.mock.method(Collection.prototype, "findOne", function (...args) {
    if (this.collectionName === "metadata" && args[0]?._id === "legacy-archive-value-payout-v1") initializations++;
    return originalFind.apply(this, args);
  });
  await Promise.all(Array.from({ length: 5 }, () => ensureArchiveStorage(client.db("shared-handles"))));
  assert.equal(initializations, 1, "handles for the same client/database share their migration");
  await ensureArchiveStorage(client.db("separate-database"));
  assert.equal(initializations, 2, "another database must not inherit the first database's completed promise");
  const originalUpdate = Collection.prototype.updateMany;
  const failure = t.mock.method(Collection.prototype, "updateMany", function (...args) {
    if (this.collectionName === "player_artwork_archives") throw new Error("archive migration unavailable");
    return originalUpdate.apply(this, args);
  });
  await assert.rejects(ensureArchiveStorage(client.db("retry-initialization")), /archive migration unavailable/);
  failure.mock.restore();
  await ensureArchiveStorage(client.db("retry-initialization"));
  assert.ok(await client.db("retry-initialization").collection("metadata").findOne({
    _id: "compact-variant-archives-v1", completed_at: { $exists: true },
  }));
});

test("snapshot compaction removes only duplicate acquisition metadata from items and saved copies, with retryable idempotent migration", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  }).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("compact-acquisitions");
  const timestamp = "2026-09-02T00:00:00.000Z";
  await db.collection("metadata").insertMany([
    ...["legacy-archive-value-payout-v1", "automatic-authenticated-archives-v1",
      "seen-thumbnail-archive-provenance-v1", "compact-variant-archives-v1", "bounded-archive-discoveries-v1"]
      .map(_id => ({ _id, completed_at: timestamp })),
    { _id: "archive-discovery-sequence:player", sequence: 3 },
  ]);
  const acquisition = { modifiers: ["standard", "foil"], art_style: "arcade" };
  const legacy = collected({ foil: false, vintage: true, card_renderer: "zine", original_style: false });
  const expectedItems = [
    { ...legacy, archive_acquisition: acquisition, archive_registration_pending: false },
    { ...legacy, _id: "other", owner: "other", archive_discovery_owner: "other",
      archive_acquisition: acquisition, archive_seen_at: undefined, archive_registration_pending: true },
    { ...legacy, _id: "system", owner: "system:auction-house", archive_discovery_owner: null,
      archive_acquisition: acquisition },
    { ...legacy, _id: "compact", archive_acquisition: acquisition },
    { ...legacy, _id: "uncaptured", archive_acquisition: undefined },
  ];
  delete expectedItems[1].archive_seen_at;
  delete expectedItems[4].archive_acquisition;
  await db.collection("items").insertMany(expectedItems.map((item, index) => ({
    ...item,
    ...(index < 3 ? { archive_acquisition: {
      ...acquisition,
      ...(index !== 1 ? { source_item_id: item._id } : {}),
      ...(index !== 2 ? { archived_at: timestamp } : {}),
    } } : {}),
  })));
  const compactCopy = { ...expectedItems[0], archive_acquisition: acquisition };
  const legacyCopy = { ...compactCopy, archive_acquisition: {
    ...acquisition, source_item_id: legacy._id, archived_at: timestamp,
  } };
  for (const name of ["hall_of_fame", "hall_of_fame_submissions"]) {
    await db.collection(name).insertOne({ _id: "saved", item_snapshot: legacyCopy });
  }
  await db.collection("playthrough_snapshots").insertMany([
    { _id: "saved", selected_vintage_item: legacyCopy,
      gallery_snapshot: [legacyCopy, { _id: "no-acquisition" }] },
    { _id: "unrelated", gallery_snapshot: [] },
  ]);
  await db.collection("player_artwork_archives").insertOne({
    _id: "player:art", owner: "player", artwork_id: "art",
    modifiers: ["standard", "foil"], art_styles: ["arcade"], created_at: timestamp, updated_at: timestamp,
  });
  await db.collection("archive_discoveries").insertOne({
    _id: "notice", owner: "player", source_item_id: legacy._id, discovered_at: timestamp, sequence: 3,
  });
  const archives = await db.collection("player_artwork_archives").find().toArray();
  const discoveries = await db.collection("archive_discoveries").find().toArray();
  const originalUpdate = Collection.prototype.updateMany;
  const failure = t.mock.method(Collection.prototype, "updateMany", function (...args) {
    if (this.collectionName === "hall_of_fame") throw new Error("saved copy unavailable");
    return originalUpdate.apply(this, args);
  });
  await assert.rejects(migrateArchiveStorage(db), /saved copy unavailable/);
  assert.equal(await db.collection("metadata").findOne({ _id: "compact-acquisition-snapshots-v1" }), null);
  failure.mock.restore();
  await runProductionArchiveMigration(db);
  assert.deepEqual(await db.collection("items").find().toArray(), expectedItems);
  for (const name of ["hall_of_fame", "hall_of_fame_submissions"]) {
    assert.deepEqual(await db.collection(name).findOne({ _id: "saved" }), { _id: "saved", item_snapshot: compactCopy });
  }
  assert.deepEqual(await db.collection("playthrough_snapshots").findOne({ _id: "saved" }), {
    _id: "saved", selected_vintage_item: compactCopy,
    gallery_snapshot: [compactCopy, { _id: "no-acquisition" }],
  });
  assert.deepEqual(await db.collection("player_artwork_archives").find().toArray(), archives);
  assert.deepEqual(await db.collection("archive_discoveries").find().toArray(), discoveries,
    "notification source attribution and discovery time are not redundant and must remain");
  assert.equal((await db.collection("metadata").findOne({ _id: "archive-discovery-sequence:player" }))!.sequence, 3);
  const names = ["items", "hall_of_fame", "hall_of_fame_submissions", "playthrough_snapshots", "metadata"];
  const migrated = await Promise.all(names.map(name => db.collection(name).find().toArray()));
  await migrateArchiveStorage(db);
  assert.deepEqual(await Promise.all(names.map(name => db.collection(name).find().toArray())), migrated);
});

test("seen authenticated drops retain only unique properties for their original recipient, never item history", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("automatic-archive");
  const item = collected();
  await db.collection<GameItem>("items").insertOne(item);
  const results = await Promise.all(Array.from({ length: 5 }, () => registerCollectedItem(db, item)));
  assert.equal(results.filter(Boolean).length, 1);
  let archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
  assert.deepEqual(archive?.modifiers, ["standard", "foil"]);
  assert.deepEqual(archive?.art_styles, ["arcade"]);
  assert.deepEqual(Object.keys(archive!).sort(), [
    "_id", "art_styles", "artwork_id", "created_at", "modifiers", "owner", "updated_at",
  ]);
  await Promise.all(Array.from({ length: 25 }, (_, index) => registerCollectedItem(db, {
    ...item, _id: `duplicate-${index}`,
  })));
  assert.deepEqual(await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" }), archive,
    "duplicate items cannot grow the permanent archive or change its discovery timestamp");
  assert.equal((await db.collection<GameItem>("items").findOne({ _id: item._id }))?.status, "claimed");

  const traded = collected({ ...item, owner: "other", card_renderer: "zine", original_style: false });
  await db.collection<GameItem>("items").replaceOne({ _id: item._id }, traded);
  await registerCollectedItem(db, traded);
  const other = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "other" });
  assert.equal(other, null, "trading does not grant discovery credit");
  assert.deepEqual(traded.archive_acquisition, item.archive_acquisition, "trading cannot replace the generated snapshot");

  const returned = collected({ ...traded, owner: "player", vintage: true, ...getVintageArchiveUpdate(traded) });
  await db.collection<GameItem>("items").replaceOne({ _id: item._id }, returned);
  assert.equal(await registerCollectedItem(db, returned), true);
  archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
  assert.deepEqual(archive?.modifiers, ["standard", "foil", "vintage"]);
  assert.deepEqual(archive?.art_styles, ["arcade"], "reacquisition cannot add an applied style");
  await db.collection<GameItem>("items").deleteOne({ _id: item._id });
  assert.deepEqual(await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" }), archive);
});

test("Vintage registration preserves acquisition properties, defers authentication and never credits forgeries", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const [name, identified, forgery] of [
    ["genuine", true, false], ["unknown-genuine", false, false],
    ["known-forgery", true, true], ["unknown-forgery", false, true],
  ] as const) {
    await t.test(name, async () => {
      const db = client.db(`vintage-registration-${name}`);
      const item = collected({ authenticity: { identified, forgery } as GameItem["authenticity"] });
      await db.collection<GameItem>("items").insertOne(item);
      await registerCollectedItem(db, item);
      const converted = {
        ...item, card_renderer: "zine", original_style: false, vintage: true,
        ...getVintageArchiveUpdate(item),
      };
      await db.collection<GameItem>("items").replaceOne({ _id: item._id }, converted);
      await registerCollectedItem(db, item);
      assert.equal((await db.collection<GameItem>("items").findOne({ _id: item._id }))?.archive_registration_pending, true,
        "a stale acquisition registration cannot clear pending Vintage credit");
      await Promise.all([registerCollectedItem(db, converted), registerCollectedItem(db, converted)]);
      if (!identified) assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
      await db.collection<GameItem>("items").updateOne({ _id: item._id }, { $set: { "authenticity.identified": true } });
      await registerPendingArchiveItems(db, "player");
      const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
      if (forgery) {
        assert.equal(archive, null);
      } else {
        assert.deepEqual(archive?.modifiers, ["standard", "foil", "vintage"]);
        assert.deepEqual(archive?.art_styles, ["arcade"]);
        assert.equal((await db.collection<GameItem>("items").findOne({ _id: item._id }))?.archive_registration_pending, false);
      }
    });
  }
});

test("deferred authentication uses the acquisition snapshot and excludes forgeries, offers and Originals", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("pending-authentication");
  for (const [id, overrides] of [
    ["unknown", { authenticity: { identified: false, forgery: false } }],
    ["hidden-forgery", { authenticity: { identified: false, forgery: true } }],
    ["known-forgery", { authenticity: { identified: true, forgery: true } }],
    ["offer", { status: "unclaimed", archive_seen_at: undefined }],
    ["dealer", { status: "for_sale", archive_seen_at: undefined }],
    ["no-provenance", { archive_discovery_owner: undefined }],
    ["original", { original: true }],
  ] as const) {
    const item = collected({ _id: id, ...overrides } as Partial<GameItem>);
    await db.collection<GameItem>("items").insertOne(item);
    assert.equal(await registerCollectedItem(db, item), false);
  }
  assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
  await db.collection<GameItem>("items").updateOne({ _id: "unknown" }, {
    $set: { "authenticity.identified": true, card_renderer: "zine", original_style: false, vintage: true },
  });

  await registerPendingArchiveItems(db, "player");
  const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
  assert.deepEqual(archive?.art_styles, ["arcade"], "authentication registers the style actually acquired, not an applied replacement");
  assert.deepEqual(archive?.modifiers, ["standard", "foil"]);
  await registerPendingArchiveItems(db, "player");
  assert.deepEqual(await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" }), archive);
});

test("pending Vintage credit waits for the era commit but recovers after reservation cleanup fails", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("archive-era-commit");
  await db.collection<{ _id: string }>("players").insertOne({
    _id: "player", profile: { vintage_operation: { token: "era" } },
  });
  const generated = collected();
  const item = { ...generated, ...getVintageArchiveUpdate(generated), vintage: true, vintage_operation_token: "era" };
  await db.collection<GameItem>("items").insertOne(item);
  await registerPendingArchiveItems(db, "player");
  assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
  await db.collection<{ _id: string }>("players").updateOne({ _id: "player" }, { $unset: { "profile.vintage_operation": "" } });
  await registerPendingArchiveItems(db, "player");
  const archive = await db.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
  assert.deepEqual(archive?.modifiers, ["standard", "foil", "vintage"]);
});

test("strict API archive migration preserves old credit and backfills provenance without discovering unseen items", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  }).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  t.mock.method(Collection.prototype, "distinct", async () => {
    throw new MongoServerError({ message: "Provided apiStrict:true, but the command distinct is not in API Version 1.", code: 323 });
  });
  const db = client.db("archive-migration");
  await db.collection<{ _id: string }>("players").insertOne({ _id: "player" });
  const legacy = ["mint", "ordinary", "offer", "unknown", "system"].map(id => {
    const item = collected({
      _id: id, artwork_id: id, mint: id === "mint",
      owner: id === "system" ? "system:raffle" : "player",
      status: id === "offer" ? "unclaimed" : "claimed",
      authenticity: { identified: id !== "unknown", forgery: false } as GameItem["authenticity"],
      transaction_history: [{ type: "generation", from_owner: null, to_owner: id === "system" ? "system:raffle" : "player",
        occurred_at: "2026-12-10T11:00:00.000Z", source: "test" }],
    });
    delete item.original_style;
    delete item.archive_acquisition;
    delete item.archive_registration_pending;
    delete item.archive_discovery_owner;
    delete item.archive_seen_at;
    return item;
  });
  await db.collection<GameItem>("items").insertMany(legacy);
  await db.collection("player_artwork_archives").insertOne({
    _id: "player:historical", owner: "player", artwork_id: "historical", archived_count: 2, combined_value: 200,
    entries: [0, 1].map(() => ({
      source_item_id: "sacrificed", modifiers: ["foil"], art_style: "zine", value: 100,
      archived_at: "2026-01-01T00:00:00.000Z",
    })),
  });
  await migrateArchiveStorage(db);
  const archives = await db.collection<PlayerArtworkArchive>("player_artwork_archives").find({}).toArray();
  assert.equal(archives.length, 1);
  const migrated = await db.collection<GameItem>("items").find({}).toArray();
  assert.equal(migrated.find(item => item._id === "mint")?.archive_acquisition?.art_style, "arcade");
  assert.equal(migrated.find(item => item._id === "ordinary")?.archive_acquisition?.art_style, "museum");
  assert.equal(migrated.find(item => item._id === "mint")?.archive_discovery_owner, "player");
  assert.equal(migrated.find(item => item._id === "system")?.archive_discovery_owner, null);
  assert.deepEqual(archives.find(a => a.artwork_id === "historical")?.art_styles, ["zine"]);
  assert.deepEqual(archives.find(a => a.artwork_id === "historical")?.modifiers, ["standard", "foil"]);
  for (const archive of archives) {
    assert.equal("combined_value" in archive, false);
    assert.equal("archived_count" in archive, false);
    assert.equal("entries" in archive, false);
    assert.equal("pending_discoveries" in archive, false);
  }
  assert.equal(await db.collection("items").countDocuments(), 5, "migration never respawns consumed items or consumes owned ones");
  await migrateArchiveStorage(db);
  assert.equal(await db.collection("player_artwork_archives").countDocuments(), 1);
  assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.bank_balance, 200);

  const pending = (await db.collection<GameItem>("items").findOne({ _id: "unknown" }))!;
  await registerCollectedItem(db, pending);
  assert.equal(await db.collection("player_artwork_archives").countDocuments(), 1);
});

test("legacy archive compensation pays full historical value once before removing monetary fields and work counters", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  }).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const timestamp = "2026-01-01T00:00:00.000Z";
  const historical = (owner: string, id: string, value: number) => ({
    _id: `${owner}:${id}`, owner, artwork_id: id, archived_count: 1,
    created_at: timestamp, updated_at: timestamp,
    entries: [{ source_item_id: id, modifiers: ["standard"], art_style: "arcade", archived_at: timestamp, value }],
  });

  await t.test("production and seed migrations can race or rerun without duplicate payouts, including unmigrated consumed items", async () => {
    const db = client.db("legacy-archive-payout");
    await db.collection<{ _id: string }>("players").insertMany([
      { _id: "first", active: true, profile: { bank_balance: 50 } },
      { _id: "second", active: false, profile: { bank_balance: -20 } },
    ]);
    await db.collection("player_artwork_archives").insertMany([
      { ...historical("first", "art", 1000), combined_value: 1000 },
      historical("first", "other", 250),
      { ...historical("second", "art", 500), combined_value: 500 },
      { ...historical("missing-player", "art", 9999), combined_value: 9999 },
      {
        _id: "first:auto", owner: "first", artwork_id: "auto", archived_count: 1,
        entries: [{ source_item_id: "kept-item", modifiers: ["standard"], art_style: "museum", archived_at: timestamp }],
      },
    ]);
    await db.collection("items").insertMany([
      { ...collected({ _id: "legacy-new", owner: "first", artwork_id: "other" }), status: "archived", values: { actual: 100 } },
      { ...collected({ _id: "art", owner: "first" }), status: "archived", values: { actual: 1000 } },
    ]);
    await db.collection<{ _id: string }>("metadata").insertOne({
      _id: "automatic-authenticated-archives-v1", completed_at: timestamp,
    });
    await Promise.all([
      migrateArchiveStorage(db), runProductionArchiveMigration(db), runSeedArchiveCompensation(db),
    ]);
    assert.equal((await db.collection("players").findOne({ _id: "first" }))?.profile.bank_balance, 1400);
    assert.equal((await db.collection("players").findOne({ _id: "second" }))?.profile.bank_balance, 480);
    const archives = await db.collection<PlayerArtworkArchive>("player_artwork_archives").find({}).toArray();
    assert.deepEqual(archives.find(archive => archive._id === "first:art")?.modifiers, ["standard"]);
    assert.deepEqual(archives.find(archive => archive._id === "first:other")?.modifiers, ["standard", "foil"]);
    assert.equal(await db.collection("items").countDocuments(), 0);
    for (const archive of archives) {
      assert.equal("combined_value" in archive, false);
      assert.equal("archived_count" in archive, false);
      assert.equal("entries" in archive, false);
    }
    await runProductionArchiveMigration(db);
    await runSeedArchiveCompensation(db);
    assert.equal((await db.collection("players").findOne({ _id: "first" }))?.profile.bank_balance, 1400);
    assert.equal((await db.collection("players").findOne({ _id: "second" }))?.profile.bank_balance, 480);
  });

  await t.test("reaction cleanup failures retain the consumed item as a retryable migration source", async t => {
    const db = client.db("legacy-payout-retry-reactions");
    await db.collection<{ _id: string }>("players").insertOne({ _id: "player", profile: { bank_balance: 100 } });
    await db.collection("items").insertOne({
      ...collected(), status: "archived", values: { actual: 50 },
    });
    await db.collection("community_reactions").insertOne({ target_type: "item", target_id: "item" });
    const deleteMany = Collection.prototype.deleteMany;
    const failure = t.mock.method(Collection.prototype, "deleteMany", function (this: Collection, ...args: Parameters<Collection["deleteMany"]>) {
      if (this.collectionName === "community_reactions") throw new Error("Reaction cleanup unavailable");
      return deleteMany.apply(this, args);
    });
    await assert.rejects(migrateLegacyArchiveCompensation(db), /Reaction cleanup unavailable/);
    assert.equal(await db.collection("items").countDocuments(), 1);
    failure.mock.restore();
    await migrateLegacyArchiveCompensation(db);
    assert.equal(await db.collection("items").countDocuments(), 0);
    assert.equal(await db.collection("community_reactions").countDocuments(), 0);
    assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.bank_balance, 150);
  });

  for (const failure of ["credit", "cleanup"]) {
    await t.test(`retrying after a ${failure} failure preserves payouts without double credit`, async t => {
      const db = client.db(`legacy-payout-retry-${failure}`);
      await db.collection<{ _id: string }>("players").insertMany([
        { _id: "first", profile: { bank_balance: 100 } }, { _id: "second", profile: { bank_balance: 100 } },
      ]);
      await db.collection("player_artwork_archives").insertMany([
        { ...historical("first", "art", 50), combined_value: 50 },
        { ...historical("second", "art", 70), combined_value: 70 },
      ]);
      const original = Collection.prototype.updateOne;
      const injected = t.mock.method(Collection.prototype, "updateOne", function (
        this: Collection, ...args: Parameters<Collection["updateOne"]>
      ) {
        const update = args[1] as { $inc?: Record<string, number>; $unset?: Record<string, unknown> };
        if ((failure === "credit" && this.collectionName === "players" && args[0]._id === "second" && update.$inc?.["profile.bank_balance"]) ||
            (failure === "cleanup" && this.collectionName === "player_artwork_archives" && args[0]._id === "second:art" && update.$unset?.combined_value !== undefined)) {
          return Promise.reject(new Error(`Injected ${failure} failure`));
        }
        return original.apply(this, args);
      });
      await assert.rejects(migrateLegacyArchiveCompensation(db), new RegExp(`Injected ${failure} failure`));
      assert.equal((await db.collection("players").findOne({ _id: "first" }))?.profile.bank_balance, 150);
      assert.equal((await db.collection("players").findOne({ _id: "second" }))?.profile.bank_balance, failure === "credit" ? 100 : 170);
      assert.equal((await db.collection("player_artwork_archives").findOne({ _id: "second:art" }))?.combined_value, 70);
      injected.mock.restore();
      await migrateLegacyArchiveCompensation(db);
      await migrateLegacyArchiveCompensation(db);
      assert.equal((await db.collection("players").findOne({ _id: "first" }))?.profile.bank_balance, 150);
      assert.equal((await db.collection("players").findOne({ _id: "second" }))?.profile.bank_balance, 170);
      assert.equal(await db.collection("player_artwork_archives").countDocuments({ combined_value: { $exists: true } }), 0);
    });
  }
});
