import type { Db } from "mongodb";

import { registerCollectedItem } from "./archive-registration.ts";
import { getGameplaySettings } from "./game-settings.ts";
import type { GameItem } from "./gameplay.ts";
import { hydrateGameItems } from "./item-artwork.ts";
import { getUnexpiredItemFilter } from "./item-expiration.ts";
import { isOfferRevealed } from "./offer-reveal.ts";

export const MAX_SEEN_ARCHIVE_ITEMS = 100;

export function parseSeenArchiveItems(body: unknown): string[] | null {
  if (!body || typeof body !== "object" || !("itemIds" in body)) return null;
  const ids = body.itemIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_SEEN_ARCHIVE_ITEMS ||
      ids.some((id) => typeof id !== "string" || !id || id.length > 128)) return null;
  return [...new Set(ids)] as string[];
}

export async function registerSeenArchiveItems(
  database: Db,
  playerId: string,
  itemIds: readonly string[],
  now = new Date(),
): Promise<string[]> {
  if (!itemIds.length) return [];
  const [auctions, player, settings] = await Promise.all([
    database.collection<{ _id: string; item_id: string }>("auctions").find({
      item_id: { $in: [...itemIds] },
      viewer: playerId,
      seller_id: null,
      expiration: { $gt: now.toISOString() },
      settlement_status: { $ne: "settling" },
    }, { projection: { item_id: 1 } }).toArray(),
    database.collection<{
      _id: string;
      active: boolean;
      profile?: {
        view_settings?: { enableReveals?: boolean };
        vintage_operation?: { token: string };
      };
    }>("players").findOne({ _id: playerId, active: true }),
    getGameplaySettings(database),
  ]);
  if (!player) return [];
  const items = await database.collection<GameItem>("items").find({
    _id: { $in: [...itemIds] },
    archive_discovery_owner: playerId,
    ...(player.profile?.vintage_operation
      ? { vintage_operation_token: { $ne: player.profile.vintage_operation.token } }
      : {}),
    $and: [
      getUnexpiredItemFilter(now),
      { $or: [
        { owner: playerId, status: { $in: ["unclaimed", "for_sale", "won", "claimed", "displayed"] } },
        { owner: "system:auction-house", status: "auctioned", _id: { $in: auctions.map((auction) => auction.item_id) } },
      ] },
    ],
  }).toArray();
  const hydrated = await hydrateGameItems(database, items);
  const seen: string[] = [];
  for (const item of hydrated) {
    if (player.profile?.view_settings?.enableReveals !== false &&
        !isOfferRevealed(item, settings.active.offerRevealThresholds)) continue;
    if (item.archive_seen_at) {
      await registerCollectedItem(database, item);
      seen.push(item._id);
      continue;
    }
    const updated = await database.collection<GameItem>("items").findOneAndUpdate({
      _id: item._id, owner: item.owner, status: item.status,
      archive_discovery_owner: playerId,
      ...getUnexpiredItemFilter(now),
    }, [{
      $set: {
        archive_seen_at: { $ifNull: ["$archive_seen_at", now.toISOString()] },
        archive_registration_pending: true,
      },
    }], { returnDocument: "after" });
    if (!updated) continue;
    await registerCollectedItem(database, updated);
    seen.push(item._id);
  }
  return seen;
}
