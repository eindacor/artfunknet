import { NextResponse } from "next/server";

import { recordEconomyMetricsSafely } from "@/server/economy-metrics";
import type { GameItem } from "@/server/gameplay";
import { getGameplaySettings } from "@/server/game-settings";
import { canQuickSellItem } from "@/server/offer-reveal";
import { deleteCommunityReactions } from "@/server/community-reaction-cleanup";
import {
  notifyForgeryDetection,
  punishForgeryQuality,
  rollForgeryDetected,
  shouldDestroyDetectedForgery,
  transferForgeryLiability,
} from "@/server/forgery-gameplay";
import { hydrateGameItems } from "@/server/item-artwork";
import {
  getDisplayedLegendaryEffect,
  getLegendaryNumberParameter,
} from "@/server/legendary-attributes";
import { transferIfHallOfFameItem } from "@/server/hall-of-fame";
import { creditItemDisposal } from "@/server/bulk-sale";
import { getItemDisposalFilter, getItemDisposalPermission } from "@/server/item-permissions";
import { evaluateQuestItemSellBonus } from "@/server/quest-item-sell";
import { refreshGalleryMetadata } from "@/server/gallery-metadata";
import { acquireForDisposal } from "@/server/acquire-for-disposal";
import { registerCollectedItem } from "@/server/archive-registration";
import type { Db } from "mongodb";

export async function sellItem(database: Db, playerId: string, offeredItem: GameItem) {
  let item = offeredItem;
  const permission = getItemDisposalPermission(item, "sell");
  if (!permission.allowed) {
    return NextResponse.json({ error: permission.reason }, { status: 409 });
  }
  const settings = await getGameplaySettings(database);
  const [hydrated] = await hydrateGameItems(database, [item]);
  if (!canQuickSellItem(hydrated, settings.active.offerRevealThresholds)) {
    return NextResponse.json(
      { error: "Reveal this item before selling it." },
      { status: 409 },
    );
  }
  const [saleBonus, discountEffect] = await Promise.all([
    getDisplayedLegendaryEffect(database, playerId, "UNCLAIMED_ITEM_SELL_BONUS"),
    item.status === "for_sale" ? getDisplayedLegendaryEffect(database, playerId, "DEALER_DISCOUNT") : null,
  ]);
  const purchaseAmount = item.status === "for_sale"
    ? Math.floor(item.values.dealer * getLegendaryNumberParameter(discountEffect, "cost_multiplier", 1))
    : 0;
  try {
    if (item.status === "for_sale") item = await acquireForDisposal(database, item);
    else await registerCollectedItem(database, item);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "The artwork could not be prepared for sale." }, { status: 409 });
  }
  if (item.authenticity.forgery) {
    await transferForgeryLiability(
      database,
      item,
      playerId,
    );
    if (rollForgeryDetected(hydrated, "sell")) {
      if (shouldDestroyDetectedForgery(item)) {
        const preserved = await transferIfHallOfFameItem(database, item);
        const destroyed = preserved
          ? { deletedCount: 1 }
          : await database.collection<GameItem>("items").deleteOne({
              _id: item._id,
              owner: playerId,
              ...getItemDisposalFilter("sell", item.status),
              revealed: { $ne: false },
              "authenticity.forgery": true,
              "authenticity.identified": true,
            });
        if (destroyed.deletedCount !== 1) {
          return NextResponse.json(
            {
              error:
                "The detected forgery changed before it could be destroyed.",
            },
            { status: 409 },
          );
        }
        if (!preserved) {
          await deleteCommunityReactions(database, "item", [item._id]);
        }
        if (item.status === "displayed") {
          await refreshGalleryMetadata(database, playerId);
        }
        const message = preserved
          ? "The buyer detected the forgery. The sale failed, and Artfunkel Inc. preserved the artwork."
          : "The buyer detected the forgery. The sale failed and the artwork was destroyed.";
        await notifyForgeryDetection(database, playerId, `${hydrated.artwork.title}: ${message}`);
        return NextResponse.json({
          status: "ok",
          amount: 0,
          purchaseAmount,
          netAmount: -purchaseAmount,
          message,
          notificationKind: "error",
          actionDialog: {
            variant: preserved ? "returned" : "destroyed",
            title: "Forgery detected",
            message,
          },
        });
      }
      const identified = await database.collection<GameItem>("items").updateOne(
        { _id: item._id, owner: playerId, ...getItemDisposalFilter("sell", item.status), "authenticity.identified": false },
        {
          $set: {
            status: item.status === "displayed" ? "displayed" : "claimed",
            "authenticity.liable": playerId,
            "authenticity.liability_pending": false,
            "authenticity.identified": true,
            "authenticity.forgery_quality": punishForgeryQuality(item.authenticity.forgery_quality),
          },
          $unset: { expires_at: "" },
        },
      );
      if (identified.modifiedCount !== 1) {
        return NextResponse.json(
          { error: "The artwork changed before the forgery could be identified." },
          { status: 409 },
        );
      }
      const message = item.status === "displayed"
        ? "The buyer detected the forgery. It was identified and remains featured."
        : "The buyer detected the forgery. It was identified and returned to your inventory.";
      if (item.status === "displayed") {
        await refreshGalleryMetadata(database, playerId);
      }
      await notifyForgeryDetection(database, playerId, `${hydrated.artwork.title}: ${message}`);
      return NextResponse.json({
        status: "ok",
        amount: 0,
        purchaseAmount,
        netAmount: -purchaseAmount,
        message,
        notificationKind: "error",
        actionDialog: {
          variant: "returned",
          title: "Forgery identified",
          message,
        },
      });
    }
  }
  const questBonus = await evaluateQuestItemSellBonus(
    database,
    playerId,
    item.artwork_id,
  );
  const saleMultiplier = getLegendaryNumberParameter(
    saleBonus,
    "sell_multiplier",
    1,
  );
  const amount = Math.floor(
    item.values.sell * saleMultiplier * questBonus.multiplier,
  );

  const result = await creditItemDisposal(
    database, item, "sale",
    { ...getItemDisposalFilter("sell", item.status), revealed: { $ne: false } },
    { "profile.bank_balance": amount },
    { forgeryExit: { artworkTitle: hydrated.artwork.title, rarity: hydrated.artwork.rarity, method: "sale" } },
  );
  if (!result) {
    return NextResponse.json({ error: "This item changed before it could be sold." }, { status: 409 });
  }
  if (item.status === "displayed") {
    await refreshGalleryMetadata(database, playerId);
  }
  await recordEconomyMetricsSafely(database, {
    amount,
    currency: "money",
    direction: "earned",
    source: "item-sale",
  });

  return NextResponse.json({
    status: "ok", amount, purchaseAmount, netAmount: amount - purchaseAmount,
    message: purchaseAmount > 0
      ? `Purchased for $${purchaseAmount.toLocaleString()} and resold for $${amount.toLocaleString()} (net ${amount >= purchaseAmount ? "gain" : "loss"}: $${Math.abs(amount - purchaseAmount).toLocaleString()}).`
      : `Sold artwork for $${amount.toLocaleString()}.`,
  });
}
