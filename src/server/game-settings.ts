import type { Db } from "mongodb";
import {
  GALLERY_CAMERA_HEIGHT_CM,
  GALLERY_ARTWORK_CENTER_HEIGHT_CM,
  GALLERY_OVERVIEW_DISTANCE_CM,
  GALLERY_VISITOR_SCALE,
  normalizeGalleryOverviewDistanceCm,
  normalizeGalleryVisitorScale,
  normalizeGalleryCameraHeightCm,
  normalizeGalleryArtworkCenterHeightCm,
} from "../components/gallery-layout.ts";

import {
  DEFAULT_OFFER_REVEAL_THRESHOLDS,
  type OfferRevealThresholds,
  validateOfferRevealThresholds,
} from "./offer-reveal.ts";
import {
  DROPPABLE_CARD_RENDERER_IDS,
  type DroppableCardRendererId,
} from "../components/item-cards/catalog.ts";
import {
  ARTWORK_RARITIES,
  type ArtworkRarity,
  type ItemGenerationMap,
} from "./gameplay.ts";
import {
  NPC_QUALITIES,
  type NpcQuality,
} from "./npc-gameplay.ts";

export const DEFAULT_RARITY_WEIGHTS: Record<ArtworkRarity, number> = {
  common: 15_000,
  uncommon: 5_000,
  rare: 1_000,
  legendary: 30,
  masterpiece: 1,
};

export const DEFAULT_VISITOR_RARITY_AMPLIFIERS: Record<NpcQuality, number> = {
  bronze: 0,
  silver: 0.1,
  gold: 0.2,
  platinum: 0.3,
};

const DEBUG_RARITY_WEIGHTS: Record<ArtworkRarity, number> = {
  common: 1,
  uncommon: 1,
  rare: 1,
  legendary: 1,
  masterpiece: 1,
};

export const DEFAULT_CARD_STYLE_WEIGHTS: Record<
  DroppableCardRendererId,
  number
> = {
  legacy: 1,
  arcade: 0,
  postcard: 250,
  gilded: 100,
  terminal: 200,
  prismatic: 0,
  blueprint: 150,
  zine: 30,
  celestial: 250,
  reliquary: 100,
  baseball: 200,
  minimalist: 30,
  bauhaus: 20,
  abstract: 20,
  circle: 0,
  tarot: 0,
  collectible: 65,
  skateboard: 50,
  album: 15,
  d3: 0,
  commemorative: 10,
};

const DEBUG_CARD_STYLE_WEIGHTS = Object.fromEntries(
  DROPPABLE_CARD_RENDERER_IDS.map((id) => [id, 1]),
) as Record<DroppableCardRendererId, number>;

export type GameplayConfig = {
  galleryCameraHeightCm: number;
  galleryArtworkCenterHeightCm: number;
  galleryOverviewDistanceCm: number;
  galleryVisitorScale: number;
  offerRevealThresholds: OfferRevealThresholds;
  dailyDropCount: number;
  archiveDiscoveryLimit: number;
  crateValueScalar: number;
  standardCrateCostScalar: number;
  foilCrateCostScalar: number;
  unlockedCrateCostScalar: number;
  designerCrateCostScalar: number;
  ultimateCrateCostScalar: number;
  foilCrateChanceScalar: number;
  unlockedCrateChanceScalar: number;
  artStyleCrateChanceScalar: number;
  ultimateArtStyleChanceScalar: number;
  ultimateFoilChanceScalar: number;
  ultimateUnlockedChanceScalar: number;
  ultimateMintChanceScalar: number;
  ultimateSeasonalChanceScalar: number;
  cardRendererProbability: number;
  foilProbability: number;
  mintProbability: number;
  mintValueMultiplier: number;
  unlockedProbability: number;
  galleryPayoutIntervalMinutes: number;
  displayLevelIntervalMinutes: number;
  displayLevelCap: number;
  conditionDecayIntervalMinutes: number;
  repairIntervalMinutes: number;
  repairAmount: number;
  npcSpawnIntervalMinutes: number;
  featuredArtistVisitorChance: number;
  auctionAntiSnipeExtensionMinutes: number;
  forgeryReturnWindowMinutes: number;
  forgeryReturnRefundCoefficient: number;
  npcMeetingResetIntervalMinutes: number;
  npcMeetingLimits: Record<NpcQuality, number>;
  visitorRarityAmplifiers: Record<NpcQuality, number>;
  vintageConsiderationCount: number;
  commemorateItemCount: number;
  commemorateRareSupporterBonusCount: number;
  rarityWeights: Record<ArtworkRarity, number>;
  cardStyleWeights: Record<DroppableCardRendererId, number>;
};

export type GameplayConfigName = "actual" | "debug";

export type GameplaySettings = {
  debugEnabled: boolean;
  actual: GameplayConfig;
  debug: GameplayConfig;
  activeConfigName: GameplayConfigName;
  active: GameplayConfig;
};

export const DEFAULT_ACTUAL_GAMEPLAY_CONFIG: GameplayConfig = {
  galleryCameraHeightCm: GALLERY_CAMERA_HEIGHT_CM.default,
  galleryArtworkCenterHeightCm: GALLERY_ARTWORK_CENTER_HEIGHT_CM.default,
  galleryOverviewDistanceCm: GALLERY_OVERVIEW_DISTANCE_CM.default,
  galleryVisitorScale: GALLERY_VISITOR_SCALE.default,
  offerRevealThresholds: { ...DEFAULT_OFFER_REVEAL_THRESHOLDS },
  dailyDropCount: 50,
  archiveDiscoveryLimit: 100,
  crateValueScalar: 1.8,
  standardCrateCostScalar: 1,
  foilCrateCostScalar: 1.5,
  unlockedCrateCostScalar: 1.2,
  designerCrateCostScalar: 2,
  ultimateCrateCostScalar: 3,
  foilCrateChanceScalar: 5,
  unlockedCrateChanceScalar: 5,
  artStyleCrateChanceScalar: 5,
  ultimateArtStyleChanceScalar: 3,
  ultimateFoilChanceScalar: 5,
  ultimateUnlockedChanceScalar: 5,
  ultimateMintChanceScalar: 5,
  ultimateSeasonalChanceScalar: 5,
  cardRendererProbability: 0.05,
  foilProbability: 0.01,
  mintProbability: 0.005,
  mintValueMultiplier: 2,
  unlockedProbability: 0.05,
  galleryPayoutIntervalMinutes: 10,
  displayLevelIntervalMinutes: 60,
  displayLevelCap: 20,
  conditionDecayIntervalMinutes: 60,
  repairIntervalMinutes: 60,
  repairAmount: 0.1,
  npcSpawnIntervalMinutes: 1,
  featuredArtistVisitorChance: 0.25,
  auctionAntiSnipeExtensionMinutes: 5,
  forgeryReturnWindowMinutes: 10,
  forgeryReturnRefundCoefficient: 0.9,
  npcMeetingResetIntervalMinutes: 1_440,
  npcMeetingLimits: {
    bronze: 120,
    silver: 100,
    gold: 80,
    platinum: 60,
  },
  visitorRarityAmplifiers: { ...DEFAULT_VISITOR_RARITY_AMPLIFIERS },
  vintageConsiderationCount: 10,
  commemorateItemCount: 4,
  commemorateRareSupporterBonusCount: 8,
  rarityWeights: DEFAULT_RARITY_WEIGHTS,
  cardStyleWeights: DEFAULT_CARD_STYLE_WEIGHTS,
};

export const DEFAULT_DEBUG_GAMEPLAY_CONFIG: GameplayConfig = {
  galleryCameraHeightCm: GALLERY_CAMERA_HEIGHT_CM.default,
  galleryArtworkCenterHeightCm: GALLERY_ARTWORK_CENTER_HEIGHT_CM.default,
  galleryOverviewDistanceCm: GALLERY_OVERVIEW_DISTANCE_CM.default,
  galleryVisitorScale: GALLERY_VISITOR_SCALE.default,
  offerRevealThresholds: { ...DEFAULT_OFFER_REVEAL_THRESHOLDS },
  dailyDropCount: 20,
  archiveDiscoveryLimit: 100,
  crateValueScalar: 1,
  standardCrateCostScalar: 1,
  foilCrateCostScalar: 1,
  unlockedCrateCostScalar: 1,
  designerCrateCostScalar: 1,
  ultimateCrateCostScalar: 1,
  foilCrateChanceScalar: 3,
  unlockedCrateChanceScalar: 3,
  artStyleCrateChanceScalar: 3,
  ultimateArtStyleChanceScalar: 3,
  ultimateFoilChanceScalar: 3,
  ultimateUnlockedChanceScalar: 3,
  ultimateMintChanceScalar: 3,
  ultimateSeasonalChanceScalar: 3,
  cardRendererProbability: 0.25,
  foilProbability: 0.5,
  mintProbability: 0.25,
  mintValueMultiplier: 2,
  unlockedProbability: 0.5,
  galleryPayoutIntervalMinutes: 1,
  displayLevelIntervalMinutes: 1,
  displayLevelCap: 20,
  conditionDecayIntervalMinutes: 1,
  repairIntervalMinutes: 1,
  repairAmount: 0.1,
  npcSpawnIntervalMinutes: 1,
  featuredArtistVisitorChance: 0.25,
  auctionAntiSnipeExtensionMinutes: 5,
  forgeryReturnWindowMinutes: 10,
  forgeryReturnRefundCoefficient: 0.9,
  npcMeetingResetIntervalMinutes: 1,
  npcMeetingLimits: {
    bronze: 120,
    silver: 100,
    gold: 80,
    platinum: 60,
  },
  visitorRarityAmplifiers: { ...DEFAULT_VISITOR_RARITY_AMPLIFIERS },
  vintageConsiderationCount: 10,
  commemorateItemCount: 4,
  commemorateRareSupporterBonusCount: 8,
  rarityWeights: DEBUG_RARITY_WEIGHTS,
  cardStyleWeights: DEBUG_CARD_STYLE_WEIGHTS,
};

export function getGameplayGenerationMap(
  config: GameplayConfig,
): Pick<
  ItemGenerationMap,
  "rarity" | "foil" | "mint" | "unlocked" | "cardStyle" | "cardStyles"
> {
  return {
    rarity: config.rarityWeights,
    foil: config.foilProbability,
    mint: config.mintProbability,
    unlocked: config.unlockedProbability,
    cardStyle: config.cardRendererProbability,
    cardStyles: config.cardStyleWeights,
  };
}

type StoredGameplayConfig = {
  gallery_camera_height_cm?: number;
  gallery_artwork_center_height_cm?: number;
  gallery_overview_distance_cm?: number;
  gallery_zoom_distance_cm?: number;
  gallery_visitor_scale?: number;
  offer_reveal_thresholds?: OfferRevealThresholds;
  daily_drop_count?: number;
  archive_discovery_limit?: number;
  crate_value_scalar?: number;
  standard_crate_cost_scalar?: number;
  foil_crate_cost_scalar?: number;
  unlocked_crate_cost_scalar?: number;
  designer_crate_cost_scalar?: number;
  ultimate_crate_cost_scalar?: number;
  foil_crate_chance_scalar?: number;
  unlocked_crate_chance_scalar?: number;
  art_style_crate_chance_scalar?: number;
  ultimate_art_style_chance_scalar?: number;
  ultimate_foil_chance_scalar?: number;
  ultimate_unlocked_chance_scalar?: number;
  ultimate_mint_chance_scalar?: number;
  ultimate_seasonal_chance_scalar?: number;
  card_renderer_probability?: number;
  foil_probability?: number;
  mint_probability?: number;
  mint_value_multiplier?: number;
  unlocked_probability?: number;
  gallery_payout_interval_minutes?: number;
  display_level_interval_minutes?: number;
  display_level_cap?: number;
  condition_decay_interval_minutes?: number;
  repair_interval_minutes?: number;
  repair_amount?: number;
  npc_spawn_interval_minutes?: number;
  featured_artist_visitor_chance?: number;
  auction_anti_snipe_extension_minutes?: number;
  forgery_return_window_minutes?: number;
  forgery_return_refund_coefficient?: number;
  npc_meeting_reset_interval_minutes?: number;
  npc_meeting_limits?: Partial<Record<NpcQuality, number>>;
  visitor_rarity_amplifiers?: Partial<Record<NpcQuality, number>>;
  vintage_consideration_count?: number;
  commemorate_item_count?: number;
  commemorate_rare_supporter_bonus_count?: number;
  rarity_weights?: Partial<Record<ArtworkRarity, number>>;
  card_style_weights?: Partial<Record<DroppableCardRendererId, number>>;
};

type GameplaySettingsDocument = {
  _id: string;
  gameplay?: StoredGameplayConfig & {
    debug_enabled?: boolean;
    configs?: {
      actual?: StoredGameplayConfig;
      debug?: StoredGameplayConfig;
    };
  };
};

export async function getGameplaySettings(
  database: Db,
): Promise<GameplaySettings> {
  const document = await database
    .collection<GameplaySettingsDocument>("metadata")
    .findOne({ _id: "gameplay-settings" });
  const gameplay = document?.gameplay;
  const actual = readConfig(
    gameplay?.configs?.actual ?? gameplay,
    DEFAULT_ACTUAL_GAMEPLAY_CONFIG,
  );
  const debug = readConfig(
    gameplay?.configs?.debug,
    DEFAULT_DEBUG_GAMEPLAY_CONFIG,
  );
  const debugEnabled = gameplay?.debug_enabled ?? false;

  return {
    debugEnabled,
    actual,
    debug,
    activeConfigName: debugEnabled ? "debug" : "actual",
    active: debugEnabled ? debug : actual,
  };
}

export function toStoredGameplayConfig(
  config: GameplayConfig,
): Required<Omit<StoredGameplayConfig, "gallery_zoom_distance_cm">> {
  return {
    gallery_camera_height_cm: config.galleryCameraHeightCm,
    gallery_artwork_center_height_cm: config.galleryArtworkCenterHeightCm,
    gallery_overview_distance_cm: config.galleryOverviewDistanceCm,
    gallery_visitor_scale: config.galleryVisitorScale,
    offer_reveal_thresholds: { ...config.offerRevealThresholds },
    daily_drop_count: config.dailyDropCount,
    archive_discovery_limit: config.archiveDiscoveryLimit,
    crate_value_scalar: config.crateValueScalar,
    standard_crate_cost_scalar: config.standardCrateCostScalar,
    foil_crate_cost_scalar: config.foilCrateCostScalar,
    unlocked_crate_cost_scalar: config.unlockedCrateCostScalar,
    designer_crate_cost_scalar: config.designerCrateCostScalar,
    ultimate_crate_cost_scalar: config.ultimateCrateCostScalar,
    foil_crate_chance_scalar: config.foilCrateChanceScalar,
    unlocked_crate_chance_scalar: config.unlockedCrateChanceScalar,
    art_style_crate_chance_scalar: config.artStyleCrateChanceScalar,
    ultimate_art_style_chance_scalar:
      config.ultimateArtStyleChanceScalar,
    ultimate_foil_chance_scalar: config.ultimateFoilChanceScalar,
    ultimate_unlocked_chance_scalar: config.ultimateUnlockedChanceScalar,
    ultimate_mint_chance_scalar: config.ultimateMintChanceScalar,
    ultimate_seasonal_chance_scalar: config.ultimateSeasonalChanceScalar,
    card_renderer_probability: config.cardRendererProbability,
    foil_probability: config.foilProbability,
    mint_probability: config.mintProbability,
    mint_value_multiplier: config.mintValueMultiplier,
    unlocked_probability: config.unlockedProbability,
    gallery_payout_interval_minutes: config.galleryPayoutIntervalMinutes,
    display_level_interval_minutes: config.displayLevelIntervalMinutes,
    display_level_cap: config.displayLevelCap,
    condition_decay_interval_minutes: config.conditionDecayIntervalMinutes,
    repair_interval_minutes: config.repairIntervalMinutes,
    repair_amount: config.repairAmount,
    npc_spawn_interval_minutes: config.npcSpawnIntervalMinutes,
    featured_artist_visitor_chance: config.featuredArtistVisitorChance,
    auction_anti_snipe_extension_minutes:
      config.auctionAntiSnipeExtensionMinutes,
    forgery_return_window_minutes: config.forgeryReturnWindowMinutes,
    forgery_return_refund_coefficient: config.forgeryReturnRefundCoefficient,
    npc_meeting_reset_interval_minutes: config.npcMeetingResetIntervalMinutes,
    npc_meeting_limits: config.npcMeetingLimits,
    visitor_rarity_amplifiers: config.visitorRarityAmplifiers,
    vintage_consideration_count: config.vintageConsiderationCount,
    commemorate_item_count: config.commemorateItemCount,
    commemorate_rare_supporter_bonus_count:
      config.commemorateRareSupporterBonusCount,
    rarity_weights: config.rarityWeights,
    card_style_weights: config.cardStyleWeights,
  };
}

export function validateGameplayConfig(
  input: unknown,
):
  | { ok: true; value: GameplayConfig }
  | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Gameplay configuration must be an object." };
  }
  const config = input as Record<string, unknown>;
  const offerRevealThresholds = validateOfferRevealThresholds(config.offerRevealThresholds);
  if (!offerRevealThresholds.ok) return offerRevealThresholds;
  const integerFields = [
    ["galleryCameraHeightCm", "Gallery camera height (cm)", GALLERY_CAMERA_HEIGHT_CM.min, GALLERY_CAMERA_HEIGHT_CM.max],
    ["galleryArtworkCenterHeightCm", "Gallery artwork centerline height (cm)", GALLERY_ARTWORK_CENTER_HEIGHT_CM.min, GALLERY_ARTWORK_CENTER_HEIGHT_CM.max],
    ["galleryOverviewDistanceCm", "Gallery overview distance (cm)", GALLERY_OVERVIEW_DISTANCE_CM.min, GALLERY_OVERVIEW_DISTANCE_CM.max],
    ["dailyDropCount", "Daily drop count", 1, 100],
    ["archiveDiscoveryLimit", "Discovery retention limit", 1, Number.MAX_SAFE_INTEGER - 1],
    ["galleryPayoutIntervalMinutes", "Gallery payout interval", 1, 1_440],
    ["displayLevelIntervalMinutes", "Display level interval", 1, 10_080],
    ["displayLevelCap", "Display level cap", 1, 1_000],
    ["conditionDecayIntervalMinutes", "Condition decay interval", 1, 10_080],
    ["repairIntervalMinutes", "Repair interval", 1, 10_080],
    ["npcSpawnIntervalMinutes", "NPC spawn interval", 1, 10_080],
    ["auctionAntiSnipeExtensionMinutes", "Auction anti-snipe extension", 1, 1_440],
    ["forgeryReturnWindowMinutes", "Forgery return window", 0, 1_440],
    [
      "npcMeetingResetIntervalMinutes",
      "Visitor meeting reset interval",
      1,
      10_080,
    ],
    ["vintageConsiderationCount", "Vintage consideration count", 1, 100],
    ["commemorateItemCount", "Commemorate item count", 1, 100],
    [
      "commemorateRareSupporterBonusCount",
      "Rare supporter commemorate bonus",
      0,
      100,
    ],
  ] as const;
  const values: Record<string, number> = {};
  for (const [key, label, min, max] of integerFields) {
    const value = Number(config[key]);
    if (!Number.isInteger(value) || value < min || value > max) {
      return {
        ok: false,
        error: `${label} must be an integer from ${min.toLocaleString()} to ${max.toLocaleString()}.`,
      };
    }
    values[key] = value;
  }

  const galleryVisitorScale = Number(config.galleryVisitorScale);
  if (!Number.isFinite(galleryVisitorScale)
    || galleryVisitorScale < GALLERY_VISITOR_SCALE.min
    || galleryVisitorScale > GALLERY_VISITOR_SCALE.max) {
    return {
      ok: false,
      error: `Gallery visitor scale must be a number from ${GALLERY_VISITOR_SCALE.min} to ${GALLERY_VISITOR_SCALE.max}.`,
    };
  }

  const probabilityFields = [
    ["cardRendererProbability", "Card renderer probability"],
    ["foilProbability", "Foil probability"],
    ["mintProbability", "Mint probability"],
    ["unlockedProbability", "Unlocked probability"],
    ["featuredArtistVisitorChance", "Featured artist visitor chance"],
    ["forgeryReturnRefundCoefficient", "Forgery return refund coefficient"],
  ] as const;
  const probabilities: Record<string, number> = {};
  for (const [key, label] of probabilityFields) {
    const value = Number(config[key] ?? (key === "featuredArtistVisitorChance" ? 0.25 : undefined));
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      return {
        ok: false,
        error: `${label} must be a number from 0 to 1.`,
      };
    }
    probabilities[key] = value;
  }
  const mintValueMultiplier = Number(config.mintValueMultiplier);
  if (
    !Number.isFinite(mintValueMultiplier) ||
    mintValueMultiplier < 1 ||
    mintValueMultiplier > 1_000
  ) {
    return {
      ok: false,
      error: "Mint value multiplier must be a number from 1 to 1,000.",
    };
  }
  const crateValueScalar = Number(config.crateValueScalar);
  if (
    !Number.isFinite(crateValueScalar) ||
    crateValueScalar < 0.01 ||
    crateValueScalar > 10_000
  ) {
    return {
      ok: false,
      error: "Crate value scalar must be a number from 0.01 to 10,000.",
    };
  }
  const crateCostScalarFields = [
    ["standardCrateCostScalar", "Standard crate cost scalar"],
    ["foilCrateCostScalar", "Foil crate cost scalar"],
    ["unlockedCrateCostScalar", "Unlocked crate cost scalar"],
    ["designerCrateCostScalar", "Designer crate cost scalar"],
    ["ultimateCrateCostScalar", "Ultimate crate cost scalar"],
  ] as const;
  const crateCostScalars: Record<string, number> = {};
  for (const [key, label] of crateCostScalarFields) {
    const value = Number(config[key]);
    if (!Number.isFinite(value) || value < 0.01 || value > 1_000) {
      return {
        ok: false,
        error: `${label} must be a number from 0.01 to 1,000.`,
      };
    }
    crateCostScalars[key] = value;
  }
  const crateChanceScalarFields = [
    ["foilCrateChanceScalar", "Foil crate chance scalar"],
    ["unlockedCrateChanceScalar", "Unlocked crate chance scalar"],
    ["artStyleCrateChanceScalar", "Designer crate art style chance scalar"],
    [
      "ultimateArtStyleChanceScalar",
      "Ultimate crate art style chance scalar",
    ],
    ["ultimateFoilChanceScalar", "Ultimate crate foil chance scalar"],
    ["ultimateUnlockedChanceScalar", "Ultimate crate unlocked chance scalar"],
    ["ultimateMintChanceScalar", "Ultimate crate Mint chance scalar"],
    ["ultimateSeasonalChanceScalar", "Ultimate crate seasonal chance scalar"],
  ] as const;
  const crateChanceScalars: Record<string, number> = {};
  for (const [key, label] of crateChanceScalarFields) {
    const value = Number(config[key]);
    if (!Number.isFinite(value) || value < 0 || value > 1_000) {
      return {
        ok: false,
        error: `${label} must be a number from 0 to 1,000.`,
      };
    }
    crateChanceScalars[key] = value;
  }
  if (crateChanceScalars.ultimateSeasonalChanceScalar < 0.01) {
    return {
      ok: false,
      error:
        "Ultimate crate seasonal chance scalar must be a number from 0.01 to 1,000.",
    };
  }
  const repairAmount = Number(config.repairAmount);
  if (
    !Number.isFinite(repairAmount) ||
    repairAmount < 0.01 ||
    repairAmount > 1
  ) {
    return {
      ok: false,
      error: "Repair amount must be from 0.01 to 1.",
    };
  }

  const rarityWeights = validateRarityWeights(config.rarityWeights);
  if (!rarityWeights.ok) return rarityWeights;
  const cardStyleWeights = validateCardStyleWeights(config.cardStyleWeights);
  if (!cardStyleWeights.ok) return cardStyleWeights;
  const npcMeetingLimits = validateNpcMeetingLimits(config.npcMeetingLimits);
  if (!npcMeetingLimits.ok) return npcMeetingLimits;
  const visitorRarityAmplifiers = validateVisitorRarityAmplifiers(
    config.visitorRarityAmplifiers,
  );
  if (!visitorRarityAmplifiers.ok) return visitorRarityAmplifiers;

  return {
    ok: true,
    value: {
      galleryCameraHeightCm: values.galleryCameraHeightCm,
      galleryArtworkCenterHeightCm: values.galleryArtworkCenterHeightCm,
      galleryOverviewDistanceCm: values.galleryOverviewDistanceCm,
      galleryVisitorScale,
      offerRevealThresholds: offerRevealThresholds.value,
      dailyDropCount: values.dailyDropCount,
      archiveDiscoveryLimit: values.archiveDiscoveryLimit,
      crateValueScalar,
      standardCrateCostScalar: crateCostScalars.standardCrateCostScalar,
      foilCrateCostScalar: crateCostScalars.foilCrateCostScalar,
      unlockedCrateCostScalar: crateCostScalars.unlockedCrateCostScalar,
      designerCrateCostScalar: crateCostScalars.designerCrateCostScalar,
      ultimateCrateCostScalar: crateCostScalars.ultimateCrateCostScalar,
      foilCrateChanceScalar: crateChanceScalars.foilCrateChanceScalar,
      unlockedCrateChanceScalar:
        crateChanceScalars.unlockedCrateChanceScalar,
      artStyleCrateChanceScalar:
        crateChanceScalars.artStyleCrateChanceScalar,
      ultimateArtStyleChanceScalar:
        crateChanceScalars.ultimateArtStyleChanceScalar,
      ultimateFoilChanceScalar:
        crateChanceScalars.ultimateFoilChanceScalar,
      ultimateUnlockedChanceScalar:
        crateChanceScalars.ultimateUnlockedChanceScalar,
      ultimateMintChanceScalar:
        crateChanceScalars.ultimateMintChanceScalar,
      ultimateSeasonalChanceScalar:
        crateChanceScalars.ultimateSeasonalChanceScalar,
      cardRendererProbability: probabilities.cardRendererProbability,
      foilProbability: probabilities.foilProbability,
      mintProbability: probabilities.mintProbability,
      mintValueMultiplier,
      unlockedProbability: probabilities.unlockedProbability,
      galleryPayoutIntervalMinutes: values.galleryPayoutIntervalMinutes,
      displayLevelIntervalMinutes: values.displayLevelIntervalMinutes,
      displayLevelCap: values.displayLevelCap,
      conditionDecayIntervalMinutes: values.conditionDecayIntervalMinutes,
      repairIntervalMinutes: values.repairIntervalMinutes,
      repairAmount,
      npcSpawnIntervalMinutes: values.npcSpawnIntervalMinutes,
      featuredArtistVisitorChance: probabilities.featuredArtistVisitorChance,
      auctionAntiSnipeExtensionMinutes: values.auctionAntiSnipeExtensionMinutes,
      forgeryReturnWindowMinutes: values.forgeryReturnWindowMinutes,
      forgeryReturnRefundCoefficient: probabilities.forgeryReturnRefundCoefficient,
      npcMeetingResetIntervalMinutes: values.npcMeetingResetIntervalMinutes,
      npcMeetingLimits: npcMeetingLimits.value,
      visitorRarityAmplifiers: visitorRarityAmplifiers.value,
      vintageConsiderationCount: values.vintageConsiderationCount,
      commemorateItemCount: values.commemorateItemCount,
      commemorateRareSupporterBonusCount:
        values.commemorateRareSupporterBonusCount,
      rarityWeights: rarityWeights.value,
      cardStyleWeights: cardStyleWeights.value,
    },
  };
}

export function validateRarityWeights(
  input: unknown,
):
  | { ok: true; value: Record<ArtworkRarity, number> }
  | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Rarity weights must be a JSON object." };
  }

  const record = input as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(
    (key) => !ARTWORK_RARITIES.includes(key as ArtworkRarity),
  );
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      error: `Unknown rarity keys: ${unknownKeys.join(", ")}.`,
    };
  }

  const weights = {} as Record<ArtworkRarity, number>;
  let total = 0;
  for (const rarity of ARTWORK_RARITIES) {
    const weight = record[rarity];
    if (
      typeof weight !== "number" ||
      !Number.isFinite(weight) ||
      weight < 0 ||
      weight > 1_000_000_000
    ) {
      return {
        ok: false,
        error: `The ${rarity} weight must be a number from 0 to 1,000,000,000.`,
      };
    }
    weights[rarity] = weight;
    total += weight;
  }

  if (total <= 0) {
    return {
      ok: false,
      error: "At least one rarity weight must be greater than zero.",
    };
  }

  return { ok: true, value: weights };
}

export function validateCardStyleWeights(
  input: unknown,
):
  | { ok: true; value: Record<DroppableCardRendererId, number> }
  | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Card style weights must be a JSON object." };
  }

  const record = input as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(
    (key) =>
      !DROPPABLE_CARD_RENDERER_IDS.includes(
        key as DroppableCardRendererId,
      ),
  );
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      error: `Unknown card style keys: ${unknownKeys.join(", ")}.`,
    };
  }

  const weights = {} as Record<DroppableCardRendererId, number>;
  let total = 0;
  for (const rendererId of DROPPABLE_CARD_RENDERER_IDS) {
    const weight = record[rendererId];
    if (
      typeof weight !== "number" ||
      !Number.isFinite(weight) ||
      weight < 0 ||
      weight > 1_000_000_000
    ) {
      return {
        ok: false,
        error: `The ${rendererId} card style weight must be a number from 0 to 1,000,000,000.`,
      };
    }
    weights[rendererId] = weight;
    total += weight;
  }

  if (total <= 0) {
    return {
      ok: false,
      error: "At least one card style weight must be greater than zero.",
    };
  }

  return { ok: true, value: weights };
}

function readConfig(
  stored: StoredGameplayConfig | undefined,
  defaults: GameplayConfig,
): GameplayConfig {
  const thresholds = validateOfferRevealThresholds(stored?.offer_reveal_thresholds);
  const discoveryLimit = stored?.archive_discovery_limit;
  return {
    galleryCameraHeightCm: normalizeGalleryCameraHeightCm(stored?.gallery_camera_height_cm),
    galleryArtworkCenterHeightCm: normalizeGalleryArtworkCenterHeightCm(stored?.gallery_artwork_center_height_cm),
    galleryOverviewDistanceCm: normalizeGalleryOverviewDistanceCm(stored?.gallery_overview_distance_cm ?? stored?.gallery_zoom_distance_cm),
    galleryVisitorScale: normalizeGalleryVisitorScale(stored?.gallery_visitor_scale),
    offerRevealThresholds: thresholds.ok
      ? thresholds.value
      : { ...defaults.offerRevealThresholds },
    dailyDropCount: stored?.daily_drop_count ?? defaults.dailyDropCount,
    archiveDiscoveryLimit: typeof discoveryLimit === "number" &&
      Number.isSafeInteger(discoveryLimit) && discoveryLimit > 0 && discoveryLimit < Number.MAX_SAFE_INTEGER
      ? discoveryLimit : defaults.archiveDiscoveryLimit,
    crateValueScalar:
      stored?.crate_value_scalar ?? defaults.crateValueScalar,
    standardCrateCostScalar:
      stored?.standard_crate_cost_scalar ??
      defaults.standardCrateCostScalar,
    foilCrateCostScalar:
      stored?.foil_crate_cost_scalar ?? defaults.foilCrateCostScalar,
    unlockedCrateCostScalar:
      stored?.unlocked_crate_cost_scalar ??
      defaults.unlockedCrateCostScalar,
    designerCrateCostScalar:
      stored?.designer_crate_cost_scalar ??
      defaults.designerCrateCostScalar,
    ultimateCrateCostScalar:
      stored?.ultimate_crate_cost_scalar ??
      defaults.ultimateCrateCostScalar,
    foilCrateChanceScalar:
      stored?.foil_crate_chance_scalar ?? defaults.foilCrateChanceScalar,
    unlockedCrateChanceScalar:
      stored?.unlocked_crate_chance_scalar ??
      defaults.unlockedCrateChanceScalar,
    artStyleCrateChanceScalar:
      stored?.art_style_crate_chance_scalar ??
      defaults.artStyleCrateChanceScalar,
    ultimateArtStyleChanceScalar:
      stored?.ultimate_art_style_chance_scalar ??
      defaults.ultimateArtStyleChanceScalar,
    ultimateFoilChanceScalar:
      stored?.ultimate_foil_chance_scalar ??
      defaults.ultimateFoilChanceScalar,
    ultimateUnlockedChanceScalar:
      stored?.ultimate_unlocked_chance_scalar ??
      defaults.ultimateUnlockedChanceScalar,
    ultimateMintChanceScalar:
      stored?.ultimate_mint_chance_scalar ??
      defaults.ultimateMintChanceScalar,
    ultimateSeasonalChanceScalar:
      stored?.ultimate_seasonal_chance_scalar ??
      defaults.ultimateSeasonalChanceScalar,
    cardRendererProbability:
      stored?.card_renderer_probability ?? defaults.cardRendererProbability,
    foilProbability:
      stored?.foil_probability ?? defaults.foilProbability,
    mintProbability:
      stored?.mint_probability ?? defaults.mintProbability,
    mintValueMultiplier:
      stored?.mint_value_multiplier ?? defaults.mintValueMultiplier,
    unlockedProbability:
      stored?.unlocked_probability ?? defaults.unlockedProbability,
    galleryPayoutIntervalMinutes:
      stored?.gallery_payout_interval_minutes ??
      defaults.galleryPayoutIntervalMinutes,
    displayLevelIntervalMinutes:
      stored?.display_level_interval_minutes ??
      defaults.displayLevelIntervalMinutes,
    displayLevelCap:
      stored?.display_level_cap ?? defaults.displayLevelCap,
    conditionDecayIntervalMinutes:
      stored?.condition_decay_interval_minutes ??
      defaults.conditionDecayIntervalMinutes,
    repairIntervalMinutes:
      stored?.repair_interval_minutes ?? defaults.repairIntervalMinutes,
    repairAmount: stored?.repair_amount ?? defaults.repairAmount,
    npcSpawnIntervalMinutes:
      stored?.npc_spawn_interval_minutes ??
      defaults.npcSpawnIntervalMinutes,
    featuredArtistVisitorChance:
      stored?.featured_artist_visitor_chance ?? defaults.featuredArtistVisitorChance,
    auctionAntiSnipeExtensionMinutes:
      stored?.auction_anti_snipe_extension_minutes ??
      defaults.auctionAntiSnipeExtensionMinutes,
    forgeryReturnWindowMinutes:
      stored?.forgery_return_window_minutes ?? defaults.forgeryReturnWindowMinutes,
    forgeryReturnRefundCoefficient:
      stored?.forgery_return_refund_coefficient ?? defaults.forgeryReturnRefundCoefficient,
    npcMeetingResetIntervalMinutes:
      stored?.npc_meeting_reset_interval_minutes ??
      defaults.npcMeetingResetIntervalMinutes,
    npcMeetingLimits: {
      ...defaults.npcMeetingLimits,
      ...stored?.npc_meeting_limits,
    },
    visitorRarityAmplifiers: {
      ...defaults.visitorRarityAmplifiers,
      ...stored?.visitor_rarity_amplifiers,
    },
    vintageConsiderationCount:
      stored?.vintage_consideration_count ??
      defaults.vintageConsiderationCount,
    commemorateItemCount:
      stored?.commemorate_item_count ?? defaults.commemorateItemCount,
    commemorateRareSupporterBonusCount:
      stored?.commemorate_rare_supporter_bonus_count ??
      defaults.commemorateRareSupporterBonusCount,
    rarityWeights: {
      ...defaults.rarityWeights,
      ...stored?.rarity_weights,
    },
    cardStyleWeights: {
      ...defaults.cardStyleWeights,
      ...stored?.card_style_weights,
    },
  };
}

function validateNpcMeetingLimits(
  input: unknown,
):
  | { ok: true; value: Record<NpcQuality, number> }
  | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Visitor meeting limits must be an object." };
  }
  const record = input as Record<string, unknown>;
  const qualities = ["bronze", "silver", "gold", "platinum"] as const;
  const unknownKeys = Object.keys(record).filter(
    (key) => !qualities.includes(key as NpcQuality),
  );
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      error: `Unknown visitor quality keys: ${unknownKeys.join(", ")}.`,
    };
  }
  const limits = {} as Record<NpcQuality, number>;
  for (const quality of qualities) {
    const value = Number(record[quality]);
    if (!Number.isInteger(value) || value < 1 || value > 10_000) {
      return {
        ok: false,
        error: `${quality} visitor limit must be an integer from 1 to 10,000.`,
      };
    }
    limits[quality] = value;
  }
  return { ok: true, value: limits };
}

export function validateVisitorRarityAmplifiers(
  input: unknown,
):
  | { ok: true; value: Record<NpcQuality, number> }
  | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      ok: false,
      error: "Visitor rarity amplifiers must be a JSON object.",
    };
  }
  const record = input as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(
    (key) => !NPC_QUALITIES.includes(key as NpcQuality),
  );
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      error: `Unknown visitor quality keys: ${unknownKeys.join(", ")}.`,
    };
  }

  const amplifiers = {} as Record<NpcQuality, number>;
  for (const quality of NPC_QUALITIES) {
    const value = record[quality];
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 1_000
    ) {
      return {
        ok: false,
        error: `The ${quality} visitor rarity amplifier must be a number from 0 to 1,000.`,
      };
    }
    amplifiers[quality] = value;
  }
  return { ok: true, value: amplifiers };
}
