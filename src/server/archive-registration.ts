import type { Db } from "mongodb";

import {
  ARCHIVE_CATEGORIES,
  getArchiveDiscoveryOwner,
  type ArchiveAcquisition,
  type PlayerArtworkArchive,
} from "./archive-gameplay.ts";
import type { GameItem } from "./gameplay.ts";
import { flushArchiveDiscovery, prepareArchiveDiscovery, recoverArchiveDiscoveries } from "./archive-discoveries.ts";

export async function addItemToArchiveRecord(
  database: Db,
  item: Pick<GameItem, "_id" | "owner" | "artwork_id">,
  entry: ArchiveAcquisition,
): Promise<boolean> {
  const collection = database.collection<PlayerArtworkArchive>("player_artwork_archives");
  const archiveId = `${item.owner}:${item.artwork_id}`;
  const newStyles = entry.art_style === "museum" ? [] : [entry.art_style];
  for (;;) {
    const before = await collection.findOne({ _id: archiveId });
    const newModifiers = entry.modifiers.filter((modifier) => !before?.modifiers.includes(modifier));
    const newStyle = newStyles.find((style) => !before?.art_styles.includes(style)) ?? null;
    if (before?.pending_discovery) {
      try {
        await flushArchiveDiscovery(database, before);
      } catch (error) {
        if (newModifiers.length || newStyle) throw error;
        console.error("Unable to record recent archive discovery", error);
      }
      if (newModifiers.length || newStyle) continue;
    }
    if (!newModifiers.length && !newStyle) {
      if (before?.archive_count_pending) await flushArchiveDiscovery(database, before);
      return false;
    }
    const discovery = await prepareArchiveDiscovery(database, item.owner, item.artwork_id, item._id, newModifiers, newStyle);
    const timestamp = discovery?.discovered_at ?? new Date().toISOString();
    const archive: PlayerArtworkArchive = {
      _id: archiveId, owner: item.owner, artwork_id: item.artwork_id,
      created_at: before?.created_at ?? timestamp, updated_at: timestamp,
      archive_count_pending: true,
      modifiers: ARCHIVE_CATEGORIES.filter(category => entry.modifiers.includes(category) || before?.modifiers.includes(category)),
      art_styles: [...new Set([...(before?.art_styles ?? []), ...newStyles])],
      ...(discovery ? { pending_discovery: discovery } : {}),
    };
    try {
      const saved = await collection.updateOne({
        _id: archiveId,
        modifiers: before?.modifiers ?? { $exists: false },
        art_styles: before?.art_styles ?? { $exists: false },
        pending_discovery: { $exists: false },
      }, { $set: archive }, { upsert: !before });
      if (!saved.matchedCount && !saved.upsertedCount) continue;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === 11000) continue;
      throw error;
    }
    try {
      await flushArchiveDiscovery(database, archive);
    } catch (error) {
      // One pending delta per archive survives even if the physical item is disposed.
      console.error("Unable to record recent archive discovery", error);
    }
    return true;
  }
}

export async function registerCollectedItem(database: Db, item: GameItem): Promise<boolean> {
  if (!item.archive_seen_at || item.archive_registration_pending === false) return false;
  const discoveryOwner = getArchiveDiscoveryOwner(item);
  if (!discoveryOwner || discoveryOwner !== item.archive_discovery_owner || !item.archive_acquisition) return false;
  if (item.original || !item.authenticity.identified || item.authenticity.forgery) return false;
  if ("vintage_operation_token" in item && await database.collection<{ _id: string }>("players").findOne({
    _id: item.owner,
    "profile.vintage_operation.token": item.vintage_operation_token,
  }, { projection: { _id: 1 } })) return false;
  const entry = item.archive_acquisition;
  const added = await addItemToArchiveRecord(database, {
    _id: item._id, owner: discoveryOwner, artwork_id: item.artwork_id,
  }, entry);
  await database.collection<GameItem>("items").updateOne(
    { _id: item._id, owner: item.owner, archive_acquisition: entry },
    { $set: { archive_registration_pending: false } },
  );
  return added;
}

export async function registerCollectedItems(database: Db, items: readonly GameItem[]): Promise<void> {
  for (const item of items) await registerCollectedItem(database, item);
}

export async function registerPendingArchiveItems(database: Db, playerId: string): Promise<void> {
  await recoverArchiveDiscoveries(database, playerId);
  const items = database.collection<GameItem>("items").find({
    archive_discovery_owner: playerId,
    archive_registration_pending: true,
    archive_seen_at: { $exists: true },
    original: { $ne: true },
    "authenticity.identified": true,
    "authenticity.forgery": false,
  });
  for await (const item of items) await registerCollectedItem(database, item);
}
