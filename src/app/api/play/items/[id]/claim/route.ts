import { NextResponse } from "next/server";

import { recordEconomyMetricsSafely } from "@/server/economy-metrics";
import { checkItemForHallOfFameStatus } from "@/server/hall-of-fame";
import type { GameItem } from "@/server/gameplay";
import { getDatabase } from "@/server/mongodb";
import {
  getUnexpiredItemFilter,
  removeExpiredTransientItems,
} from "@/server/item-expiration";
import { requirePlayerApi } from "@/server/player-api";
import { recordTutorialAction } from "@/server/tutorial";
import { TutorialElement } from "@/shared/tutorial";
import { getArchiveAcquisitionUpdate } from "@/server/archive-gameplay";
import { registerCollectedItem } from "@/server/archive-registration";
import { acknowledgeItemDiscoveries } from "@/server/archive-discoveries";

type Player = {
  _id: string;
  profile: {
    inventory_cap: number;
    expansion_slots: number;
  };
};

type ItemRecord = {
  _id: string;
  owner: string;
  status: string;
  original?: boolean;
  vintage?: boolean;
  date_received?: string;
  expires_at?: string;
  values: { actual: number };
};

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const database = await getDatabase();
  const now = new Date();
  await removeExpiredTransientItems(database, now);
  const unexpiredFilter = getUnexpiredItemFilter(now);
  const player = await database
    .collection<Player>("players")
    .findOne({ _id: auth.session.playerId });
  if (!player) {
    return NextResponse.json({ error: "Player was not found." }, { status: 404 });
  }

  const item = await database.collection<GameItem>("items").findOne({
    _id: id,
    owner: player._id,
    status: { $in: ["unclaimed", "won"] },
    ...unexpiredFilter,
  });
  if (!item) {
    return NextResponse.json(
      { error: "This item can no longer be claimed." },
      { status: 409 },
    );
  }

  const consignedAuctions = await database
    .collection<{ item_id: string }>("auctions")
    .find({ seller_id: player._id })
    .project<{ item_id: string }>({ item_id: 1 })
    .toArray();
  const consignedItemIds = consignedAuctions.map((auction) => auction.item_id);
  const inventoryCount = await database
    .collection<ItemRecord>("items")
    .countDocuments({
      owner: player._id,
      $or: [
        { status: { $in: ["claimed", "displayed"] } },
        { _id: { $in: consignedItemIds }, status: "auctioned" },
      ],
      original: { $ne: true },
      vintage: { $ne: true },
    });
  const capacity =
    player.profile.inventory_cap + (player.profile.expansion_slots ?? 0);
  if (inventoryCount >= capacity && !item.original && !item.vintage) {
    return NextResponse.json(
      { error: "Your inventory is currently full." },
      { status: 409 },
    );
  }

  const tracked = await database.collection<Player>("players").updateOne(
    { _id: player._id },
    { $inc: { "profile.playthrough_stats.items_collected": 1 } },
  );
  if (tracked.modifiedCount !== 1) {
    return NextResponse.json(
      { error: "The item could not be added to your playthrough record." },
      { status: 500 },
    );
  }

  const result = await database.collection<ItemRecord>("items").updateOne(
    {
      _id: id,
      owner: player._id,
      status: { $in: ["unclaimed", "won"] },
      ...unexpiredFilter,
    },
    {
      $set: {
        status: "claimed",
        date_received: now.toISOString(),
        ...getArchiveAcquisitionUpdate(item),
      },
      $unset: { expires_at: "" },
    },
  );
  if (result.modifiedCount !== 1) {
    await database.collection<Player>("players").updateOne(
      { _id: player._id },
      { $inc: { "profile.playthrough_stats.items_collected": -1 } },
    );
    return NextResponse.json(
      { error: "This item can no longer be claimed." },
      { status: 409 },
    );
  }
  await recordEconomyMetricsSafely(database, {
    amount: item.values.actual,
    currency: "items",
    direction: "acquired",
    source: "item-claim",
  });

  const fullPlayer = await database
    .collection<{ _id: string; test_account?: boolean; screen_name: string }>("players")
    .findOne({ _id: player._id });
  const claimedItem = await database
    .collection<GameItem>("items")
    .findOne({ _id: id });
  if (fullPlayer && claimedItem) {
    await registerCollectedItem(database, claimedItem);
    await checkItemForHallOfFameStatus(database, claimedItem, fullPlayer).catch(
      (error) => {
        console.error(
          `Unable to submit claimed item ${claimedItem._id} for Hall of Fame review`,
          error,
        );
      },
    );
  }

  await acknowledgeItemDiscoveries(database, player._id, [id]);
  const tutorial = await recordTutorialAction(database, player._id, TutorialElement.TUTORIAL_CLAIM_ITEM);
  return NextResponse.json({ status: "ok", tutorial });
}
