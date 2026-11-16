import type { Db } from "mongodb";

import { getArtworkEffect } from "./artwork-effects.ts";
import {
  calculateItemValues,
  getItemAttributes,
  getItemSpecialAttributeIds,
  type Artwork,
  type GameItem,
  type ItemAttribute,
  type LootData,
} from "./gameplay.ts";
import { getItemAttributeCounts } from "./item-attribute-counts.ts";
import { getItemDropChanceUpdate } from "./item-drop-chance.ts";
import { getRerollCost } from "./item-reroll.ts";
import { assignItemSerialNumbers } from "./item-serials.ts";

export type PrizeItemProperties = {
  condition: number;
  itemLevel: number;
  foil: boolean;
  unlocked: boolean;
  mint: boolean;
  seasonal: boolean;
  cardRenderer: string;
  lottery?: number;
};

export async function buildUpdatedPrizeItem({
  database,
  item,
  artwork,
  attributes,
  lootData,
  mintValueMultiplier,
  properties,
}: {
  database: Db;
  item: GameItem;
  artwork: Artwork;
  attributes: ItemAttribute[];
  lootData: LootData;
  mintValueMultiplier: number;
  properties: PrizeItemProperties;
}): Promise<GameItem> {
  const effect = await getArtworkEffect(database, artwork);
  const specialIds = getItemSpecialAttributeIds(artwork, effect);
  const counts = getItemAttributeCounts(artwork.rarity, properties.unlocked);
  const existingAttributes = [
    ...item.attributes.locked,
    ...item.attributes.unlocked,
    ...item.attributes.special,
  ];
  const artworkChanged = item.artwork_id !== artwork._id;
  const regenerateAttributes =
    artworkChanged ||
    item.unlocked !== properties.unlocked ||
    item.attributes.locked.length !== counts.locked ||
    item.attributes.unlocked.length !== counts.unlocked ||
    item.attributes.special.length !== specialIds.length ||
    specialIds.some(
      (id) => !item.attributes.special.some((attribute) => attribute._id === id),
    ) ||
    new Set(existingAttributes.map((attribute) => attribute._id)).size !==
      existingAttributes.length;
  const nextItem: GameItem = {
    ...item,
    artwork_id: artwork._id,
    condition: properties.mint ? 1 : properties.condition,
    mint: properties.mint,
    mint_value_multiplier: properties.mint ? mintValueMultiplier : 1,
    foil: properties.foil,
    unlocked: properties.unlocked,
    seasonal: properties.seasonal,
    lottery: properties.lottery ?? item.lottery,
    level: properties.itemLevel,
    card_renderer: properties.cardRenderer,
    attributes: regenerateAttributes
      ? getItemAttributes(artwork, properties.unlocked, attributes, effect)
      : item.attributes,
    artwork_overrides: artworkChanged ? undefined : item.artwork_overrides,
    misprint: artworkChanged ? false : item.misprint,
  };
  if (artworkChanged) {
    delete nextItem.active_unique_attribute;
  }
  Object.assign(nextItem, await getItemDropChanceUpdate(database, nextItem, artwork));
  nextItem.values = calculateItemValues(
    nextItem,
    { ...artwork, ...nextItem.artwork_overrides },
    lootData,
  );
  nextItem.reroll_cost = getRerollCost(nextItem, artwork.rarity, lootData);
  if (artworkChanged) {
    await assignItemSerialNumbers(database, [nextItem]);
  }
  return nextItem;
}
