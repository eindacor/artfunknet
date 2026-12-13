import type { Db, MongoClient } from "mongodb";

import { deleteCommunityReactions } from "./community-reaction-cleanup.ts";
import { ARCHIVE_CATEGORIES, createArchiveAcquisition, getArchiveAcquisitionUpdate, type ArchiveAcquisition, type ArchiveCategory, type PlayerArtworkArchive } from "./archive-gameplay.ts";
import type { Artwork, GameItem } from "./gameplay.ts";
import { ensureArchiveDiscoveryStorage, pruneArchiveDiscoveries, type ArchiveDiscovery } from "./archive-discoveries.ts";
import { ARCHIVE_BROWSE_INDEX } from "./archive-browse.ts";
import { getGameplaySettings } from "./game-settings.ts";
import { migrateArchiveLeaderboard } from "./archive-leaderboard.ts";

type LegacyArchivedItem = Omit<GameItem, "status"> & {
  status: "archived";
  time_archived?: string;
};

type LegacyArchiveEntry = ArchiveAcquisition & {
  source_item_id: string;
  archived_at: string;
};

type LegacyPendingDiscovery = {
  id: string;
  entry: LegacyArchiveEntry;
  discovered_at: string;
  new_modifiers?: ArchiveCategory[];
  new_art_style?: string | null;
};

type LegacyArchive = Omit<PlayerArtworkArchive, "modifiers" | "art_styles"> & {
  modifiers?: ArchiveCategory[];
  art_styles?: string[];
  entries: (LegacyArchiveEntry & { value?: number })[];
  combined_value?: number;
  pending_discoveries?: LegacyPendingDiscovery[];
};

type LegacyDiscovery = Omit<ArchiveDiscovery, "source_item_id" | "modifiers" | "art_style" | "acknowledged"> & {
  entry: LegacyArchiveEntry;
  new_modifiers?: ArchiveCategory[];
  new_art_style?: string | null;
  seen?: boolean;
  acknowledged?: boolean;
};

const COMPACT_ARCHIVE_MIGRATION_ID = "compact-variant-archives-v1";
const ARCHIVE_STORAGE_VERSION = `${COMPACT_ARCHIVE_MIGRATION_ID}:archive-browse-v1:bounded-discoveries-v1:compact-acquisition-snapshots-v1:pending-discovery-delivery-v1:archive-leaderboard-v1`;

type ArchiveStorageInitialization = {
  version: string;
  clients: WeakMap<MongoClient, Map<string, Promise<void>>>;
};

declare global {
  var artfunkelArchiveStorage: ArchiveStorageInitialization | undefined;
}

export async function ensureArchiveStorage(database: Db): Promise<void> {
  // Hot reload must not reuse initialization from an older archive schema.
  if (global.artfunkelArchiveStorage?.version !== ARCHIVE_STORAGE_VERSION) {
    global.artfunkelArchiveStorage = {
      version: ARCHIVE_STORAGE_VERSION,
      clients: new WeakMap(),
    };
  }
  const clients = global.artfunkelArchiveStorage.clients;
  let initializations = clients.get(database.client);
  if (!initializations) {
    initializations = new Map();
    clients.set(database.client, initializations);
  }
  const databaseName = database.databaseName;
  const pending = initializations.get(databaseName);
  if (pending) return pending;
  const initialization = migrateArchiveStorage(database);
  initializations.set(databaseName, initialization);
  void initialization.catch(() => {
    if (initializations.get(databaseName) === initialization) {
      initializations.delete(databaseName);
    }
  });
  return initialization;
}

export async function migrateDropDiscoveries(database: Db): Promise<void> {
  await ensureArchiveDiscoveryStorage(database);
  const metadata = database.collection<{ _id: string; completed_at?: string }>("metadata");
  const id = "seen-thumbnail-archive-provenance-v1";
  if (await metadata.findOne({ _id: id, completed_at: { $exists: true } })) return;
  const players = new Set((await database.collection<{ _id: string }>("players")
    .find({}, { projection: { _id: 1 } }).toArray()).map((player) => player._id));
  const auctions = await database.collection<{ _id: string; item_id: string; viewer: string }>("auctions")
    .find({ seller_id: null, viewer: { $ne: "public", $type: "string" } }, { projection: { item_id: 1, viewer: 1 } })
    .toArray();
  const auctionDiscoverers = new Map(auctions
    .filter((auction) => players.has(auction.viewer))
    .map((auction) => [auction.item_id, auction.viewer]));
  for await (const item of database.collection<GameItem>("items").find({
    archive_discovery_owner: { $exists: false },
  })) {
    const generatedFor = item.transaction_history?.find((transaction) => transaction.type === "generation")?.to_owner
      ?? item.authenticity?.original_owner;
    const discoverer = auctionDiscoverers.get(item._id)
      ?? (generatedFor && players.has(generatedFor) ? generatedFor : null);
    const update = {
      archive_discovery_owner: discoverer,
      ...(discoverer ? getArchiveAcquisitionUpdate(item) : {}),
    };
    await database.collection<GameItem>("items").updateOne(
      { _id: item._id, archive_discovery_owner: { $exists: false } },
      { $set: update },
    );
  }
  await metadata.updateOne({ _id: id }, { $set: { completed_at: new Date().toISOString() } }, { upsert: true });
}

export async function migrateLegacyArchiveCompensation(database: Db): Promise<void> {
  const migrationId = "legacy-archive-value-payout-v1";
  const metadata = database.collection<{ _id: string; completed_at?: string }>("metadata");
  if (await metadata.findOne({ _id: migrationId, completed_at: { $exists: true } })) return;
  const archives = database.collection<LegacyArchive>("player_artwork_archives");
  const archivedItems = database.collection<LegacyArchivedItem>("items")
    .find({ status: "archived" }).sort({ date_received: 1, _id: 1 });
  for await (const item of archivedItems) {
    const archivedAt = item.time_archived ?? item.date_received ?? item.date_created;
    const value = item.values?.actual ?? 0;
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid archived value for item ${item._id}.`);
    const entry = {
      ...createArchiveAcquisition({ ...item, original_style: true }),
      source_item_id: item._id,
      archived_at: archivedAt,
      value,
    };
    const archiveId = `${item.owner}:${item.artwork_id}`;
    const filter = { _id: archiveId, "entries.source_item_id": { $ne: item._id } };
    const update = [{
      $set: {
        owner: { $literal: item.owner },
        artwork_id: { $literal: item.artwork_id },
        created_at: { $ifNull: ["$created_at", { $literal: archivedAt }] },
        updated_at: { $literal: archivedAt },
        entries: { $concatArrays: [{ $ifNull: ["$entries", []] }, { $literal: [entry] }] },
        combined_value: { $add: [{ $ifNull: ["$combined_value", { $sum: "$entries.value" }] }, value] },
      },
    }];
    try {
      await archives.updateOne(filter, update, { upsert: true });
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== 11000) throw error;
      const retry = await archives.updateOne(filter, update);
      if (retry.matchedCount !== 1 && !await archives.findOne({ _id: archiveId, "entries.source_item_id": item._id })) throw error;
    }
    await deleteCommunityReactions(database, "item", [item._id]);
    await database.collection<LegacyArchivedItem>("items").deleteOne({ _id: item._id, status: "archived" });
  }

  const totals = new Map<string, number>();
  for await (const archive of archives.find({})) {
    const value = archive.combined_value ?? (archive.entries ?? []).reduce((sum, entry) => sum + (entry.value ?? 0), 0);
    const total = (totals.get(archive.owner) ?? 0) + value;
    if (!Number.isFinite(value) || value < 0 || !Number.isFinite(total)) throw new Error(`Invalid archived value for archive ${archive._id}.`);
    totals.set(archive.owner, total);
  }
  const receiptField = "migration_receipts.legacy_archive_value_payout";
  const players = database.collection<{
    _id: string;
    migration_receipts?: { legacy_archive_value_payout?: boolean };
  }>("players");
  for (const [owner, amount] of totals) {
    if (amount === 0) continue;
    const credited = await players.updateOne(
      { _id: owner, [receiptField]: { $ne: true } },
      { $inc: { "profile.bank_balance": amount }, $set: { [receiptField]: true } },
    );
    if (credited.matchedCount !== 1) {
      const player = await players.findOne({ _id: owner });
      if (player && !player.migration_receipts?.legacy_archive_value_payout) throw new Error(`Unable to compensate archived works for player ${owner}.`);
    }
  }

  for await (const initial of archives.find({})) {
    let archive: LegacyArchive | null = initial;
    while (archive?.entries) {
      const entries = [...new Map(archive.entries.map((entry) => [entry.source_item_id, {
        source_item_id: entry.source_item_id,
        modifiers: [...new Set(["standard" as const, ...entry.modifiers])],
        art_style: entry.art_style,
        archived_at: entry.archived_at,
      }])).values()];
      const filter = { _id: archive._id, entries: archive.entries };
      if (entries.length === 0) {
        await archives.deleteOne(filter);
      } else {
        const timestamps = entries.map((entry) => entry.archived_at).sort();
        const updated = await archives.updateOne(filter, {
          $set: { entries, created_at: timestamps[0], updated_at: timestamps.at(-1)! },
          $unset: { combined_value: "", archived_count: "" },
        });
        if (updated.matchedCount === 1) break;
      }
      archive = await archives.findOne({ _id: archive._id });
    }
  }
  await metadata.updateOne(
    { _id: migrationId }, { $set: { completed_at: new Date().toISOString() } }, { upsert: true },
  );
}

export async function migrateArchiveStorage(database: Db): Promise<void> {
  await database.collection("player_artwork_archives").createIndexes([ARCHIVE_BROWSE_INDEX]);
  await migrateLegacyArchiveCompensation(database);
  const migrationId = "automatic-authenticated-archives-v1";
  const metadata = database.collection<{ _id: string; completed_at?: string }>("metadata");
  if (await metadata.findOne({ _id: migrationId, completed_at: { $exists: true } })) {
    await migrateDropDiscoveries(database);
    await migrateCompactArchives(database);
    await migrateArchiveDiscoveryRetention(database);
    await migrateArchiveAcquisitions(database);
    await migrateArchiveLeaderboard(database);
    return;
  }
  const archives = database.collection<PlayerArtworkArchive>("player_artwork_archives");
  await archives.createIndex({ owner: 1, artwork_id: 1 }, { unique: true });
  await database.collection<GameItem>("items").dropIndex("owner_1_archive_slot_key_1")
    .catch((error: unknown) => {
      if (!error || typeof error !== "object" || !("code" in error) || ![26, 27].includes(Number(error.code))) throw error;
    });

  await database.collection<GameItem>("items").updateMany(
    { original_style: { $exists: false } },
    [{ $set: { original_style: { $eq: ["$mint", true] } } }],
  );
  await migrateDropDiscoveries(database);
  await migrateCompactArchives(database);
  await migrateArchiveDiscoveryRetention(database);
  await migrateArchiveAcquisitions(database);
  await migrateArchiveLeaderboard(database);
  await metadata.updateOne(
    { _id: migrationId }, { $set: { completed_at: new Date().toISOString() } }, { upsert: true },
  );
}

async function migrateArchiveAcquisitions(database: Db): Promise<void> {
  const metadata = database.collection<{ _id: string; completed_at?: string }>("metadata");
  const id = "compact-acquisition-snapshots-v1";
  if (await metadata.findOne({ _id: id, completed_at: { $exists: true } })) return;
  for (const [collection, path, updatePath = path] of [
    ["items", "archive_acquisition"],
    ["hall_of_fame", "item_snapshot.archive_acquisition"],
    ["hall_of_fame_submissions", "item_snapshot.archive_acquisition"],
    ["playthrough_snapshots", "selected_vintage_item.archive_acquisition"],
    ["playthrough_snapshots", "gallery_snapshot.archive_acquisition", "gallery_snapshot.$[].archive_acquisition"],
  ]) {
    await database.collection(collection).updateMany({
      $or: ["source_item_id", "archived_at"].map(field => ({ [`${path}.${field}`]: { $exists: true } })),
    }, { $unset: {
      [`${updatePath}.source_item_id`]: "",
      [`${updatePath}.archived_at`]: "",
    } });
  }
  await metadata.updateOne({ _id: id }, { $set: { completed_at: new Date().toISOString() } }, { upsert: true });
}

export async function migrateCompactArchives(database: Db): Promise<void> {
  const metadata = database.collection<{ _id: string; completed_at?: string }>("metadata");
  const id = COMPACT_ARCHIVE_MIGRATION_ID;
  if (await metadata.findOne({ _id: id, completed_at: { $exists: true } })) return;
  await migrateDiscoveryRecords(database);
  const entries = { $ifNull: ["$entries", []] };
  await database.collection("player_artwork_archives").updateMany({}, [
    { $set: {
      modifiers: { $filter: {
        input: [...ARCHIVE_CATEGORIES],
        as: "modifier",
        cond: { $in: ["$$modifier", { $setUnion: [
          { $ifNull: ["$modifiers", []] },
          { $cond: [{ $gt: [{ $size: entries }, 0] }, ["standard"], []] },
          { $reduce: { input: entries, initialValue: [], in: { $setUnion: ["$$value", "$$this.modifiers"] } } },
        ] }] },
      } },
      art_styles: { $setDifference: [
        { $setUnion: [
          { $ifNull: ["$art_styles", []] },
          { $map: { input: entries, as: "entry", in: "$$entry.art_style" } },
        ] },
        ["museum"],
      ] },
      created_at: { $ifNull: ["$created_at", { $min: "$entries.archived_at" }, new Date().toISOString()] },
      updated_at: { $ifNull: ["$updated_at", { $max: "$entries.archived_at" }, new Date().toISOString()] },
    } },
    { $unset: ["entries", "pending_discoveries", "combined_value", "archived_count"] },
  ]);
  for (const [collection, name] of [
    ["player_artwork_archives", "archive_pending_discoveries"],
    ["archive_discoveries", "owner_1_seen_1"],
  ]) {
    await database.collection(collection).dropIndex(name).catch((error: unknown) => {
      if (!error || typeof error !== "object" || !("code" in error) || ![26, 27].includes(Number(error.code))) throw error;
    });
  }
  await ensureArchiveDiscoveryStorage(database);
  await metadata.updateOne({ _id: id }, { $set: { completed_at: new Date().toISOString() } }, { upsert: true });
}

export async function migrateArchiveDiscoveryRetention(database: Db): Promise<void> {
  const metadata = database.collection<{ _id: string; completed_at?: string }>("metadata");
  const id = "bounded-archive-discoveries-v1";
  if (await metadata.findOne({ _id: id, completed_at: { $exists: true } })) return;
  await ensureArchiveDiscoveryStorage(database);
  await database.collection("archive_discoveries").updateMany(
    { expires_at: { $exists: true } }, { $unset: { expires_at: "" } },
  );
  const settings = await getGameplaySettings(database);
  await pruneArchiveDiscoveries(database, settings.active.archiveDiscoveryLimit);
  await metadata.updateOne({ _id: id }, { $set: { completed_at: new Date().toISOString() } }, { upsert: true });
}

async function migrateDiscoveryRecords(database: Db): Promise<void> {
  const collection = database.collection<LegacyDiscovery>("archive_discoveries");
  const pending = database.collection<LegacyArchive>("player_artwork_archives")
    .find({ "pending_discoveries.0": { $exists: true } });
  for await (const archive of pending) {
    const artwork = await database.collection<Artwork>("artworks").findOne(
      { _id: archive.artwork_id }, { projection: { title: 1, rarity: 1 } },
    );
    if (!artwork) continue;
    for (const discovery of archive.pending_discoveries!) {
      const counter = await database.collection<{ _id: string; sequence: number }>("metadata").findOneAndUpdate(
        { _id: `archive-discovery-sequence:${archive.owner}` },
        { $inc: { sequence: 1 } },
        { upsert: true, returnDocument: "after" },
      );
      await collection.updateOne({ _id: discovery.id }, { $setOnInsert: {
        owner: archive.owner, artwork_id: archive.artwork_id,
        title: artwork.title, rarity: artwork.rarity, entry: discovery.entry,
        discovered_at: discovery.discovered_at, sequence: counter!.sequence,
        seen: false,
        ...(discovery.new_modifiers ? {
          new_modifiers: discovery.new_modifiers, new_art_style: discovery.new_art_style ?? null,
        } : {}),
      } }, { upsert: true });
    }
  }

  const missing = await collection.find({
    entry: { $exists: true }, new_modifiers: { $exists: false },
  }).toArray();
  const pairs = new Map(missing.map((log) => [JSON.stringify([log.owner, log.artwork_id]), log]));
  for (const { owner, artwork_id: artworkId } of pairs.values()) {
    const [archive, logs] = await Promise.all([
      database.collection<LegacyArchive>("player_artwork_archives").findOne(
        { owner, artwork_id: artworkId }, { projection: { entries: 1 } },
      ),
      collection.find({ owner, artwork_id: artworkId, entry: { $exists: true } }).sort({ sequence: 1 }).toArray(),
    ]);
    const entries = archive?.entries ?? [];
    for (const discovery of missing.filter((log) => log.owner === owner && log.artwork_id === artworkId)) {
      const position = entries.findIndex((entry) => entry.source_item_id === discovery.entry.source_item_id);
      const extension = logs.some((log) => log.entry.source_item_id === discovery.entry.source_item_id &&
        log.sequence < discovery.sequence);
      const earlier = [
        ...entries.slice(0, Math.max(0, position)).map((entry) => {
          const history = logs.filter((log) => log.entry.source_item_id === entry.source_item_id);
          return history.filter((log) => log.sequence < discovery.sequence).at(-1)?.entry
            ?? history[0]?.entry ?? entry;
        }),
        ...logs.filter((log) => log.sequence < discovery.sequence &&
          (extension || log.entry.source_item_id === discovery.entry.source_item_id)).map((log) => log.entry),
      ];
      const modifiers = new Set(earlier.flatMap((entry) => entry.modifiers));
      if (earlier.length) modifiers.add("standard");
      const styles = new Set(earlier.map((entry) => entry.art_style));
      await collection.updateOne({ _id: discovery._id, new_modifiers: { $exists: false } }, {
        $set: {
          new_modifiers: discovery.entry.modifiers.filter((modifier) => !modifiers.has(modifier)),
          new_art_style: discovery.entry.art_style !== "museum" && !styles.has(discovery.entry.art_style)
            ? discovery.entry.art_style : null,
        },
      });
    }
  }
  await collection.updateMany({ entry: { $exists: true } }, [
    { $set: {
      source_item_id: "$entry.source_item_id",
      modifiers: { $ifNull: ["$new_modifiers", []] },
      art_style: { $ifNull: ["$new_art_style", null] },
      acknowledged: { $ifNull: ["$acknowledged", "$seen", false] },
    } },
    { $unset: ["entry", "seen", "new_modifiers", "new_art_style"] },
  ]);
  await database.collection<ArchiveDiscovery>("archive_discoveries").deleteMany({
    modifiers: { $size: 0 }, art_style: null,
  });
}
