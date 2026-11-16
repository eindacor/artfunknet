import { NextResponse } from "next/server";
import type { UpdateResult } from "mongodb";
import { isOriginalItemConflict } from "@/server/item-serials";

import { getCardCosmetic } from "@/components/item-cards/catalog";
import { requireAdminApi } from "@/server/admin-api";
import { deleteCommunityReactions } from "@/server/community-reaction-cleanup";
import { getGameplaySettings } from "@/server/game-settings";
import {
  ItemGenerationError,
  type Artwork,
  type GameItem,
  type ItemAttribute,
  type LootData,
} from "@/server/gameplay";
import { buildUpdatedPrizeItem } from "@/server/prize-item-generation";
import {
  ensureRaffleState,
  generateRafflePrize,
  RAFFLE_DEFAULT_BUFFER_COUNT,
  RAFFLE_MAX_POTENCY,
  RAFFLE_OWNER_ID,
  RAFFLE_STATE_ID,
  type RaffleState,
} from "@/server/raffle-gameplay";
import { getDatabase } from "@/server/mongodb";

type RaffleRewardRequest = {
  itemId?: unknown;
  artworkId?: unknown;
  condition?: unknown;
  foil?: unknown;
  itemLevel?: unknown;
  potency?: unknown;
  mint?: unknown;
  seasonal?: unknown;
  unlocked?: unknown;
  cardRenderer?: unknown;
  pool?: unknown;
};

type LotteryPool = "buffer" | "prizes";

function getLotteryPool(value: unknown): LotteryPool | null {
  return value === "buffer" || value === "prizes" ? value : null;
}

export async function PATCH(request: Request) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;
  const body = (await request.json()) as RaffleRewardRequest;
  const pool = getLotteryPool(body.pool);
  if (pool === "prizes") {
    return NextResponse.json(
      { error: "Live lottery items cannot be edited." },
      { status: 409 },
    );
  }
  const cardRenderer =
    typeof body.cardRenderer === "string"
      ? getCardCosmetic(body.cardRenderer)
      : undefined;
  if (
    !pool ||
    typeof body.itemId !== "string" ||
    typeof body.artworkId !== "string" ||
    typeof body.condition !== "number" ||
    body.condition < 0 ||
    body.condition > 1 ||
    typeof body.itemLevel !== "number" ||
    !Number.isInteger(body.itemLevel) ||
    body.itemLevel < 1 ||
    body.itemLevel > 100 ||
    typeof body.potency !== "number" ||
    !Number.isInteger(body.potency) ||
    body.potency < 1 ||
    body.potency > RAFFLE_MAX_POTENCY ||
    typeof body.foil !== "boolean" ||
    typeof body.unlocked !== "boolean" ||
    typeof body.mint !== "boolean" ||
    typeof body.seasonal !== "boolean" ||
    !cardRenderer ||
    cardRenderer.id === "museum"
  ) {
    return NextResponse.json(
      { error: "Provide valid lottery item properties." },
      { status: 400 },
    );
  }
  const potency = body.potency;

  const database = await getDatabase();
  const settings = await getGameplaySettings(database);
  const state = await ensureRaffleState(database, settings.active);
  const stateField = pool === "buffer" ? "buffer_prizes" : "prizes";
  const poolPrizes = state[stateField];
  if (
    !poolPrizes.some((prize) => prize.item_id === body.itemId) ||
    (state.draw_lock &&
      new Date(state.draw_lock.expires_at).getTime() > Date.now())
  ) {
    return NextResponse.json(
      { error: "That lottery item is unavailable during the drawing." },
      { status: 409 },
    );
  }
  const [item, artwork, metadata, attributes] = await Promise.all([
    database.collection<GameItem>("items").findOne({
      _id: body.itemId,
      owner: RAFFLE_OWNER_ID,
    }),
    database.collection<Artwork>("artworks").findOne({
      _id: body.artworkId,
      active: true,
    }),
    database
      .collection<{ _id: string; loot_data: LootData }>("metadata")
      .findOne({ _id: "loot-data" }),
    database
      .collection<ItemAttribute>("attributes")
      .find({ active: true })
      .toArray(),
  ]);
  if (!item || !artwork || !metadata || attributes.length === 0) {
    return NextResponse.json(
      { error: "Lottery item data is unavailable." },
      { status: 404 },
    );
  }
  if (
    item.original &&
    item.artwork_id !== artwork._id &&
    await database.collection<GameItem>("items").findOne({
      artwork_id: artwork._id,
      original: true,
      _id: { $ne: item._id },
    })
  ) {
    return NextResponse.json(
      { error: "That artwork already has an active Original item." },
      { status: 409 },
    );
  }

  let nextItem: GameItem;
  try {
    nextItem = await buildUpdatedPrizeItem({
      database,
      item,
      artwork,
      attributes,
      lootData: metadata.loot_data,
      mintValueMultiplier: settings.active.mintValueMultiplier,
      properties: {
        condition: body.condition,
        mint: body.mint,
        foil: body.foil,
        unlocked: body.unlocked,
        seasonal: body.seasonal,
        lottery: body.potency,
        itemLevel: body.itemLevel,
        cardRenderer: cardRenderer.id,
      },
    });
  } catch (error) {
    if (error instanceof ItemGenerationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }

  let updated: UpdateResult<GameItem>;
  try {
    updated = await database.collection<GameItem>("items").replaceOne(
      { _id: item._id, owner: RAFFLE_OWNER_ID },
      nextItem,
    );
  } catch (error) {
    if (item.original && isOriginalItemConflict(error)) {
      return NextResponse.json(
        { error: "That artwork already has an active Original item." },
        { status: 409 },
      );
    }
    throw error;
  }
  if (updated.matchedCount !== 1) {
    return NextResponse.json(
      { error: "The lottery item changed before it could be updated." },
      { status: 409 },
    );
  }
  const prizes = poolPrizes.map((prize) =>
    prize.item_id === item._id
      ? { ...prize, potency }
      : prize,
  );
  const stateUpdated = await database.collection<RaffleState>("metadata").updateOne(
    {
      _id: RAFFLE_STATE_ID,
      [stateField]: poolPrizes,
      draw_lock: { $exists: false },
    },
    {
      $set: {
        [stateField]: prizes,
        updated_at: new Date().toISOString(),
        updated_by: auth.session.email,
      },
    },
  );
  if (stateUpdated.matchedCount !== 1) {
    const rolledBack = await database.collection<GameItem>("items").replaceOne(
      { _id: nextItem._id, owner: RAFFLE_OWNER_ID },
      item,
    );
    if (rolledBack.matchedCount !== 1) {
      return NextResponse.json(
        {
          error:
            "The lottery drawing started during the update and the item could not be restored.",
        },
        { status: 500 },
      );
    }
    return NextResponse.json(
      { error: "The lottery drawing started before the update completed." },
      { status: 409 },
    );
  }
  return NextResponse.json({
    status: "ok",
    message: "Lottery item properties updated.",
    item: {
      ...nextItem,
      artwork: { ...artwork, ...nextItem.artwork_overrides },
    },
    potency,
  });
}

export async function POST(request: Request) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;
  const body = (await request.json()) as {
    action?: unknown;
    itemId?: unknown;
    pool?: unknown;
  };
  if (body.action === "create") {
    const database = await getDatabase();
    const settings = await getGameplaySettings(database);
    const state = await ensureRaffleState(database, settings.active);
    if (
      state.draw_lock &&
      new Date(state.draw_lock.expires_at).getTime() > Date.now()
    ) {
      return NextResponse.json(
        { error: "Lottery items cannot be added during the drawing." },
        { status: 409 },
      );
    }
    const reward = await generateRafflePrize(
      database,
      settings.active,
      new Date(),
    );
    const appended = await database.collection<RaffleState>("metadata").updateOne(
      {
        _id: RAFFLE_STATE_ID,
        buffer_prizes: state.buffer_prizes,
        draw_lock: { $exists: false },
      },
      {
        $push: {
          buffer_prizes: { item_id: reward._id, potency: reward.lottery },
        },
        $set: {
          updated_at: new Date().toISOString(),
          updated_by: auth.session.email,
        },
      },
    );
    if (appended.modifiedCount !== 1) {
      await database.collection<GameItem>("items").deleteOne({
        _id: reward._id,
        owner: RAFFLE_OWNER_ID,
      });
      return NextResponse.json(
        { error: "The lottery buffer changed before the item could be added." },
        { status: 409 },
      );
    }
    return NextResponse.json({
      status: "ok",
      message: "A random lottery item was added to the buffer.",
      itemId: reward._id,
    });
  }
  const pool = getLotteryPool(body.pool);
  if (pool === "prizes") {
    return NextResponse.json(
      { error: "Live lottery items cannot be regenerated." },
      { status: 409 },
    );
  }

  if (typeof body.itemId !== "string" || !pool) {
    return NextResponse.json(
      { error: "Choose a lottery item to replace." },
      { status: 400 },
    );
  }

  const database = await getDatabase();
  const settings = await getGameplaySettings(database);
  const state = await ensureRaffleState(database, settings.active);
  const stateField = pool === "buffer" ? "buffer_prizes" : "prizes";
  const poolPrizes = state[stateField];
  if (
    !poolPrizes.some((prize) => prize.item_id === body.itemId) ||
    (state.draw_lock &&
      new Date(state.draw_lock.expires_at).getTime() > Date.now())
  ) {
    return NextResponse.json(
      { error: "That lottery item is unavailable during the drawing." },
      { status: 409 },
    );
  }
  const reward = await generateRafflePrize(
    database,
    settings.active,
    new Date(),
  );
  const prizes = poolPrizes.map((prize) =>
    prize.item_id === body.itemId
      ? { item_id: reward._id, potency: 1 }
      : prize,
  );
  const replaced = await database.collection<RaffleState>("metadata").updateOne(
    {
      _id: RAFFLE_STATE_ID,
      [stateField]: poolPrizes,
      draw_lock: { $exists: false },
    },
    {
      $set: {
        [stateField]: prizes,
        updated_at: new Date().toISOString(),
        updated_by: auth.session.email,
      },
    },
  );
  if (replaced.modifiedCount !== 1) {
    await database.collection<GameItem>("items").deleteOne({ _id: reward._id });
    return NextResponse.json(
      { error: "The lottery item changed before it could be regenerated." },
      { status: 409 },
    );
  }
  await Promise.all([
    database.collection<GameItem>("items").deleteOne({
      _id: body.itemId,
      owner: RAFFLE_OWNER_ID,
    }),
    database.collection("raffle_entries").deleteMany({ item_id: body.itemId }),
  ]);
  await deleteCommunityReactions(database, "item", [body.itemId]);
  return NextResponse.json({
    status: "ok",
    message: "A new lottery item was generated.",
  });
}

export async function DELETE(request: Request) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;
  const body = (await request.json()) as {
    itemId?: unknown;
  };
  if (typeof body.itemId !== "string") {
    return NextResponse.json(
      { error: "Choose a lottery buffer item to remove." },
      { status: 400 },
    );
  }

  const database = await getDatabase();
  const settings = await getGameplaySettings(database);
  const state = await ensureRaffleState(database, settings.active);
  if (state.buffer_prizes.length <= RAFFLE_DEFAULT_BUFFER_COUNT) {
    return NextResponse.json(
      {
        error: `The lottery buffer must keep at least ${RAFFLE_DEFAULT_BUFFER_COUNT} items.`,
      },
      { status: 409 },
    );
  }
  if (
    !state.buffer_prizes.some((prize) => prize.item_id === body.itemId) ||
    (state.draw_lock &&
      new Date(state.draw_lock.expires_at).getTime() > Date.now())
  ) {
    return NextResponse.json(
      { error: "That lottery buffer item is unavailable during the drawing." },
      { status: 409 },
    );
  }

  const nextBufferPrizes = state.buffer_prizes.filter(
    (prize) => prize.item_id !== body.itemId,
  );
  const removed = await database.collection<RaffleState>("metadata").updateOne(
    {
      _id: RAFFLE_STATE_ID,
      buffer_prizes: state.buffer_prizes,
      draw_lock: { $exists: false },
    },
    {
      $set: {
        buffer_prizes: nextBufferPrizes,
        updated_at: new Date().toISOString(),
        updated_by: auth.session.email,
      },
    },
  );
  if (removed.modifiedCount !== 1) {
    return NextResponse.json(
      { error: "The lottery buffer changed before the item could be removed." },
      { status: 409 },
    );
  }
  await Promise.all([
    database.collection<GameItem>("items").deleteOne({
      _id: body.itemId,
      owner: RAFFLE_OWNER_ID,
    }),
    database.collection("raffle_entries").deleteMany({ item_id: body.itemId }),
    deleteCommunityReactions(database, "item", [body.itemId]),
  ]);
  return NextResponse.json({
    status: "ok",
    message: "Lottery item removed from the buffer.",
  });
}
