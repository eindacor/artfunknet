import { randomUUID } from "node:crypto";
import type { AnyBulkWriteOperation, Db } from "mongodb";

import type { ArtworkEffect } from "./artwork-effects.ts";
import {
  getCardRendererSettings,
  getCardStyleProbabilities,
} from "./card-renderer-settings.ts";
import { getGameplaySettings, type GameplayConfig } from "./game-settings.ts";
import {
  ARTWORK_RARITIES,
  calculateItemValues,
  getArtworkGenerationWeight,
  getRarityMap,
  PLAYER_LEVEL_MAX,
  type Artwork,
  type ArtworkRarity,
  type GameItem,
  type LootData,
} from "./gameplay.ts";
import { MASTERPIECE_EFFECT_CODES } from "./masterpiece-effects.ts";
import { formatItemDropChance } from "./item-drop-chance-format.ts";
import { getRerollCost } from "./item-reroll.ts";

type DropChanceItem = Pick<
  GameItem,
  "foil" | "unlocked" | "mint" | "seasonal" | "card_renderer"
> & { odds?: string };

export type ItemDropChanceContext = {
  rarity: Record<ArtworkRarity, number>;
  artworkCounts: Record<ArtworkRarity, number>;
  artworkProbabilities: ReadonlyMap<string, number>;
  foil: number;
  unlocked: number;
  mint: number;
  artStyle: number;
  styles: Readonly<Record<string, number>>;
  guaranteedMintEffectIds: ReadonlySet<string>;
};

export function createItemDropChanceContext(
  config: GameplayConfig,
  lootData: LootData,
  artworks: readonly Pick<Artwork, "_id" | "rarity" | "active" | "value_scale">[],
  activeRendererIds: readonly string[],
  effects: readonly Pick<ArtworkEffect, "_id" | "active" | "code" | "effect_type">[] = [],
): ItemDropChanceContext {
  const artworkCounts = Object.fromEntries(
    ARTWORK_RARITIES.map((rarity) => [rarity, 0]),
  ) as Record<ArtworkRarity, number>;
  const weightTotals = { ...artworkCounts };
  const weights = artworks.filter(artwork => artwork.active).map(artwork => {
    const weight = getArtworkGenerationWeight(artwork, lootData);
    artworkCounts[artwork.rarity] += 1;
    weightTotals[artwork.rarity] += weight;
    return { artwork, weight };
  });
  return {
    rarity: getRarityMap(PLAYER_LEVEL_MAX, lootData, config.rarityWeights),
    artworkCounts,
    artworkProbabilities: new Map(weights.map(({ artwork, weight }) => [
      artwork._id,
      weightTotals[artwork.rarity] > 0 ? weight / weightTotals[artwork.rarity] : 0,
    ])),
    foil: config.foilProbability,
    unlocked: config.unlockedProbability,
    mint: config.mintProbability,
    artStyle: config.cardRendererProbability,
    styles: getCardStyleProbabilities(activeRendererIds, config.cardStyleWeights),
    guaranteedMintEffectIds: new Set(
      effects
        .filter((effect) =>
          effect.active &&
          effect.effect_type === "masterpiece" &&
          effect.code === MASTERPIECE_EFFECT_CODES.preservationMint,
        )
        .map((effect) => effect._id),
    ),
  };
}

export async function getItemDropChanceContext(
  database: Db,
): Promise<ItemDropChanceContext> {
  const [settings, metadata, artworks, renderers, effects] = await Promise.all([
    getGameplaySettings(database),
    database.collection<{ _id: string; loot_data: LootData }>("metadata")
      .findOne({ _id: "loot-data" }),
    database.collection<Artwork>("artworks")
      .find({ active: true })
      .project<Pick<Artwork, "_id" | "rarity" | "active" | "value_scale">>({ rarity: 1, active: 1, value_scale: 1 })
      .toArray(),
    getCardRendererSettings(database),
    database.collection<ArtworkEffect>("artwork_effects")
      .find({
        active: true,
        effect_type: "masterpiece",
        code: MASTERPIECE_EFFECT_CODES.preservationMint,
      })
      .toArray(),
  ]);
  if (!metadata) throw new Error("Loot metadata is not configured.");
  return createItemDropChanceContext(
    settings.active,
    metadata.loot_data,
    artworks,
    renderers.activeRendererIds,
    effects,
  );
}

export function calculateItemDropChance(
  item: DropChanceItem,
  artwork: Pick<Artwork, "_id" | "rarity" | "effect_id">,
  context: ItemDropChanceContext,
): { drop_chance_coefficient: number; odds: string } {
  let coefficient = context.rarity[artwork.rarity] * (context.artworkProbabilities.get(artwork._id) ?? 0);
  if (item.foil) coefficient *= context.foil;
  if (item.unlocked) coefficient *= context.unlocked;
  const guaranteedMint =
    artwork.rarity === "masterpiece" &&
    artwork.effect_id !== undefined &&
    context.guaranteedMintEffectIds.has(artwork.effect_id);
  if (
    item.mint &&
    item.card_renderer &&
    item.card_renderer !== "museum"
  ) {
    coefficient *= context.artStyle;
    coefficient *= context.styles[item.card_renderer] ?? 0;
  }
  if (item.mint && !guaranteedMint) coefficient *= context.mint;
  return {
    drop_chance_coefficient: coefficient,
    odds: formatItemDropChance(coefficient, item.odds),
  };
}

export async function getItemDropChanceUpdate(
  database: Db,
  item: DropChanceItem,
  artwork: Pick<Artwork, "_id" | "rarity" | "effect_id">,
) {
  return calculateItemDropChance(item, artwork, await getItemDropChanceContext(database));
}

export async function backfillItemDropChances(database: Db, rarities?: readonly ArtworkRarity[]) {
  const { updated } = await withItemRefreshLock(
    database, renew => refreshItems(database, rarities, false, renew),
  );
  return { updated };
}

export async function refreshItemValuesAndDropChances(
  database: Db,
  rarities?: readonly ArtworkRarity[],
) {
  return withItemRefreshLock(
    database, renew => refreshItems(database, rarities, true, renew),
  );
}

async function withItemRefreshLock<T>(
  database: Db,
  operation: (renew: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const locks = database.collection<{
    _id: string;
    owner?: string;
    expires_at?: Date;
  }>("metadata");
  const id = "item-values-drop-chance-refresh";
  const owner = randomUUID();
  const leaseMs = 5 * 60 * 1000;
  const deadline = Date.now() + leaseMs * 2;
  let acquired = false;
  while (Date.now() < deadline) {
    const now = new Date();
    try {
      const lock = await locks.findOneAndUpdate({
        _id: id,
        $or: [{ owner: { $exists: false } }, { expires_at: { $lte: now } }],
      }, {
        $set: { owner, expires_at: new Date(now.getTime() + leaseMs) },
      }, { upsert: true, returnDocument: "after" });
      acquired = lock?.owner === owner;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    if (acquired) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!acquired) throw new Error("Another item refresh is still running. Try again shortly.");
  try {
    return await operation(async () => {
      const renewed = await locks.updateOne(
        { _id: id, owner },
        { $set: { expires_at: new Date(Date.now() + leaseMs) } },
      );
      if (renewed.matchedCount !== 1) throw new Error("The item refresh lock expired. Run the refresh again.");
    });
  } finally {
    await locks.updateOne({ _id: id, owner }, { $unset: { owner: "", expires_at: "" } });
  }
}

async function refreshItems(
  database: Db,
  rarities: readonly ArtworkRarity[] | undefined,
  refreshValues: boolean,
  renewLock: () => Promise<void>,
) {
  const artworks = await database.collection<Artwork>("artworks")
    .find(rarities ? { rarity: { $in: [...rarities] } } : {})
    .project<Artwork>({
      rarity: 1,
      effect_id: 1,
      value_scale: 1,
    })
    .toArray();
  const artworkById = new Map(artworks.map((artwork) => [artwork._id, artwork]));
  const items = database.collection<GameItem>("items");
  const inputFields = [
    "artwork_id", "foil", "unlocked", "mint", "seasonal", "card_renderer", "odds",
    ...(refreshValues ? [
      "condition", "mint_value_multiplier", "attributes", "lottery", "original",
      "vintage", "level", "roll_count",
    ] as const : []),
  ] as const;
  const cursor = items.find(rarities ? { artwork_id: { $in: [...artworkById.keys()] } } : {})
    .project<GameItem>({
      ...Object.fromEntries(inputFields.map(field => [field, 1])),
      drop_chance_coefficient: 1,
      ...(refreshValues ? { values: 1, reroll_cost: 1 } : {}),
    });
  let scanned = 0;
  let updated = 0;
  let skipped = 0;
  let operations: AnyBulkWriteOperation<GameItem>[] = [];
  async function flush() {
    if (operations.length === 0) return;
    await renewLock();
    const result = await items.bulkWrite(operations, { ordered: false });
    updated += result.modifiedCount;
    skipped += operations.length - result.matchedCount;
    operations = [];
  }
  try {
    if (!(await cursor.hasNext())) return { scanned, updated, skipped };
    const [context, metadata] = await Promise.all([
      getItemDropChanceContext(database),
      refreshValues
        ? database.collection<{ _id: string; loot_data: LootData }>("metadata")
            .findOne({ _id: "loot-data" })
        : null,
    ]);
    if (refreshValues && !metadata) throw new Error("Loot metadata is not configured.");
    for await (const item of cursor) {
      scanned += 1;
      const artwork = artworkById.get(item.artwork_id);
      if (!artwork) {
        throw new Error(`Item ${item._id} references missing artwork ${item.artwork_id}.`);
      }
      const chance = calculateItemDropChance(item, artwork, context);
      const values = metadata ? calculateItemValues(item, artwork, metadata.loot_data) : null;
      const rerollCost = metadata ? getRerollCost(item, artwork.rarity, metadata.loot_data) : null;
      if (
        item.drop_chance_coefficient === chance.drop_chance_coefficient &&
        item.odds === chance.odds &&
        (!values || (
          Object.entries(values).every(([key, value]) => item.values?.[key as keyof GameItem["values"]] === value) &&
          item.reroll_cost === rerollCost
        ))
      ) {
        if (scanned % 500 === 0) await renewLock();
        continue;
      }
      operations.push({
        updateOne: {
          filter: {
            _id: item._id,
            ...Object.fromEntries(inputFields.map(field => [
              field, item[field] ?? { $exists: false },
            ])),
          },
          update: {
            $set: {
              ...chance,
              ...(values && rerollCost !== null ? { values, reroll_cost: rerollCost } : {}),
            },
          },
        },
      });
      if (operations.length === 500) await flush();
      else if (scanned % 500 === 0) await renewLock();
    }
    await flush();
    return { scanned, updated, skipped };
  } finally {
    await cursor.close();
  }
}
