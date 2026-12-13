import type { Db, Document, Filter } from "mongodb";
import {
  ARCHIVE_CATEGORIES, ARCHIVE_FILTER_CATEGORIES, ARCHIVE_SORTS,
  getDefaultArchiveBrowseFilters, type ArchiveBrowseFilters, type PlayerArtworkArchive,
} from "./archive-gameplay.ts";
import { ARTWORK_RARITIES } from "./gameplay.ts";
import type { HydratedPlayerArtworkArchive } from "./item-artwork.ts";

export type ArchiveSummary = HydratedPlayerArtworkArchive;
export type ArchivePage = {
  records: ArchiveSummary[]; total: number; filtered: number; page: number; pageSize: number; artStyleIds: string[];
};
export const ARCHIVE_BROWSE_COLLATION = { locale: "en", strength: 2 } as const;
export const ARCHIVE_BROWSE_INDEX = {
  key: { owner: 1, _id: 1 }, name: "archive_owner_browse", collation: ARCHIVE_BROWSE_COLLATION,
} as const;

export function archiveSummaryProjection(): Document {
  return {
    _id: 1, owner: 1, artwork_id: 1, art_styles: 1, created_at: 1, updated_at: 1,
    modifiers: { $filter: {
      input: [...ARCHIVE_CATEGORIES], as: "category",
      cond: { $in: ["$$category", { $ifNull: ["$modifiers", []] }] },
    } },
    artStyles: { $setDifference: [{ $ifNull: ["$art_styles", []] }, ["museum"]] },
  };
}

export async function getArchiveSummaries(database: Db, owner: string, artworkIds: readonly string[]) {
  if (!artworkIds.length) return [];
  return database.collection<PlayerArtworkArchive>("player_artwork_archives").aggregate<Omit<ArchiveSummary, "artwork">>([
    { $match: { owner, artwork_id: { $in: [...artworkIds] } } },
    { $project: archiveSummaryProjection() },
  ]).toArray();
}

export function parseArchiveFilters(input: unknown): ArchiveBrowseFilters {
  const result = getDefaultArchiveBrowseFilters();
  if (!input || typeof input !== "object") return result;
  const value = input as Record<string, unknown>;
  if (typeof value.search === "string") result.search = value.search.slice(0, 200);
  if (typeof value.artStyle === "string") result.artStyle = value.artStyle.slice(0, 100);
  if (ARTWORK_RARITIES.includes(value.rarity as never)) result.rarity = value.rarity as ArchiveBrowseFilters["rarity"];
  if (["complete", "incomplete"].includes(String(value.completion))) result.completion = value.completion as ArchiveBrowseFilters["completion"];
  if (ARCHIVE_SORTS.includes(value.sort as never)) result.sort = value.sort as ArchiveBrowseFilters["sort"];
  const variants = value.variants as Record<string, unknown> | undefined;
  for (const key of ARCHIVE_FILTER_CATEGORIES) {
    if (variants && ["only", "exclude"].includes(String(variants[key]))) result.variants[key] = variants[key] as "only" | "exclude";
  }
  return result;
}

export async function getArchivePage(
  database: Db, owner: string, options: {
    page?: number; filters?: unknown; activeArtStyles: string[]; seasonalArtworkIds: string[];
    archiveId?: string; artworkId?: string;
  },
): Promise<ArchivePage> {
  const page = Math.max(1, Math.min(1_000_000, Math.floor(options.page ?? 1) || 1));
  const filters = parseArchiveFilters(options.filters);
  const exact = (field: string, value: string) => ({
    $regexMatch: { input: `$${field}`, regex: `\\A${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\z` },
  });
  const match: Filter<ArchiveSummary> = {};
  if (filters.search.trim()) {
    const text = filters.search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    match.$or = [{ "artwork.title": { $regex: text, $options: "i" } }, { "artwork.artist": { $regex: text, $options: "i" } }];
  }
  if (filters.rarity !== "all") match["artwork.rarity"] = filters.rarity;
  if (filters.artStyle) match.artStyles = filters.artStyle;
  const variantConditions = ARCHIVE_FILTER_CATEGORIES.flatMap(category => {
    const mode = filters.variants[category];
    return mode === "any" ? [] : [{ modifiers: mode === "only" ? category : { $ne: category } }];
  });
  if (variantConditions.length) match.$and = variantConditions;
  if (filters.completion !== "all") Object.assign(match, { complete: filters.completion === "complete" });
  const sorts: Record<string, Document> = {
    newest: { updated_at: -1 }, oldest: { updated_at: 1 }, title: { "artwork.title": 1 }, "title-desc": { "artwork.title": -1 },
    artist: { "artwork.artist": 1 }, "artist-desc": { "artwork.artist": -1 }, rarity: { rarityIndex: -1 },
    "rarity-low": { rarityIndex: 1 }, "progress-high": { progressRatio: -1 }, "progress-low": { progressRatio: 1 },
    "artwork-newest": { "artwork.date": -1 }, "artwork-oldest": { "artwork.date": 1 },
  };
  const [result] = await database.collection("player_artwork_archives").aggregate<{
    records: ArchiveSummary[]; total: { count: number }[]; filtered: { count: number }[]; styles: { _id: string }[];
  }>([
    // Display collation must not make tenant or archive identifiers case-insensitive.
    { $match: { owner, ...(options.archiveId ? { _id: options.archiveId } : {}),
      ...(options.artworkId ? { artwork_id: options.artworkId } : {}),
      $expr: { $and: [exact("owner", owner), ...(options.archiveId ? [exact("_id", options.archiveId)] : []),
        ...(options.artworkId ? [exact("artwork_id", options.artworkId)] : [])] } } },
    { $project: archiveSummaryProjection() },
    { $lookup: { from: "artworks", localField: "artwork_id", foreignField: "_id", as: "artwork",
      pipeline: [{ $match: { active: true } }, { $project: { market_data: 0, serial_counter: 0 } }] } },
    { $unwind: "$artwork" },
    { $set: {
      possibleModifiers: { $cond: [
        { $or: [{ $in: ["$artwork_id", options.seasonalArtworkIds] }, { $in: ["seasonal", "$modifiers"] }] },
        [...ARCHIVE_CATEGORIES], ARCHIVE_CATEGORIES.filter(category => category !== "seasonal"),
      ] },
      possibleStyles: { $setUnion: [options.activeArtStyles.filter(id => id !== "museum"), "$artStyles"] },
      rarityIndex: { $indexOfArray: [[...ARTWORK_RARITIES], "$artwork.rarity"] },
    } },
    { $set: {
      archivedProperties: { $add: [{ $size: { $setIntersection: ["$modifiers", "$possibleModifiers"] } }, { $size: "$artStyles" }] },
      totalProperties: { $add: [{ $size: "$possibleModifiers" }, { $size: "$possibleStyles" }] },
    } },
    { $set: { complete: { $gte: ["$archivedProperties", "$totalProperties"] },
      progressRatio: { $cond: [{ $gt: ["$totalProperties", 0] }, { $divide: ["$archivedProperties", "$totalProperties"] }, 0] } } },
    { $facet: {
      total: [{ $count: "count" }],
      styles: [{ $unwind: "$artStyles" }, { $group: { _id: "$artStyles" } }, { $sort: { _id: 1 } }],
      filtered: [{ $match: match }, { $count: "count" }],
      records: [{ $match: match }, { $sort: { ...sorts[filters.sort], updated_at: sorts[filters.sort]?.updated_at ?? -1, _id: 1 } },
        { $skip: (page - 1) * 24 }, { $limit: 24 },
        { $unset: ["possibleModifiers", "possibleStyles", "archivedProperties", "totalProperties", "rarityIndex", "progressRatio", "complete"] }],
    } },
  ], { collation: ARCHIVE_BROWSE_COLLATION }).toArray();
  const filtered = result?.filtered[0]?.count ?? 0;
  const lastPage = Math.max(1, Math.ceil(filtered / 24));
  if (page > lastPage && filtered) return getArchivePage(database, owner, { ...options, page: lastPage });
  return {
    records: result?.records ?? [], total: result?.total[0]?.count ?? 0, filtered,
    page: Math.min(page, lastPage), pageSize: 24, artStyleIds: result?.styles.map(style => style._id) ?? [],
  };
}
