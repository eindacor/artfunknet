import { randomUUID } from "node:crypto";
import type { Db } from "mongodb";

import { getDisplayedArtworkEffect, getArtworkEffectNumberParameter } from "./artwork-effects.ts";
import { applyXp, getCapsForLevel, getXpChunk } from "./collection-gameplay.ts";
import { recordEconomyMetricsSafely } from "./economy-metrics.ts";
import { calculateForgeryOffloadXpMultiplier, getUndetectedForgeryExitRecipient } from "./forgery-gameplay.ts";
import type { ArtworkRarity, GameItem } from "./gameplay.ts";
import { MASTERPIECE_EFFECT_CODES, rollEffectChance } from "./masterpiece-effects.ts";
import { createPlayerNotification } from "./player-notifications.ts";

export type ForgeryExitContext = {
  artworkTitle: string;
  rarity: ArtworkRarity;
  method: "sale" | "donation" | "collector";
};

export type ForgeryExitReward = {
  id: string;
  source_player_id: string;
  forger_id: string;
  artwork_title: string;
  method: ForgeryExitContext["method"];
  xp: number;
  xp_chunk: number;
  return_minutes?: number;
  returned_item?: GameItem;
};

export type ForgeryExitReceipt = {
  id: string;
  token: string;
  source_player_id: string;
  state: "reserved" | "credited";
};

type RewardPlayer = {
  _id: string;
  active: boolean;
  profile: {
    level: number;
    xp: number;
    forgery_exit_reward?: ForgeryExitReceipt;
    bulk_operation_receipt?: {
      id: string;
      state: "reserved" | "credited";
      recovering?: boolean;
      forgery_reward?: ForgeryExitReward;
      forgery_reward_completed?: boolean;
    };
  };
};

export async function prepareForgeryExitReward(
  database: Db,
  operationId: string,
  item: GameItem,
  context: ForgeryExitContext,
): Promise<ForgeryExitReward | null> {
  const forgerId = getUndetectedForgeryExitRecipient(item, item.owner);
  if (!forgerId) return null;
  const forger = await database.collection<RewardPlayer>("players").findOne({ _id: forgerId, active: true });
  if (!forger) return null;
  const effect = await getDisplayedArtworkEffect(database, forgerId, MASTERPIECE_EFFECT_CODES.forgeryReturn);
  const returnMinutes = rollEffectChance(effect)
    ? Math.max(1, getArtworkEffectNumberParameter(effect, "expiration_minutes", 10)) : undefined;
  let returnedItem: GameItem | undefined;
  if (returnMinutes !== undefined) {
    returnedItem = {
      ...structuredClone(item), _id: randomUUID(), owner: forgerId,
      status: "forgery_reward_pending", source: "returned forgery",
      revealed: true, tags: [], repairing: false,
      forgery_exit_operation: { id: operationId, source_player_id: item.owner },
    };
    delete returnedItem.bulk_sale_operation;
    delete returnedItem.bulk_donation_operation;
    delete returnedItem.bulk_disposal_status;
    delete returnedItem.expires_at;
    delete returnedItem.time_displayed;
  }
  const xpChunk = getXpChunk(forger.profile.level);
  return {
    id: operationId, source_player_id: item.owner, forger_id: forgerId,
    artwork_title: context.artworkTitle, method: context.method,
    xp: Math.floor(xpChunk * calculateForgeryOffloadXpMultiplier({
      ...item, artwork: { rarity: context.rarity },
    }, context.method)),
    xp_chunk: xpChunk,
    ...(returnedItem ? { returned_item: returnedItem, return_minutes: returnMinutes } : {}),
  };
}

async function reserveRecipient(database: Db, reward: ForgeryExitReward): Promise<ForgeryExitReceipt | null> {
  const players = database.collection<RewardPlayer>("players");
  const receipt: ForgeryExitReceipt = {
    id: reward.id, token: randomUUID(), source_player_id: reward.source_player_id,
    state: "reserved",
  };
  await players.updateOne({
    _id: reward.forger_id, active: true, "profile.forgery_exit_reward": { $exists: false },
  }, { $set: { "profile.forgery_exit_reward": receipt } });
  const forger = await players.findOne({ _id: reward.forger_id, active: true });
  if (!forger) return null;
  const reserved = forger.profile.forgery_exit_reward;
  if (reserved?.id !== reward.id) throw new Error("Another forgery reward is still being completed.");
  return reserved;
}

export async function reserveForgeryExitReward(database: Db, reward: ForgeryExitReward): Promise<void> {
  const recipient = await reserveRecipient(database, reward);
  if (!recipient) throw new Error("The forgery reward recipient is no longer available.");
  if (!reward.returned_item) return;
  // Stage the return before crediting the disposal. Recovery never recreates a delivered/consumed item.
  try {
    await database.collection<GameItem>("items").insertOne(reward.returned_item);
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== 11000) throw error;
    const staged = await database.collection<GameItem>("items").findOne({
      _id: reward.returned_item._id, status: "forgery_reward_pending", "forgery_exit_operation.id": reward.id,
    });
    if (!staged) throw error;
  }
}

export async function cancelForgeryExitReward(database: Db, reward: Pick<ForgeryExitReward, "id" | "forger_id">): Promise<void> {
  await database.collection<GameItem>("items").deleteMany({
    owner: reward.forger_id, status: "forgery_reward_pending", "forgery_exit_operation.id": reward.id,
  });
  await database.collection<RewardPlayer>("players").updateOne({
    _id: reward.forger_id, "profile.forgery_exit_reward.id": reward.id,
  }, { $unset: { "profile.forgery_exit_reward": "" } });
}

export async function completeForgeryExitReward(database: Db, reward: ForgeryExitReward): Promise<void> {
  const players = database.collection<RewardPlayer>("players");
  const sourceFilter = {
    _id: reward.source_player_id,
    "profile.bulk_operation_receipt.id": reward.id,
    "profile.bulk_operation_receipt.state": "credited",
    "profile.bulk_operation_receipt.forgery_reward_completed": { $ne: true },
  };
  if (!await players.findOne(sourceFilter)) {
    await players.updateOne({
      _id: reward.forger_id, "profile.forgery_exit_reward.id": reward.id,
    }, { $unset: { "profile.forgery_exit_reward": "" } });
    return;
  }
  const recipient = await reserveRecipient(database, reward);
  if (recipient) {
    // A new reservation token fences requests delayed past cleanup of an older reservation.
    if (!await players.findOne(sourceFilter)) {
      await players.updateOne({
        _id: reward.forger_id, "profile.forgery_exit_reward.token": recipient.token,
      }, { $unset: { "profile.forgery_exit_reward": "" } });
      return;
    }
    for (;;) {
      const forger = await players.findOne({
        _id: reward.forger_id, active: true, "profile.forgery_exit_reward.token": recipient.token,
      });
      if (!forger) {
        if (await players.findOne(sourceFilter)) throw new Error("The forgery reward recipient changed before credit was confirmed.");
        return;
      }
      if (forger.profile.forgery_exit_reward?.state === "credited") break;
      const progress = applyXp(forger.profile.level, forger.profile.xp, reward.xp);
      const credited = await players.updateOne({
        _id: reward.forger_id, active: true,
        "profile.forgery_exit_reward.token": recipient.token,
        "profile.forgery_exit_reward.state": "reserved",
        "profile.level": forger.profile.level, "profile.xp": forger.profile.xp,
      }, {
        $set: {
          "profile.level": progress.level, "profile.xp": progress.xp,
          ...Object.fromEntries(Object.entries(getCapsForLevel(progress.level)).map(([key, value]) => [`profile.${key}`, value])),
          "profile.forgery_exit_reward.state": "credited",
        },
        $inc: { "profile.lottery_tickets": progress.lotteryTickets },
      });
      if (credited.modifiedCount !== 1) continue;
      await recordEconomyMetricsSafely(database, {
        amount: reward.xp / Math.max(1, reward.xp_chunk),
        currency: "xp", direction: "earned", source: "forgery-offload",
      });
      break;
    }
    if (reward.returned_item) {
      await createPlayerNotification(database, reward.forger_id, {
        kind: "success",
        message: `Your undetected forgery of ${reward.artwork_title} resurfaced in your loot for ${reward.return_minutes} minutes.`,
        dedupeUnread: false, notificationId: `${reward.id}:forgery-return`,
      });
    }
    if (reward.xp > 0) {
      await createPlayerNotification(database, reward.forger_id, {
        kind: "success",
        message: `Your forgery of ${reward.artwork_title} left the game undetected through a ${reward.method}, earning you ${reward.xp.toLocaleString()} XP.`,
        dedupeUnread: false, notificationId: `${reward.id}:forgery-xp`,
      });
    }
    if (reward.returned_item) {
      const now = new Date();
      await database.collection<GameItem>("items").updateOne({
        _id: reward.returned_item._id, owner: reward.forger_id,
        status: "forgery_reward_pending", "forgery_exit_operation.id": reward.id,
      }, {
        $set: {
          status: "unclaimed", date_received: now.toISOString(),
          expires_at: new Date(now.getTime() + reward.return_minutes! * 60_000).toISOString(),
        },
        $unset: { forgery_exit_operation: "" },
      });
    }
  } else {
    await cancelForgeryExitReward(database, reward);
  }
  await players.updateOne(sourceFilter, { $set: { "profile.bulk_operation_receipt.forgery_reward_completed": true } });
  await players.updateOne({
    _id: reward.forger_id, "profile.forgery_exit_reward.id": reward.id,
    ...(recipient ? { "profile.forgery_exit_reward.token": recipient.token } : {}),
  }, { $unset: { "profile.forgery_exit_reward": "" } });
}
