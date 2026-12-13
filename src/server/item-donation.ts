import { NextResponse } from "next/server";

import {
  getCardStyleInventory,
} from "@/components/item-cards/catalog";
import {
  calculateDonationKarma,
} from "@/server/art-expert-gameplay";
import type { GameItem } from "@/server/gameplay";
import { deleteCommunityReactions } from "@/server/community-reaction-cleanup";
import { hydrateGameItems } from "@/server/item-artwork";
import { transferIfHallOfFameItem } from "@/server/hall-of-fame";
import { creditItemDisposal } from "@/server/bulk-sale";
import {
  notifyForgeryDetection,
  punishForgeryQuality,
  rollForgeryDetected,
  shouldDestroyDetectedForgery,
  transferForgeryLiability,
} from "@/server/forgery-gameplay";
import { getDisplayedLegendaryEffect } from "@/server/legendary-attributes";
import { ensurePlayerKarma } from "@/server/karma";
import { getCardRendererCatalog } from "@/server/card-renderer-settings";
import { acquireForDisposal } from "@/server/acquire-for-disposal";
import { registerCollectedItem } from "@/server/archive-registration";
import { refreshGalleryMetadata } from "@/server/gallery-metadata";
import { getItemDisposalFilter, getItemDisposalPermission } from "@/server/item-permissions";
import type { Db } from "mongodb";

export async function donateItem(database: Db, playerId: string, offeredItem: GameItem) {
  await ensurePlayerKarma(database, playerId);
  let item = offeredItem;
  const permission = getItemDisposalPermission(item, "donate");
  if (!permission.allowed) {
    return NextResponse.json({ error: permission.reason }, { status: 409 });
  }

  const [hydratedItem] = await hydrateGameItems(database, [item]);
  if (!hydratedItem) {
    return NextResponse.json(
      { error: "The artwork data needed for this donation is unavailable." },
      { status: 500 },
    );
  }
  try {
    if (item.status === "for_sale") item = await acquireForDisposal(database, item);
    else await registerCollectedItem(database, item);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "The artwork could not be prepared for donation." },
      { status: 409 },
    );
  }
  await transferForgeryLiability(
    database,
    item,
    playerId,
  );
  if (item.authenticity.forgery && rollForgeryDetected(hydratedItem, "donate")) {
    if (shouldDestroyDetectedForgery(item)) {
      const preserved = await transferIfHallOfFameItem(database, item);
      const destroyed = preserved
        ? { deletedCount: 1 }
        : await database.collection<GameItem>("items").deleteOne({
            _id: item._id,
            owner: playerId,
            ...getItemDisposalFilter("donate", item.status),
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
        ? "The recipient detected the forgery. The donation failed, and Artfunkel Inc. preserved the artwork."
        : "The recipient detected the forgery. The donation failed and the artwork was destroyed.";
      await notifyForgeryDetection(database, playerId, `${hydratedItem.artwork.title}: ${message}`);
      return NextResponse.json({
        status: "ok",
        karma: 0,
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
      { _id: item._id, owner: playerId, ...getItemDisposalFilter("donate", item.status), "authenticity.identified": false },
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
      ? "The museum detected the forgery. It was identified and remains featured, and yielded no Karma."
      : "The museum detected the forgery. It was identified, returned to your inventory, and yielded no Karma.";
    if (item.status === "displayed") {
      await refreshGalleryMetadata(database, playerId);
    }
    await notifyForgeryDetection(database, playerId, `${hydratedItem.artwork.title}: ${message}`);
    return NextResponse.json({
      status: "ok",
      karma: 0,
      message,
      notificationKind: "error",
      actionDialog: {
        variant: "returned",
        title: "Forgery identified",
        message,
      },
    });
  }

  const rendererFilter =
    item.card_renderer === undefined
      ? { card_renderer: { $exists: false } }
      : { card_renderer: item.card_renderer };
  const rendererCatalog = await getCardRendererCatalog(database);
  const style = rendererCatalog.find(
    (cosmetic) => cosmetic.id === item.card_renderer,
  );
  const recoveredStyle =
    style && style.id !== "museum" && !item.authenticity?.forgery
      ? style
      : undefined;
  let karma = calculateDonationKarma({
    rarity: hydratedItem.artwork.rarity,
    level: item.level,
    valueProperties: item,
    hasArtStyle: Boolean(recoveredStyle),
    randomRoll: Math.random(),
  });
  if (item.authenticity.forgery) {
    const bonus = await getDisplayedLegendaryEffect(
      database,
      playerId,
      "DONATE_FORGERY_BONUS",
    );
    const multiplier = bonus
      ? item.authenticity.identified ? 2 : 4
      : 1;
    karma = Math.floor(karma * multiplier);
  }
  const increments: Record<string, number> = Object.fromEntries([
    ["profile.karma", karma],
    ...(recoveredStyle
      ? [[`profile.card_style_consumables.${recoveredStyle.id}`, 1]]
      : []),
  ]);

  const player = await creditItemDisposal(
    database, item, "donation", {
      ...getItemDisposalFilter("donate", item.status),
      level: item.level, foil: item.foil, unlocked: item.unlocked,
      mint: item.mint, mint_value_multiplier: item.mint_value_multiplier,
      seasonal: item.seasonal, lottery: item.lottery, vintage: item.vintage,
      ...rendererFilter,
    }, increments,
    { forgeryExit: { artworkTitle: hydratedItem.artwork.title, rarity: hydratedItem.artwork.rarity, method: "donation" } },
  );
  if (!player) {
    return NextResponse.json(
      { error: "This item changed before it could be donated." },
      { status: 409 },
    );
  }
  if (item.status === "displayed") {
    await refreshGalleryMetadata(database, playerId);
  }

  return NextResponse.json({
    status: "ok",
    donated: true,
    karma,
    recoveredStyle: recoveredStyle?.id,
    styleInventory: getCardStyleInventory(
      player.profile.card_style_consumables,
    ),
    message: `${hydratedItem.artwork.title} was donated for ${karma.toLocaleString()} Karma${
      recoveredStyle ? `, and its ${recoveredStyle.name} style was recovered` : ""
    }.`,
  });
}
