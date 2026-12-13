import type { Db, Document, Filter } from "mongodb";

import { ARCHIVE_CATEGORIES, type PlayerArtworkArchive } from "./archive-gameplay.ts";
import { isLocalDevelopment } from "./local-development.ts";

export const ARCHIVE_LEADERBOARD_PAGE_SIZE = 10;
export const ARCHIVE_PENDING_INDEX = {
  key: { owner: 1 as const },
  name: "archive_pending_updates",
  partialFilterExpression: {
    $or: [{ pending_discovery: { $exists: true } }, { archive_count_pending: { $exists: true } }],
  },
};

export type ArchiveLeaderboardPage = {
  records: { playerId: string; screenName: string; variantCount: number; rank: number }[];
  page: number;
  pageSize: number;
  total: number;
};

type RankedPlayer = {
  _id: string;
  screen_name: string;
  active: boolean;
  account_deletion?: boolean;
  test_account?: boolean;
  profile: { archive_variant_count?: number };
};

const variantCount: Document = { $add: [
  { $size: { $setIntersection: [{ $ifNull: ["$modifiers", []] }, [...ARCHIVE_CATEGORIES]] } },
  { $size: { $setDifference: [{ $ifNull: ["$art_styles", []] }, ["museum"]] } },
] };

export async function refreshArchiveVariantCount(database: Db, archive: PlayerArtworkArchive): Promise<void> {
  if (!archive.archive_count_pending) return;
  const [result] = await database.collection<PlayerArtworkArchive>("player_artwork_archives").aggregate<{ total: number }>([
    { $match: { owner: archive.owner } },
    { $group: { _id: null, total: { $sum: variantCount } } },
  ]).toArray();
  // Progress only grows outside the debug reset. An older concurrent recount cannot replace a newer total.
  await database.collection<RankedPlayer>("players").updateOne(
    { _id: archive.owner }, { $max: { "profile.archive_variant_count": result?.total ?? 0 } },
  );
  await database.collection<PlayerArtworkArchive>("player_artwork_archives").updateOne({
    _id: archive._id, modifiers: archive.modifiers, art_styles: archive.art_styles,
    archive_count_pending: true,
  }, { $unset: { archive_count_pending: "" } });
}

async function recoverArchiveVariantCounts(database: Db): Promise<void> {
  for await (const archive of database.collection<PlayerArtworkArchive>("player_artwork_archives").find({
    archive_count_pending: { $exists: true },
  }).hint(ARCHIVE_PENDING_INDEX.name)) {
    await refreshArchiveVariantCount(database, archive);
  }
}

export async function migrateArchiveLeaderboard(database: Db): Promise<void> {
  await database.collection("players").createIndex(
    { active: 1, "profile.archive_variant_count": -1, _id: 1 }, { name: "archive_variant_leaderboard" },
  );
  const metadata = database.collection<{ _id: string; completed_at?: string }>("metadata");
  const id = "archive-variant-leaderboard-v1";
  if (await metadata.findOne({ _id: id, completed_at: { $exists: true } })) return;
  await database.collection<RankedPlayer>("players").updateMany(
    { "profile.archive_variant_count": { $exists: false } },
    { $set: { "profile.archive_variant_count": 0 } },
  );
  for await (const result of database.collection<PlayerArtworkArchive>("player_artwork_archives").aggregate<{ _id: string; total: number }>([
    { $group: { _id: "$owner", total: { $sum: variantCount } } },
  ])) {
    await database.collection<RankedPlayer>("players").updateOne(
      { _id: result._id }, { $max: { "profile.archive_variant_count": result.total } },
    );
  }
  await metadata.updateOne({ _id: id }, { $set: { completed_at: new Date().toISOString() } }, { upsert: true });
}

export async function getArchiveLeaderboardPage(
  database: Db,
  requestedPage = 1,
): Promise<ArchiveLeaderboardPage> {
  await recoverArchiveVariantCounts(database);
  const players = database.collection<RankedPlayer>("players");
  const filter: Filter<RankedPlayer> = {
    active: true, account_deletion: { $ne: true }, "profile.archive_variant_count": { $gte: 0 },
    ...(!isLocalDevelopment() ? { test_account: { $ne: true } } : {}),
  };
  const total = await players.countDocuments(filter);
  const page = Math.min(
    Math.max(1, Math.ceil(total / ARCHIVE_LEADERBOARD_PAGE_SIZE)),
    Math.max(1, Math.min(1_000_000, Math.floor(requestedPage) || 1)),
  );
  const offset = (page - 1) * ARCHIVE_LEADERBOARD_PAGE_SIZE;
  const records = await players.find(filter, {
    projection: { _id: 1, screen_name: 1, "profile.archive_variant_count": 1 },
  }).sort({ "profile.archive_variant_count": -1, _id: 1 })
    .skip(offset).limit(ARCHIVE_LEADERBOARD_PAGE_SIZE).toArray();
  return {
    records: records.map((player, index) => ({
      playerId: player._id, screenName: player.screen_name,
      variantCount: player.profile.archive_variant_count ?? 0, rank: offset + index + 1,
    })),
    page, pageSize: ARCHIVE_LEADERBOARD_PAGE_SIZE, total,
  };
}
