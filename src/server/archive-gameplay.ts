import type { ArtworkRarity, GameItem } from "./gameplay.ts";
import type { ArchiveDiscovery } from "./archive-discoveries.ts";

export const ARCHIVE_CATEGORIES = [
  "standard",
  "mint",
  "foil",
  "unlocked",
  "seasonal",
  "vintage",
  "lottery",
] as const;

export type ArchiveCategory = (typeof ARCHIVE_CATEGORIES)[number];

export const ARCHIVE_FILTER_CATEGORIES = ARCHIVE_CATEGORIES.filter(
  (category): category is Exclude<ArchiveCategory, "standard"> =>
    category !== "standard",
);
export type ArchiveFilterCategory = (typeof ARCHIVE_FILTER_CATEGORIES)[number];
export type ArchiveFilterMode = "any" | "only" | "exclude";

export const ARCHIVE_SORTS = [
  "newest",
  "oldest",
  "title",
  "title-desc",
  "artist",
  "artist-desc",
  "rarity",
  "rarity-low",
  "progress-high",
  "progress-low",
  "artwork-newest",
  "artwork-oldest",
] as const;
export type ArchiveSort = (typeof ARCHIVE_SORTS)[number];

export type ArchiveBrowseFilters = {
  search: string;
  rarity: ArtworkRarity | "all";
  completion: "all" | "complete" | "incomplete";
  artStyle: string;
  variants: Record<ArchiveFilterCategory, ArchiveFilterMode>;
  sort: ArchiveSort;
};

type ArchiveProperties = Pick<
  GameItem,
  "mint" | "foil" | "unlocked" | "seasonal" | "lottery" | "vintage"
>;

export type ArchiveAcquisition = {
  modifiers: ArchiveCategory[];
  art_style: string;
};

export type PlayerArtworkArchive = {
  _id: string;
  owner: string;
  artwork_id: string;
  modifiers: ArchiveCategory[];
  art_styles: string[];
  created_at: string;
  updated_at: string;
  pending_discovery?: ArchiveDiscovery;
  archive_count_pending?: boolean;
};

export function getArchiveDiscoveryOwner(
  item: Pick<GameItem, "owner" | "transaction_history" | "archive_discovery_owner">,
): string | null {
  const latest = item.transaction_history?.at(-1);
  return latest?.type === "auction" && latest.to_owner === item.owner
    ? item.owner : item.archive_discovery_owner ?? null;
}

export function getArchivePropertyOptions(
  archive: {
    modifiers: readonly ArchiveCategory[];
    artStyles: readonly string[];
  },
  {
    activeArtStyles,
    seasonalEligible,
  }: {
    activeArtStyles: readonly string[];
    seasonalEligible: boolean;
  },
): { modifiers: ArchiveCategory[]; artStyles: string[] } {
  const archivedModifiers = new Set(archive.modifiers);
  return {
    modifiers: ARCHIVE_CATEGORIES.filter(
      (category) =>
        category !== "seasonal" ||
        seasonalEligible ||
        archivedModifiers.has("seasonal"),
    ),
    artStyles: [
      ...new Set([
        ...activeArtStyles.filter((style) => style !== "museum"),
        ...archive.artStyles.filter((style) => style !== "museum"),
      ]),
    ],
  };
}

export function getArchivePropertyProgress(
  archive: {
    modifiers: readonly ArchiveCategory[];
    artStyles: readonly string[];
  },
  options: {
    activeArtStyles: readonly string[];
    seasonalEligible: boolean;
  },
): { archived: number; total: number } {
  const possible = getArchivePropertyOptions(archive, options);
  const archivedModifiers = new Set(archive.modifiers);
  const archivedArtStyles = new Set(
    archive.artStyles.filter((style) => style !== "museum"),
  );

  return {
    archived:
      possible.modifiers.filter((category) => archivedModifiers.has(category))
        .length + archivedArtStyles.size,
    total: possible.modifiers.length + possible.artStyles.length,
  };
}

export function getArchiveCategories(
  item: ArchiveProperties,
): ArchiveCategory[] {
  const categories: ArchiveCategory[] = ["standard"];
  if (item.mint) categories.push("mint");
  if (item.foil) categories.push("foil");
  if (item.unlocked) categories.push("unlocked");
  if (item.seasonal) categories.push("seasonal");
  if (item.vintage) categories.push("vintage");
  if (item.lottery > 0) categories.push("lottery");
  return categories;
}

export function getArchiveArtStyle(
  item: Pick<GameItem, "card_renderer"> & Partial<Pick<GameItem, "original_style" | "mint">>,
): string {
  return (item.original_style ?? item.mint === true)
    ? item.card_renderer ?? "museum"
    : "museum";
}

export function createArchiveAcquisition(
  item: Pick<
    GameItem,
    | "card_renderer"
    | "original_style"
    | "foil"
    | "lottery"
    | "mint"
    | "seasonal"
    | "unlocked"
    | "vintage"
  >,
): ArchiveAcquisition {
  return {
    modifiers: getArchiveCategories(item),
    art_style: getArchiveArtStyle(item),
  };
}

export function getArchiveAcquisitionUpdate(
  item: Parameters<typeof createArchiveAcquisition>[0] & Partial<Pick<GameItem, "archive_acquisition" | "archive_registration_pending">>,
): Pick<GameItem, "original_style" | "archive_acquisition" | "archive_registration_pending"> {
  const acquisition = item.archive_acquisition ?? createArchiveAcquisition(item);
  return {
    original_style: item.original_style ?? item.mint === true,
    archive_acquisition: { modifiers: acquisition.modifiers, art_style: acquisition.art_style },
    archive_registration_pending: item.archive_acquisition ? item.archive_registration_pending ?? true : true,
  };
}

export function getVintageArchiveUpdate(
  item: Parameters<typeof createArchiveAcquisition>[0] & Pick<GameItem, "archive_acquisition">,
): Pick<GameItem, "archive_acquisition" | "archive_registration_pending"> {
  const entry = item.archive_acquisition ?? createArchiveAcquisition(item);
  return {
    archive_acquisition: {
      modifiers: ARCHIVE_CATEGORIES.filter((category) => category === "vintage" || entry.modifiers.includes(category)),
      art_style: entry.art_style,
    },
    archive_registration_pending: true,
  };
}

export function getArchiveRecordModifiers(
  archive: Pick<PlayerArtworkArchive, "modifiers">,
): ArchiveCategory[] {
  return ARCHIVE_CATEGORIES.filter((category) => archive.modifiers.includes(category));
}

export function getArchiveRecordArtStyles(
  archive: Pick<PlayerArtworkArchive, "art_styles">,
): string[] {
  return [...new Set(archive.art_styles.filter((style) => style !== "museum"))];
}

export function getDefaultArchiveBrowseFilters(): ArchiveBrowseFilters {
  return {
    search: "",
    rarity: "all",
    completion: "all",
    artStyle: "",
    variants: Object.fromEntries(
      ARCHIVE_FILTER_CATEGORIES.map((category) => [category, "any"]),
    ) as Record<ArchiveFilterCategory, ArchiveFilterMode>,
    sort: "newest",
  };
}
