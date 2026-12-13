import type { Db } from "mongodb";

import type { GameItem } from "./gameplay.ts";

export async function resetPlayerArchive(database: Db, playerId: string) {
  const items = await database.collection<GameItem>("items").updateMany(
    { archive_discovery_owner: playerId },
    { $unset: { archive_seen_at: "", archive_registration_pending: "" } },
  );
  const archives = await database.collection("player_artwork_archives").deleteMany({ owner: playerId });
  const discoveries = await database.collection("archive_discoveries").deleteMany({ owner: playerId });
  await database.collection<{ _id: string }>("players").updateOne(
    { _id: playerId }, { $set: { "profile.archive_variant_count": 0 } },
  );
  return {
    archivesDeleted: archives.deletedCount,
    discoveriesDeleted: discoveries.deletedCount,
    itemsReset: items.modifiedCount,
  };
}
