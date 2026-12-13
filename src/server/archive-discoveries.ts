import { randomUUID } from "node:crypto";
import type { Db, Filter } from "mongodb";

import type { ArchiveCategory, PlayerArtworkArchive } from "./archive-gameplay.ts";
import type { Artwork, ArtworkRarity } from "./gameplay.ts";
import { getGameplaySettings } from "./game-settings.ts";
import { ARCHIVE_PENDING_INDEX, refreshArchiveVariantCount } from "./archive-leaderboard.ts";

export type ArchiveDiscoveryView = {
  id: string;
  sourceItemId: string;
  artworkId: string;
  title: string;
  rarity: ArtworkRarity;
  modifiers: ArchiveCategory[];
  artStyle: string | null;
  discoveredAt: string;
  acknowledged: boolean;
};

export type ArchiveDiscoverySnapshot = {
  recent: ArchiveDiscoveryView[];
  unacknowledgedItemIds: string[];
  unread: boolean;
  latestId: string | null;
};

export type ArchiveDiscovery = {
  _id: string;
  owner: string;
  artwork_id: string;
  source_item_id: string;
  title: string;
  rarity: ArtworkRarity;
  modifiers: ArchiveCategory[];
  art_style: string | null;
  discovered_at: string;
  sequence: number;
  acknowledged: boolean;
};

const DISCOVERY_ORDER = { sequence: -1, _id: -1 } as const;
const RECENT_DISCOVERY_DISPLAY_LIMIT = 12;

type DiscoveryCounter = {
  _id: string;
  sequence: number;
  pruned_through?: number;
  acknowledged_through?: number;
};

export async function ensureArchiveDiscoveryStorage(database: Db): Promise<void> {
  await Promise.all([
    "expires_at_1",
    "owner_1_acknowledged_1_expires_at_1",
    "owner_1_sequence_-1",
  ].map((name) => database.collection("archive_discoveries").dropIndex(name)
    .catch((error: unknown) => {
      if (!error || typeof error !== "object" || !("code" in error) || ![26, 27].includes(Number(error.code))) throw error;
    })));
  await Promise.all([
    database.collection("archive_discoveries").createIndex({ owner: 1, ...DISCOVERY_ORDER }),
    database.collection("player_artwork_archives").createIndexes([ARCHIVE_PENDING_INDEX]),
    database.collection("items").createIndex(
      { archive_discovery_owner: 1, archive_registration_pending: 1 },
    ),
  ]);
  await database.collection("player_artwork_archives").dropIndex("archive_pending_delivery")
    .catch((error: unknown) => {
      if (!error || typeof error !== "object" || !("code" in error) || ![26, 27].includes(Number(error.code))) throw error;
    });
}

export async function createArchiveDiscovery(
  database: Db,
  owner: string,
  artworkId: string,
  sourceItemId: string,
  modifiers: ArchiveCategory[],
  artStyle: string | null,
): Promise<void> {
  const discovery = await prepareArchiveDiscovery(database, owner, artworkId, sourceItemId, modifiers, artStyle);
  if (discovery) await saveArchiveDiscovery(database, discovery);
}

export async function prepareArchiveDiscovery(
  database: Db,
  owner: string,
  artworkId: string,
  sourceItemId: string,
  modifiers: ArchiveCategory[],
  artStyle: string | null,
): Promise<ArchiveDiscovery | null> {
  const artwork = await database.collection<Artwork>("artworks").findOne(
    { _id: artworkId }, { projection: { title: 1, rarity: 1 } },
  );
  if (!artwork) return null;
  const now = new Date();
  const counter = await database.collection<DiscoveryCounter>("metadata").findOneAndUpdate(
    { _id: `archive-discovery-sequence:${owner}` },
    { $inc: { sequence: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  return {
    _id: randomUUID(),
    owner,
    artwork_id: artworkId,
    source_item_id: sourceItemId,
    title: artwork.title,
    rarity: artwork.rarity,
    modifiers,
    art_style: artStyle,
    discovered_at: now.toISOString(),
    sequence: counter!.sequence,
    acknowledged: false,
  };
}

export async function saveArchiveDiscovery(database: Db, discovery: ArchiveDiscovery): Promise<void> {
  const collection = database.collection<ArchiveDiscovery>("archive_discoveries");
  const counters = database.collection<DiscoveryCounter>("metadata");
  const counterId = `archive-discovery-sequence:${discovery.owner}`;
  const counter = await counters.findOne({ _id: counterId });
  if (discovery.sequence > (counter?.pruned_through ?? 0)) {
    try {
      await collection.insertOne({
        ...discovery,
        acknowledged: discovery.acknowledged || discovery.sequence <= (counter?.acknowledged_through ?? 0),
      });
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== 11000) throw error;
    }
  }
  // Recheck after inserting: retention or acknowledgement can race a delayed delivery.
  const latest = await counters.findOne({ _id: counterId });
  const acknowledgedPending = await database.collection<PlayerArtworkArchive>("player_artwork_archives").findOne({
    _id: `${discovery.owner}:${discovery.artwork_id}`,
    "pending_discovery._id": discovery._id,
    "pending_discovery.acknowledged": true,
  }, { projection: { _id: 1 } });
  if (discovery.sequence <= (latest?.pruned_through ?? 0)) {
    await collection.deleteOne({ _id: discovery._id });
  } else if (discovery.acknowledged || acknowledgedPending || discovery.sequence <= (latest?.acknowledged_through ?? 0)) {
    await collection.updateOne({ _id: discovery._id }, { $set: { acknowledged: true } });
  }
  const settings = await getGameplaySettings(database);
  await pruneArchiveDiscoveries(database, settings.active.archiveDiscoveryLimit, discovery.owner);
}

export async function flushArchiveDiscovery(database: Db, archive: PlayerArtworkArchive): Promise<void> {
  try {
    await refreshArchiveVariantCount(database, archive);
  } catch (error) {
    console.error("Unable to update archive variant count", error);
  }
  if (!archive.pending_discovery) return;
  await saveArchiveDiscovery(database, archive.pending_discovery);
  await database.collection<PlayerArtworkArchive>("player_artwork_archives").updateOne(
    { _id: archive._id, "pending_discovery._id": archive.pending_discovery._id },
    { $unset: { pending_discovery: "" } },
  );
}

export async function recoverArchiveDiscoveries(database: Db, playerId: string): Promise<void> {
  for await (const archive of database.collection<PlayerArtworkArchive>("player_artwork_archives").find({
    owner: playerId,
    $or: [{ pending_discovery: { $exists: true } }, { archive_count_pending: { $exists: true } }],
  })) {
    try {
      await flushArchiveDiscovery(database, archive);
    } catch (error) {
      console.error("Unable to deliver pending archive discovery", error);
    }
  }
}

async function deleteOlderDiscoveries(
  database: Db,
  owner: string,
  boundary: Pick<ArchiveDiscovery, "_id" | "sequence">,
): Promise<void> {
  await database.collection<DiscoveryCounter>("metadata").updateOne(
    { _id: `archive-discovery-sequence:${owner}` },
    { $max: { pruned_through: boundary.sequence } },
    { upsert: true },
  );
  // A sequence boundary preserves newer concurrent inserts, including delayed writes.
  await database.collection<ArchiveDiscovery>("archive_discoveries").deleteMany({
    owner,
    $or: [
      { sequence: { $lt: boundary.sequence } },
      { sequence: boundary.sequence, _id: { $lte: boundary._id } },
    ],
  });
}

export async function pruneArchiveDiscoveries(
  database: Db,
  limit: number,
  playerId?: string,
): Promise<void> {
  const collection = database.collection<ArchiveDiscovery>("archive_discoveries");
  async function pruneOwner(owner: string) {
    const boundary = await collection.find({ owner }, { projection: { sequence: 1 } })
      .sort(DISCOVERY_ORDER).skip(limit).limit(1).next();
    if (boundary) await deleteOlderDiscoveries(database, owner, boundary);
  }
  if (playerId !== undefined) return pruneOwner(playerId);
  for await (const { _id } of collection.aggregate<{ _id: string }>([{ $group: { _id: "$owner" } }])) {
    await pruneOwner(_id);
  }
}

export async function getArchiveDiscoveries(
  database: Db,
  playerId: string,
): Promise<ArchiveDiscoverySnapshot> {
  await recoverArchiveDiscoveries(database, playerId);
  const collection = database.collection<ArchiveDiscovery>("archive_discoveries");
  const settings = await getGameplaySettings(database);
  const limit = settings.active.archiveDiscoveryLimit;
  const filter: Filter<ArchiveDiscovery> = {
    owner: playerId,
    $or: [{ "modifiers.0": { $exists: true } }, { art_style: { $type: "string" } }],
  };
  const counter = await database.collection<DiscoveryCounter>("metadata").findOne({
    _id: `archive-discovery-sequence:${playerId}`,
  });
  const prunedThrough = counter?.pruned_through ?? 0;
  const acknowledgedThrough = counter?.acknowledged_through ?? 0;
  const records = await collection.find(filter).sort(DISCOVERY_ORDER).limit(limit + 1).toArray();
  const retained = records.filter(record => record.sequence > prunedThrough).slice(0, limit)
    .map(record => ({ ...record, acknowledged: record.acknowledged || record.sequence <= acknowledgedThrough }));
  if (records.length > limit) await deleteOlderDiscoveries(database, playerId, records[limit]);
  else if (records.some(record => record.sequence <= prunedThrough)) {
    await collection.deleteMany({ owner: playerId, sequence: { $lte: prunedThrough } });
  }
  const unacknowledged = retained.filter((discovery) => !discovery.acknowledged);
  return {
    recent: retained.slice(0, RECENT_DISCOVERY_DISPLAY_LIMIT).map((discovery) => ({
      id: discovery._id,
      sourceItemId: discovery.source_item_id,
      artworkId: discovery.artwork_id,
      title: discovery.title,
      rarity: discovery.rarity,
      modifiers: discovery.modifiers,
      artStyle: discovery.art_style,
      discoveredAt: discovery.discovered_at,
      acknowledged: discovery.acknowledged,
    })),
    unacknowledgedItemIds: [...new Set(unacknowledged.map((discovery) => discovery.source_item_id))],
    unread: unacknowledged.length > 0,
    latestId: retained[0]?._id ?? null,
  };
}

export async function acknowledgeItemDiscoveries(
  database: Db,
  playerId: string,
  itemIds: readonly string[],
): Promise<void> {
  if (itemIds.length === 0) return;
  // Mark pending deliveries first so disposal cannot resurrect an unread notification.
  await database.collection<PlayerArtworkArchive>("player_artwork_archives").updateMany({
    owner: playerId,
    pending_discovery: { $exists: true },
    "pending_discovery.source_item_id": { $in: [...itemIds] },
  }, { $set: { "pending_discovery.acknowledged": true } });
  await database.collection<ArchiveDiscovery>("archive_discoveries").updateMany({
    owner: playerId,
    source_item_id: { $in: [...itemIds] },
    acknowledged: false,
  }, { $set: { acknowledged: true } });
}

export async function acknowledgeArchiveDiscoveries(
  database: Db,
  playerId: string,
  throughId: string,
): Promise<ArchiveDiscoverySnapshot> {
  const collection = database.collection<ArchiveDiscovery>("archive_discoveries");
  const through = await collection.findOne({
    _id: throughId, owner: playerId,
  });
  if (through) {
    await database.collection<DiscoveryCounter>("metadata").updateOne(
      { _id: `archive-discovery-sequence:${playerId}` },
      { $max: { acknowledged_through: through.sequence } },
      { upsert: true },
    );
    await collection.updateMany({
      owner: playerId,
      acknowledged: false,
      sequence: { $lte: through.sequence },
    }, { $set: { acknowledged: true } });
  }
  return getArchiveDiscoveries(database, playerId);
}
