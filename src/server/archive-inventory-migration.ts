import type { Db } from "mongodb";

import {
  ARCHIVE_CATEGORIES,
  createArchiveAcquisition,
  getVintageArchiveUpdate,
  type PlayerArtworkArchive,
} from "./archive-gameplay.ts";
import { refreshArchiveVariantCount } from "./archive-leaderboard.ts";
import type { GameItem } from "./gameplay.ts";

type InventoryOwner = {
  _id: string;
  profile?: { vintage_operation?: { token: string } };
};

export async function migrateAuthenticatedInventoryArchives(database: Db): Promise<{
  skipped: boolean;
  itemsProcessed: number;
  playersProcessed: number;
}> {
  const migrationId = "authenticated-inventory-archive-backfill-v1";
  const metadata = database.collection<{ _id: string; completed_at?: string }>("metadata");
  if (await metadata.findOne({ _id: migrationId, completed_at: { $exists: true } })) {
    return { skipped: true, itemsProcessed: 0, playersProcessed: 0 };
  }

  const archives = database.collection<PlayerArtworkArchive>("player_artwork_archives");
  const timestamp = new Date().toISOString();
  let itemsProcessed = 0;
  let playersProcessed = 0;
  for await (const player of database.collection<InventoryOwner>("players").find(
    { account_deletion: { $ne: true } },
    { projection: { _id: 1, "profile.vintage_operation.token": 1 }, batchSize: 1 },
  )) {
    let playerItems = 0;
    for await (const item of database.collection<GameItem>("items").find({
      owner: player._id,
      status: { $in: ["claimed", "displayed"] },
      original: { $ne: true },
      "authenticity.identified": true,
      "authenticity.forgery": false,
    })) {
      if (item.vintage_operation_token &&
          item.vintage_operation_token === player.profile?.vintage_operation?.token) {
        throw new Error(`Player ${player._id} has an unfinished Vintage transition. Complete or roll it back before rerunning the inventory archive migration.`);
      }
      const acquisition = item.vintage
        ? getVintageArchiveUpdate(item).archive_acquisition!
        : item.archive_acquisition ?? createArchiveAcquisition(item);
      const modifiers = ARCHIVE_CATEGORIES.filter(category =>
        category === "standard" || acquisition.modifiers.includes(category));
      const styles = acquisition.art_style === "museum" ? [] : [acquisition.art_style];
      await archives.updateOne({ _id: `${player._id}:${item.artwork_id}` }, [{
        $set: {
          owner: { $literal: player._id },
          artwork_id: { $literal: item.artwork_id },
          created_at: { $ifNull: ["$created_at", { $literal: timestamp }] },
          updated_at: { $cond: [
            { $and: [
              { $setIsSubset: [{ $literal: modifiers }, { $ifNull: ["$modifiers", []] }] },
              { $setIsSubset: [{ $literal: styles }, { $ifNull: ["$art_styles", []] }] },
            ] },
            { $ifNull: ["$updated_at", { $literal: timestamp }] },
            { $literal: timestamp },
          ] },
          modifiers: { $setUnion: [{ $ifNull: ["$modifiers", []] }, { $literal: modifiers }] },
          art_styles: { $setUnion: [{ $ifNull: ["$art_styles", []] }, { $literal: styles }] },
          archive_count_pending: true,
        },
      }], { upsert: true });
      playerItems++;
    }
    if (!playerItems) continue;

    // Capture progress before recounting; only clear flags whose variants still match.
    const pending = await archives.find({
      owner: player._id, archive_count_pending: true,
    }, { projection: { owner: 1, modifiers: 1, art_styles: 1, archive_count_pending: 1 } }).toArray();
    if (pending.length) {
      await refreshArchiveVariantCount(database, pending[0]);
      await archives.bulkWrite(pending.map(archive => ({
        updateOne: {
          filter: {
            _id: archive._id, modifiers: archive.modifiers, art_styles: archive.art_styles,
            archive_count_pending: true,
          },
          update: { $unset: { archive_count_pending: "" } },
        },
      })));
    }
    itemsProcessed += playerItems;
    playersProcessed++;
  }
  await metadata.updateOne(
    { _id: migrationId }, { $set: { completed_at: new Date().toISOString() } }, { upsert: true },
  );
  return { skipped: false, itemsProcessed, playersProcessed };
}
