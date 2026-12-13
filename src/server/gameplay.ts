import { randomUUID } from "node:crypto";
import type { ArtworkImageMetadata } from "./artwork-image-url.ts";
import { assignItemSerialNumbers } from "./item-serials.ts";
import { getArtworkBaseGenerationWeight } from "./artwork-generation-weight.ts";
import { getArchiveAcquisitionUpdate } from "./archive-gameplay.ts";

import type { Db } from "mongodb";

import {
  validateArtworkEffectLinks,
  type ArtworkEffect,
} from "./artwork-effects-core.ts";
import {
  getCardRendererSettings,
  getCardStyleProbabilities,
  getSupporterAdjustedCardStyleWeights,
} from "./card-renderer-settings.ts";
import { getGameplaySettings } from "./game-settings.ts";
import { getInitialItemRevealState } from "./offer-reveal.ts";
import {
  calculateItemDropChance,
  createItemDropChanceContext,
  type ItemDropChanceContext,
} from "./item-drop-chance.ts";
import { getItemAttributeCounts } from "./item-attribute-counts.ts";
import { getRerollCost } from "./item-reroll.ts";
import {
  getPlayerSupporterStatus,
  isSupporterStatusAtLeast,
} from "./supporter-status.ts";

export const ARTWORK_RARITIES = [
  "common",
  "uncommon",
  "rare",
  "legendary",
  "masterpiece",
] as const;

export const LOTTERY_LEVEL_MAX = 10;

export type ArtworkRarity = (typeof ARTWORK_RARITIES)[number];

export type ArtworkArtStyleAdjustment = {
  x: number;
  y: number;
  scale: number;
};

export type ArtworkDetailImageAdjustment = ArtworkArtStyleAdjustment & {
  slot: number;
};

export type ArtworkDetailImageAdjustments = ArtworkDetailImageAdjustment[];

export const PLAYER_LEVEL_MAX = 50;
const RARITY_LEVEL_RESTRICTIONS: Record<ArtworkRarity, number> = {
  common: 0,
  uncommon: 5,
  rare: 15,
  legendary: 30,
  masterpiece: 50,
};
const MAX_DROP_PORTION_COEFFICIENTS: Partial<
  Record<ArtworkRarity, number>
> = {
  uncommon: 0.3,
  rare: 0.1,
  legendary: 0.01,
};

export type LootData = {
  rarity_values: Record<ArtworkRarity, { min: number; max: number }>;
  basic_crate_cost: number;
  items_per_basic_crate: number;
  crate_expense_per_masterpiece: number;
  seasonal_items: Record<ArtworkRarity, string[]>;
  global_foil_chance: number;
  global_patreon_chance: number;
  global_unlocked_chance: number;
  global_misprint_chance: number;
};

export type Artwork = {
  _id: string;
  artist_id: string;
  artist: string;
  title: string;
  date: number;
  genre: string;
  medium: string;
  rarity: ArtworkRarity;
  value_scale: number;
  height: number;
  width: number;
  active: boolean;
  image?: ArtworkImageMetadata;
  effect_id?: string;
  serial_counter?: number;
  art_style_adjustments?: Record<string, ArtworkArtStyleAdjustment>;
  detail_image_adjustments?: ArtworkDetailImageAdjustments;
  thumbnail_adjustment?: ArtworkArtStyleAdjustment;
  feature_card_adjustment?: ArtworkArtStyleAdjustment;
  // Rare artworks use one special attribute; legendary/masterpiece use effects.
  special_attributes?: string[];
  // Legacy-only field retained for reading pre-migration records.
  unique_attributes?: string[];
};

export function isSeasonalArtwork(
  lootData: Pick<LootData, "seasonal_items">,
  artwork: Pick<Artwork, "_id" | "rarity">,
): boolean {
  return lootData.seasonal_items[artwork.rarity]?.includes(artwork._id) ?? false;
}

export type ArtworkOverrides = Partial<Pick<Artwork, "artist" | "title">>;

export type ItemTransaction = {
  type: "generation" | "transfer" | "auction";
  from_owner: string | null;
  to_owner: string;
  occurred_at: string;
  source: string;
  amount?: number;
};

export type ItemAttribute = {
  _id: string;
  title: string;
  type: string;
  description: string;
  icon: string;
  npc_name: string;
  active: boolean;
  value?: number;
};

export type GameItem = {
  _id: string;
  artwork_id: string;
  condition: number;
  mint: boolean;
  mint_value_multiplier: number;
  attributes: {
    locked: ItemAttribute[];
    unlocked: ItemAttribute[];
    special: ItemAttribute[];
  };
  /** @deprecated Effects are resolved through artwork.effect_id. */
  active_unique_attribute?: string;
  card_renderer?: string;
  original_style?: boolean;
  archive_acquisition?: import("./archive-gameplay.ts").ArchiveAcquisition;
  archive_registration_pending?: boolean;
  archive_discovery_owner?: string | null;
  archive_seen_at?: string;
  owner: string;
  // TODO AI: Auction and trade owner changes must append a transfer entry atomically with the owner update.
  transaction_history: ItemTransaction[];
  status:
    | "unclaimed"
    | "for_sale"
    | "won"
    | "claimed"
    | "displayed"
    | "collector_pending"
    | "auctioned"
    | "event_settlement_pending"
    | "forgery_return_pending"
    | "forgery_reward_pending"
    | "bulk_sale_pending"
    | "bulk_donate_pending";
  revealed?: boolean;
  source: string;
  date_created: string;
  serial_number?: number;
  // Only forgeries persist a prefix; public views resolve it for every item.
  serial_prefix?: number;
  date_received: string;
  expires_at?: string;
  level: number;
  roll_count: number;
  reroll_spent: number;
  foil: boolean;
  unlocked: boolean;
  seasonal: boolean;
  lottery: number;
  original: boolean;
  patreon: boolean;
  vintage: boolean;
  authenticity: {
    forgery: boolean;
    forgery_quality: number;
    liable: string;
    liability_pending: boolean;
    identified: boolean;
    fee: number;
    original_owner: string;
  };
  tags: string[];
  artwork_overrides?: ArtworkOverrides;
  misprint: boolean;
  permanent: boolean;
  repairing: boolean;
  repair_tick_at?: string;
  debug: boolean;
  bulk_claim_operation?: string;
  bulk_acquisition_operation?: string;
  bulk_sale_operation?: string;
  bulk_donation_operation?: string;
  bulk_disposal_status?: GameItem["status"];
  forgery_return_operation?: string;
  forgery_exit_operation?: { id: string; source_player_id: string };
  vintage_operation_token?: string;
  time_displayed?: string;
  odds: string;
  drop_chance_coefficient?: number;
  readonly original_drop_chance_coefficient?: number;
  values: {
    sell: number;
    purchase: number;
    actual: number;
    auction_min: number;
    collector: number;
    dealer: number;
  };
  reroll_cost: number;
};

export function getRarityMap(
  playerLevel: number,
  lootData: Pick<
    LootData,
    "basic_crate_cost" | "crate_expense_per_masterpiece" | "items_per_basic_crate"
  >,
  baseWeights?: Record<ArtworkRarity, number>,
): Record<ArtworkRarity, number> {
  if (baseWeights) {
    const baseMap = normalizeRarityMap(baseWeights);
    const map = {} as Record<ArtworkRarity, number>;
    let nonCommonTotal = 0;
    for (const rarity of ARTWORK_RARITIES) {
      if (rarity === "common") continue;
      const restriction = RARITY_LEVEL_RESTRICTIONS[rarity];
      const scale =
        playerLevel < restriction
          ? 0
          : Math.pow(
              (playerLevel - restriction + 1) /
                (PLAYER_LEVEL_MAX - restriction + 1),
              2,
            );
      map[rarity] = baseMap[rarity] * scale;
      nonCommonTotal += map[rarity];
    }
    map.common = Math.max(0, 1 - nonCommonTotal);
    return map;
  }

  const map = {} as Record<ArtworkRarity, number>;
  let remaining = 1;

  for (const rarity of [...ARTWORK_RARITIES].reverse()) {
    let portion: number;
    if (rarity === "common") {
      portion = remaining;
    } else if (playerLevel < RARITY_LEVEL_RESTRICTIONS[rarity]) {
      portion = 0;
    } else if (rarity === "masterpiece") {
      portion =
        1 /
        ((lootData.crate_expense_per_masterpiece /
          lootData.basic_crate_cost) *
          lootData.items_per_basic_crate);
    } else {
      const stepCount =
        PLAYER_LEVEL_MAX - RARITY_LEVEL_RESTRICTIONS[rarity] + 1;
      const playerStep =
        playerLevel - RARITY_LEVEL_RESTRICTIONS[rarity] + 1;
      const restrictionScale = playerStep / stepCount;
      portion =
        remaining *
        (MAX_DROP_PORTION_COEFFICIENTS[rarity] ?? 0) *
        Math.pow(restrictionScale, 2);
    }

    map[rarity] = portion;
    remaining -= portion;
  }

  return map;
}

export function normalizeRarityMap(
  weights: Record<ArtworkRarity, number>,
): Record<ArtworkRarity, number> {
  const total = ARTWORK_RARITIES.reduce(
    (sum, rarity) => sum + weights[rarity],
    0,
  );
  if (total <= 0) {
    throw new Error("At least one rarity weight must be greater than zero.");
  }

  return Object.fromEntries(
    ARTWORK_RARITIES.map((rarity) => [rarity, weights[rarity] / total]),
  ) as Record<ArtworkRarity, number>;
}

export function getConfiguredRarityMap(
  playerLevel: number,
  lootData: Pick<
    LootData,
    "basic_crate_cost" | "crate_expense_per_masterpiece" | "items_per_basic_crate"
  >,
  weights: Record<ArtworkRarity, number>,
  useRawWeights = false,
): Record<ArtworkRarity, number> {
  return useRawWeights
    ? normalizeRarityMap(weights)
    : getRarityMap(playerLevel, lootData, weights);
}

export function rollWeighted<T>(
  entries: Array<{ value: T; weight: number }>,
  random = Math.random,
): T {
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
  if (entries.length === 0 || total <= 0) {
    throw new Error("Cannot roll an empty weighted map.");
  }

  let roll = random() * total;
  for (const entry of entries) {
    roll -= entry.weight;
    if (roll < 0) {
      return entry.value;
    }
  }

  return entries[entries.length - 1].value;
}

export function rollProbability(
  probability: number,
  random = Math.random,
): boolean {
  return random() < probability;
}

export type ItemGenerationMap = {
  rarity: Record<ArtworkRarity, number>;
  foil: number;
  mint: number;
  unlocked: number;
  misprint: number;
  cardStyle: number;
  cardStyles: Readonly<Record<string, number>>;
  seasonal: number;
};

export type ItemGenerationProbabilityMultipliers = Partial<
  Record<"foil" | "mint" | "unlocked" | "misprint" | "cardStyle", number>
>;

export function normalizeProbability(
  probability: number,
): number {
  return Math.min(Math.max(probability, 0), 1);
}

export function applyItemGenerationProbabilityMultipliers<
  T extends Partial<
    Pick<
      ItemGenerationMap,
      "foil" | "mint" | "unlocked" | "misprint" | "cardStyle"
    >
  >,
>(
  generationMap: T,
  multipliers: ItemGenerationProbabilityMultipliers,
): T {
  const result = { ...generationMap };
  for (const property of [
    "foil",
    "mint",
    "unlocked",
    "misprint",
    "cardStyle",
  ] as const) {
    const multiplier = multipliers[property];
    const probability = generationMap[property];
    if (multiplier === undefined || probability === undefined) continue;
    if (!Number.isFinite(multiplier) || multiplier < 0) {
      throw new Error(`${property} probability multiplier must be non-negative.`);
    }
    result[property] = normalizeProbability(
      probability * multiplier,
    );
  }
  return result;
}

export function rollUnlocked(
  rarity: ArtworkRarity,
  probability: number,
  random = Math.random,
): boolean {
  return rarity !== "common" && rollProbability(probability, random);
}

export function rollGeneratedItemProperties(
  rarity: ArtworkRarity,
  {
    foil,
    mint,
    unlocked,
  }: {
    foil: number;
    mint: number;
    unlocked: number;
  },
  random: () => number = Math.random,
) {
  return {
    foil: rollProbability(foil, random),
    mint: rollProbability(mint, random),
    unlocked: rollUnlocked(rarity, unlocked, random),
  };
}

export function rollGeneratedCardRenderer(
  activeRendererIds: readonly string[],
  probability: number,
  random: () => number = Math.random,
  rendererWeights?: Readonly<Record<string, number>>,
): string | undefined {
  const probabilities = getCardStyleProbabilities(activeRendererIds, rendererWeights);
  const applicableRendererIds = Object.keys(probabilities);
  if (
    applicableRendererIds.length === 0 ||
    !rollProbability(probability, random)
  ) {
    return undefined;
  }

  return rollWeighted(
    applicableRendererIds.map((rendererId) => ({
      value: rendererId,
      weight: probabilities[rendererId],
    })),
    random,
  );
}

export type DailyDropOptions = {
  now?: Date;
  itemCount?: number;
  generationMap: Pick<ItemGenerationMap, "rarity"> &
    Partial<ItemGenerationMap>;
  mintValueMultiplier?: number;
  debug?: boolean;
  useRawRarityMap?: boolean;
  source?: string;
  itemLevel?: number;
  conditionMinimum?: number;
  expiresAt?: string;
  status?: "unclaimed" | "for_sale" | "claimed" | "auctioned";
  targetArtworkId?: string;
  discoveryPlayerId?: string;
  forceLegendaryMasterpieceFoil?: boolean;
  forceLegendaryMasterpieceUnlocked?: boolean;
};

export function amplifyRarityMap(
  rarityMap: Record<ArtworkRarity, number>,
  masterpieceAmplifier: number,
): Record<ArtworkRarity, number> {
  const delta = 1 - masterpieceAmplifier;
  return Object.fromEntries(
    ARTWORK_RARITIES.map((rarity) => [
      rarity,
      rarityMap[rarity] *
        (rarity === "rare" ||
        rarity === "legendary" ||
        rarity === "masterpiece"
          ? 1
          : delta),
    ]),
  ) as Record<ArtworkRarity, number>;
}

export function getVisitorRarityMap(
  playerLevel: number,
  lootData: Pick<
    LootData,
    "basic_crate_cost" | "crate_expense_per_masterpiece" | "items_per_basic_crate"
  >,
  configuredWeights: Record<ArtworkRarity, number>,
  qualityAmplifier: number,
): Record<ArtworkRarity, number> {
   return amplifyRarityMap(
     getRarityMap(playerLevel, lootData, configuredWeights),
     qualityAmplifier
   );
}

export function filterActiveArtworks<T extends Pick<Artwork, "active">>(
  artworks: readonly T[],
): T[] {
  return artworks.filter((artwork) => artwork.active === true);
}

export async function generateDailyDrop(
  database: Db,
  playerId: string,
  playerLevel: number,
  options: DailyDropOptions,
): Promise<GameItem[]> {
  const {
    now = new Date(),
    itemCount = 6,
    generationMap,
    mintValueMultiplier = 1,
    debug = false,
    useRawRarityMap = false,
    source = "daily drop",
    itemLevel = 1,
    conditionMinimum = 0,
    expiresAt,
    status = "unclaimed",
  } = options;
  const metadata = await database
    .collection<{ _id: string; loot_data: LootData }>("metadata")
    .findOne({ _id: "loot-data" });
  if (!metadata) {
    throw new Error("Loot metadata has not been seeded.");
  }

  const attributes = await database
    .collection<ItemAttribute>("attributes")
    .find({ active: true })
    .toArray();
  if (attributes.length === 0) {
    throw new Error("Artwork attributes have not been seeded.");
  }
  const [rendererSettings, playerSupporterStatus, settings, player] = await Promise.all([
    getCardRendererSettings(database),
    getPlayerSupporterStatus(database, playerId),
    getGameplaySettings(database),
    database.collection<{
      _id: string;
      profile?: { view_settings?: { enableReveals?: boolean } };
    }>("players").findOne(
      { _id: playerId },
      { projection: { "profile.view_settings.enableReveals": 1 } },
    ),
  ]);
  const cardStyleWeights = getSupporterAdjustedCardStyleWeights(
    generationMap.cardStyles,
    rendererSettings.supporterRendererIds,
    isSupporterStatusAtLeast(playerSupporterStatus, "uncommon"),
  );

  const rarityMap = getConfiguredRarityMap(
    playerLevel,
    metadata.loot_data,
    generationMap.rarity,
    useRawRarityMap,
  );
  const foilProbability = normalizeProbability(generationMap.foil ?? 0.005);
  const mintProbability = normalizeProbability(generationMap.mint ?? 0);
  const unlockedProbability = normalizeProbability(
    generationMap.unlocked ?? 0.05,
  );
  const misprintProbability = normalizeProbability(
    generationMap.misprint ?? metadata.loot_data.global_misprint_chance,
  );
  const cardStyleProbability = normalizeProbability(
    generationMap.cardStyle ?? 0,
  );
  const seasonalArtworkScalar = normalizeGenerationScalar(
    generationMap.seasonal ?? 1,
  );
  const artworks = await database
    .collection<Artwork>("artworks")
    .find({ active: true })
    .toArray();
  const activeArtworks = filterActiveArtworks(artworks);
  const effectIds = [
    ...new Set(
      activeArtworks
        .map((artwork) => artwork.effect_id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const effects = effectIds.length
    ? await database
        .collection<ArtworkEffect>("artwork_effects")
        .find({ _id: { $in: effectIds }, active: true })
        .toArray()
    : [];
  const effectById = new Map(effects.map((effect) => [effect._id, effect]));
  const dropChanceContext = createItemDropChanceContext(
    settings.active,
    metadata.loot_data,
    activeArtworks,
    rendererSettings.activeRendererIds,
    effects,
  );
  const artworksByRarity = new Map<ArtworkRarity, Artwork[]>();
  for (const rarity of ARTWORK_RARITIES) {
    artworksByRarity.set(
      rarity,
      activeArtworks.filter((artwork) => artwork.rarity === rarity),
    );
  }

  const items: GameItem[] = [];
  for (let index = 0; index < itemCount; index += 1) {
    const targetArtwork = options.targetArtworkId
      ? activeArtworks.find((candidate) => candidate._id === options.targetArtworkId)
      : null;
    const rarity = targetArtwork
      ? targetArtwork.rarity
      : rollAvailableRarity(
          rarityMap,
          ARTWORK_RARITIES.filter(
            (candidate) =>
              (artworksByRarity.get(candidate)?.length ?? 0) > 0,
          ),
        );
    const rarityArtworks = artworksByRarity.get(rarity) ?? [];
    const artwork =
      targetArtwork ??
      rollWeighted(
        rarityArtworks.map((candidate) => ({
          value: candidate,
          weight: getArtworkGenerationWeight(
            candidate,
            metadata.loot_data,
            seasonalArtworkScalar,
          ),
        })),
      );
    const artworkEffect = artwork.effect_id
      ? effectById.get(artwork.effect_id) ?? null
      : null;
    const item = createItem({
      artwork,
      effect: artworkEffect,
      dropChanceContext,
      attributes,
      lootData: metadata.loot_data,
      owner: playerId,
      now,
      activeRendererIds: rendererSettings.activeRendererIds,
      cardStyleProbability,
      cardStyleWeights,
      foilProbability,
      mintProbability,
      mintValueMultiplier,
      unlockedProbability,
      forceFoil:
        options.forceLegendaryMasterpieceFoil === true &&
        (artwork.rarity === "legendary" || artwork.rarity === "masterpiece"),
      forceUnlocked:
        options.forceLegendaryMasterpieceUnlocked === true &&
        (artwork.rarity === "legendary" || artwork.rarity === "masterpiece"),
      misprintProbability,
      debug,
      source,
      itemLevel,
      conditionMinimum,
      expiresAt,
      status,
    });
    item.revealed = getInitialItemRevealState(
      { ...item, artwork }, settings.active.offerRevealThresholds,
      player?.profile?.view_settings?.enableReveals !== false,
    );
    const discoveryOwner = options.discoveryPlayerId ?? (player ? playerId : null);
    item.archive_discovery_owner = discoveryOwner;
    if (discoveryOwner) {
      Object.assign(item, getArchiveAcquisitionUpdate(item));
    }
    items.push(item);
  }
  await assignItemSerialNumbers(database, items);
  await database.collection<GameItem>("items").insertMany(items);
  return items;
}

export function getArtworkGenerationWeight(
  artwork: Pick<Artwork, "_id" | "rarity" | "value_scale">,
  lootData: Pick<LootData, "seasonal_items">,
  seasonalArtworkScalar = 1,
): number {
  const baseWeight = getArtworkBaseGenerationWeight(artwork.value_scale);
  return (
    baseWeight *
    (isSeasonalArtwork(lootData, artwork)
      ? normalizeGenerationScalar(seasonalArtworkScalar)
      : 1)
  );
}

function normalizeGenerationScalar(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Generation scalar must be a non-negative number.");
  }
  return value;
}

export function rollAvailableRarity(
  rarityMap: Record<ArtworkRarity, number>,
  availableRarities: Iterable<ArtworkRarity>,
  random = Math.random,
): ArtworkRarity {
  const availableRaritySet = new Set(availableRarities);
  const available = ARTWORK_RARITIES.filter(
    (rarity) => rarityMap[rarity] > 0 && availableRaritySet.has(rarity),
  );
  if (available.length === 0) {
    throw new Error("No active artwork is available for this player's level.");
  }

  return rollWeighted(
    available.map((rarity) => ({ value: rarity, weight: rarityMap[rarity] })),
    random,
  );
}

function createItem({
  artwork,
  effect,
  dropChanceContext,
  attributes,
  lootData,
  owner,
  now,
  activeRendererIds,
  cardStyleProbability,
  cardStyleWeights,
  foilProbability,
  mintProbability,
  mintValueMultiplier,
  unlockedProbability,
  forceFoil,
  forceUnlocked,
  misprintProbability,
  debug,
  source,
  itemLevel,
  conditionMinimum,
  expiresAt,
  status,
}: {
  artwork: Artwork;
  effect: ArtworkEffect | null;
  dropChanceContext: ItemDropChanceContext;
  attributes: ItemAttribute[];
  lootData: LootData;
  owner: string;
  now: Date;
  activeRendererIds: readonly string[];
  cardStyleProbability: number;
  cardStyleWeights?: Readonly<Record<string, number>>;
  foilProbability: number;
  mintProbability: number;
  mintValueMultiplier: number;
  unlockedProbability: number;
  forceFoil: boolean;
  forceUnlocked: boolean;
  misprintProbability: number;
  debug: boolean;
  source: string;
  itemLevel: number;
  conditionMinimum: number;
  expiresAt?: string;
  status: "unclaimed" | "for_sale" | "claimed" | "auctioned";
}): GameItem {
  const generated = rollGeneratedItemProperties(
    artwork.rarity,
    {
      foil: foilProbability,
      mint: mintProbability,
      unlocked: unlockedProbability,
    },
  );
  const foil = forceFoil || generated.foil;
  const mint =
    effect?.code === "MP_PRESERVATION_MINT" ? true : generated.mint;
  const unlocked = forceUnlocked || generated.unlocked;
  const misprint = rollProbability(misprintProbability);
  const artworkOverrides = getMisprintOverrides(artwork, misprint);
  const itemArtwork = { ...artwork, ...artworkOverrides };
  const itemAttributes = getItemAttributes(
    itemArtwork,
    unlocked,
    attributes,
    effect,
  );
  const condition = getGeneratedItemCondition(mint, conditionMinimum);
  const seasonal = isSeasonalArtwork(lootData, artwork);
  const timestamp = now.toISOString();
  const cardRenderer = rollGeneratedCardRenderer(
    activeRendererIds,
    cardStyleProbability,
    Math.random,
    cardStyleWeights,
  );

  const base = {
    _id: randomUUID(),
    artwork_id: artwork._id,
    condition,
    mint,
    mint_value_multiplier: mint ? mintValueMultiplier : 1,
    attributes: itemAttributes,
    ...(cardRenderer ? { card_renderer: cardRenderer } : {}),
    original_style: true,
    owner,
    // TODO AI: Auction and trade transfers should append to this history instead of replacing it.
    transaction_history: [
      {
        type: "generation" as const,
        from_owner: null,
        to_owner: owner,
        occurred_at: timestamp,
        source,
      },
    ],
    status,
    source,
    date_created: timestamp,
    date_received: timestamp,
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    level: itemLevel,
    roll_count: 0,
    reroll_spent: 0,
    foil,
    unlocked,
    seasonal,
    lottery: 0,
    original: false,
    patreon: false,
    vintage: false,
    authenticity: {
      forgery: false,
      forgery_quality: Number(Math.random().toFixed(3)),
      liable: owner,
      liability_pending: false,
      identified: true,
      fee: 0,
      original_owner: owner,
    },
    tags: [],
    ...(Object.keys(artworkOverrides).length > 0
      ? { artwork_overrides: artworkOverrides }
      : {}),
    misprint,
    permanent: false,
    repairing: false,
    debug,
  };
  const values = calculateItemValues(base, itemArtwork, lootData);
  const dropChance = calculateItemDropChance(base, artwork, dropChanceContext);
  return {
    ...base,
    ...dropChance,
    original_drop_chance_coefficient: dropChance.drop_chance_coefficient,
    values,
    reroll_cost: getRerollCost(base, artwork.rarity, lootData),
  };
}

export function getSpecialAttributeCount(rarity: ArtworkRarity): number {
  return Math.max(ARTWORK_RARITIES.indexOf(rarity) - 1, 0);
}

export class ItemGenerationError extends Error {}

export function getItemSpecialAttributeIds(
  artwork: Artwork,
  effect?: Pick<ArtworkEffect, "effect_type" | "linked_attributes"> | null,
): string[] {
  if (artwork.rarity !== "legendary" && artwork.rarity !== "masterpiece") {
    return artwork.special_attributes ?? [];
  }
  if (!effect || effect.effect_type !== artwork.rarity) {
    throw new ItemGenerationError(
      `${artwork.rarity} artwork ${artwork._id} has no active matching effect.`,
    );
  }
  try {
    return validateArtworkEffectLinks(artwork.rarity, effect.linked_attributes);
  } catch (error) {
    throw new ItemGenerationError((error as Error).message);
  }
}

export function getItemAttributes(
  artwork: Artwork,
  itemIsUnlocked: boolean,
  allAttributes: ItemAttribute[],
  effect?: Pick<ArtworkEffect, "effect_type" | "linked_attributes"> | null,
): GameItem["attributes"] {
  const remaining = [...allAttributes];
  const result: GameItem["attributes"] = {
    locked: [],
    unlocked: [],
    special: [],
  };

  const specialAttributeIds = getItemSpecialAttributeIds(artwork, effect);
  for (const id of specialAttributeIds) {
    const index = remaining.findIndex((attribute) => attribute._id === id);
    if (index < 0) {
      throw new ItemGenerationError(
        `Artwork ${artwork._id} special attribute ${id} is unavailable.`,
      );
    }
    result.special.push({
      ...remaining.splice(index, 1)[0],
      value: rollAttributeValue(0.8),
    });
  }

  const { locked: lockedCount, unlocked: unlockedCount } =
    getItemAttributeCounts(artwork.rarity, itemIsUnlocked);
  for (let index = 0; index < lockedCount; index += 1) {
    result.locked.push({
      ...takeRandom(remaining),
      value: rollAttributeValue(0.5),
    });
  }
  for (let index = 0; index < unlockedCount; index += 1) {
    result.unlocked.push({
      ...takeRandom(remaining),
      value: rollAttributeValue(0),
    });
  }

  return result;
}

function takeRandom<T>(values: T[]): T {
  if (values.length === 0) {
    throw new Error("There are not enough active attributes to generate an item.");
  }
  return values.splice(Math.floor(Math.random() * values.length), 1)[0];
}

function getCondition(minimum: number): number {
  const tier = rollWeighted(
    [0, 1, 2, 3, 4].map((value, index) => ({
      value,
      weight: [2, 3, 3, 2, 1][index],
    })),
  );
  const raw = Number(((tier * 20 + Math.random() * 20) / 100).toFixed(2));
  return Number((minimum + raw * (1 - minimum)).toFixed(2));
}

export function getGeneratedItemCondition(
  mint: boolean,
  minimum: number,
): number {
  return mint ? 1 : getCondition(minimum);
}

export function rollAttributeValue(minimum: number): number {
  const tier = rollWeighted(
    [0, 1, 2, 3, 4].map((value, index) => ({
      value,
      weight: [1, 2, 3, 2, 1][index],
    })),
  );
  const raw = Number(((tier * 20 + Math.random() * 20) / 100).toFixed(2));
  return Number((minimum + raw * (1 - minimum)).toFixed(2));
}

function getMisprintOverrides(
  artwork: Artwork,
  misprint: boolean,
): ArtworkOverrides {
  if (!misprint) return {};
  const field = Math.random() < 0.5 ? "artist" : "title";
  const text = artwork[field];
  if (text.length > 0) {
    const index = Math.floor(Math.random() * text.length);
    return { [field]: text.slice(0, index) + text.slice(index + 1) };
  }
  return {};
}

export function calculateItemValues(
  item: Pick<
    GameItem,
    | "condition"
    | "mint"
    | "mint_value_multiplier"
    | "attributes"
    | "foil"
    | "seasonal"
    | "lottery"
    | "original"
    | "vintage"
    | "unlocked"
    | "level"
  >,
  artwork: Artwork,
  lootData: LootData,
): GameItem["values"] {
  const range = lootData.rarity_values[artwork.rarity];
  const mint = Math.floor(
    range.min + artwork.value_scale * (range.max - range.min),
  );
  const ratings = [
    ...item.attributes.locked,
    ...item.attributes.unlocked,
    ...item.attributes.special,
  ];
  const averageRating =
    ratings.length === 0
      ? 0
      : ratings.reduce((sum, attribute) => sum + (attribute.value ?? 0), 0) /
        ratings.length;
  let actual =
    mint * 0.4 +
    mint * 0.4 * item.condition +
    mint * 0.2 * (averageRating * 0.2);
  actual *= getItemValuePropertyMultiplier(item, artwork.rarity);
  actual *= 1 + item.level * 0.01;
  actual = Math.floor(actual);

  return {
    sell: Math.floor(actual * 0.8),
    purchase: Math.floor(actual * 1.5),
    actual,
    auction_min: Math.floor(actual * 0.64),
    collector: Math.floor(actual * 1.2),
    dealer: Math.floor(actual * 0.9),
  };
}

type ItemValueProperties = Pick<
  GameItem,
  | "foil"
  | "seasonal"
  | "lottery"
  | "original"
  | "vintage"
  | "unlocked"
  | "mint"
  | "mint_value_multiplier"
>;

const SEASONAL_VALUE_MULTIPLIERS: Record<ArtworkRarity, number> = {
  common: 2,
  uncommon: 3,
  rare: 4,
  legendary: 5,
  masterpiece: 6,
};

export function getItemValuePropertyMultiplier(
  item: ItemValueProperties,
  rarity: ArtworkRarity,
): number {
  let multiplier = 1;
  if (item.foil) multiplier *= 5;
  if (item.seasonal) multiplier *= SEASONAL_VALUE_MULTIPLIERS[rarity];
  if (item.lottery) multiplier *= 2 + (item.lottery * 1.5);
  if (item.original) multiplier *= 10;
  if (item.vintage) multiplier *= 2;
  if (item.unlocked) multiplier *= 1.5;
  if (item.mint) multiplier *= item.mint_value_multiplier;
  return multiplier;
}
