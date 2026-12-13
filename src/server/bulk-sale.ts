import { randomUUID } from "node:crypto";
import type { Db, Filter } from "mongodb";

import {
  DROPPABLE_CARD_RENDERER_IDS,
  type DroppableCardRendererId,
} from "../components/item-cards/catalog.ts";
import {
  getUnfulfilledHistorianTargetIds,
  type ArtHistorianQuest,
} from "./art-historian-gameplay.ts";
import { deleteCommunityReactions } from "./community-reaction-cleanup.ts";
import { acknowledgeItemDiscoveries } from "./archive-discoveries.ts";
import type { ArtworkRarity, GameItem } from "./gameplay.ts";
import { getGameplaySettings } from "./game-settings.ts";
import { transferHallOfFameItems } from "./hall-of-fame.ts";
import { hydrateGameItems, type HydratedGameItem } from "./item-artwork.ts";
import type { ItemPermission } from "./item-permissions.ts";
import { isRevealedForBulkAction, type OfferRevealThresholds } from "./offer-reveal.ts";
import { applyXp, getCapsForLevel } from "./collection-gameplay.ts";
import {
  cancelForgeryExitReward, completeForgeryExitReward, prepareForgeryExitReward, reserveForgeryExitReward,
  type ForgeryExitContext, type ForgeryExitReceipt, type ForgeryExitReward,
} from "./forgery-exit.ts";

export type BulkSaleProtections = {
  keptArtStyleIds: DroppableCardRendererId[];
  keepRares: boolean;
  keepLegendaries: boolean;
  keepMasterpieces: boolean;
  // Keep the persisted key for unsubmitted-target protection compatible.
  keepUnfoundQuestTargets: boolean;
};

export function normalizeBulkKeptArtStyleIds(
  value: unknown,
): DroppableCardRendererId[] {
  if (!Array.isArray(value)) return [];
  const selected = new Set(
    value.filter((id): id is string => typeof id === "string"),
  );
  return DROPPABLE_CARD_RENDERER_IDS.filter((id) => selected.has(id));
}

export function getSavedBulkSaleProtections(value: unknown): BulkSaleProtections {
  const protections = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  return {
    keptArtStyleIds: Array.isArray(protections.keptArtStyleIds)
      ? normalizeBulkKeptArtStyleIds(protections.keptArtStyleIds)
      : protections.keepArtStyles !== false
        ? [...DROPPABLE_CARD_RENDERER_IDS]
        : [],
    keepRares: protections.keepRares !== false,
    keepLegendaries: protections.keepLegendaries !== false,
    keepMasterpieces: protections.keepMasterpieces !== false,
    keepUnfoundQuestTargets: protections.keepUnfoundQuestTargets !== false,
  };
}

type BulkOperationKind = "sale" | "donation";

type BulkOperationReceipt = {
  id: string;
  kind: BulkOperationKind;
  state: "reserved" | "credited";
  started_at: string;
  credited_at?: string;
  recovering?: boolean;
  forgery_reward?: ForgeryExitReward;
  forgery_reward_completed?: boolean;
};

const BULK_OPERATION_RECOVERY_DELAY_MS = 2 * 60 * 1000;

export function isBulkLootCandidate(
  item: Pick<GameItem, "original" | "permanent">,
): boolean {
  return !item.permanent;
}

export function parseBulkSaleProtections(
  rawBody: string,
): { ok: true; protections: BulkSaleProtections } | { ok: false } {
  let body: Partial<BulkSaleProtections> & { keepArtStyles?: unknown } = {};
  if (rawBody) {
    try {
      body = JSON.parse(rawBody) as Partial<BulkSaleProtections>;
      if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false };
    } catch {
      return { ok: false };
    }
  }
  return {
    ok: true,
    protections: {
      keptArtStyleIds: Array.isArray(body.keptArtStyleIds)
        ? normalizeBulkKeptArtStyleIds(body.keptArtStyleIds)
        : body.keepArtStyles === true
          ? [...DROPPABLE_CARD_RENDERER_IDS]
          : [],
      keepRares: body.keepRares === true,
      keepLegendaries: body.keepLegendaries === true,
      keepMasterpieces: body.keepMasterpieces === true,
      keepUnfoundQuestTargets: body.keepUnfoundQuestTargets === true,
    },
  };
}

export function shouldPreserveBulkSaleItem(
  item: {
    artwork: { rarity: ArtworkRarity };
    card_renderer?: string;
    unsubmittedQuestTarget?: boolean;
  },
  protections: BulkSaleProtections,
): boolean {
  return (
    (Boolean(item.card_renderer) &&
      protections.keptArtStyleIds.includes(
        item.card_renderer as DroppableCardRendererId,
      )) ||
    (protections.keepRares && item.artwork.rarity === "rare") ||
    (protections.keepLegendaries && item.artwork.rarity === "legendary") ||
    (protections.keepMasterpieces && item.artwork.rarity === "masterpiece") ||
    (protections.keepUnfoundQuestTargets &&
      item.unsubmittedQuestTarget === true)
  );
}

export function getBulkItemProtection(
  item: Parameters<typeof shouldPreserveBulkSaleItem>[0] & Parameters<typeof isRevealedForBulkAction>[0],
  protections: BulkSaleProtections,
  thresholds?: OfferRevealThresholds,
): ItemPermission {
  if (!isRevealedForBulkAction(item, thresholds)) {
    return { allowed: false, reason: "Reveal every selected item before using bulk actions." };
  }
  if (protections.keepUnfoundQuestTargets && item.unsubmittedQuestTarget) {
    return { allowed: false, reason: "Unsubmitted quest targets are protected by your bulk-action preferences." };
  }
  return shouldPreserveBulkSaleItem(item, protections)
    ? { allowed: false, reason: "This artwork is protected by your bulk-action preferences." }
    : { allowed: true };
}

export async function getFilteredBulkLootCandidates(
  database: Db,
  playerId: string,
  protections: BulkSaleProtections,
  statuses: readonly GameItem["status"][] = ["unclaimed"],
): Promise<{
  candidates: GameItem[];
  hydratedCandidates: HydratedGameItem[];
  items: GameItem[];
  questTargetIds: Set<string>;
}> {
  const candidates = await database.collection<GameItem>("items").find({
    owner: playerId,
    status: { $in: statuses },
    permanent: { $ne: true },
  }).toArray();
  if (candidates.length === 0) {
    return {
      candidates: [],
      hydratedCandidates: [],
      items: [],
      questTargetIds: new Set(),
    };
  }
  return filterBulkLootCandidates(
    database,
    playerId,
    protections,
    candidates,
  );
}

export async function filterBulkLootCandidates(
  database: Db,
  playerId: string,
  protections: BulkSaleProtections,
  candidates: GameItem[],
): Promise<{
  candidates: GameItem[];
  hydratedCandidates: HydratedGameItem[];
  items: GameItem[];
  questTargetIds: Set<string>;
}> {
  const eligibleCandidates = candidates.filter(isBulkLootCandidate);
  if (eligibleCandidates.length === 0) {
    return {
      candidates: eligibleCandidates,
      hydratedCandidates: [],
      items: [],
      questTargetIds: new Set(),
    };
  }
  const [hydratedCandidates, settings] = await Promise.all([
    hydrateGameItems(database, eligibleCandidates),
    getGameplaySettings(database),
  ]);
  const quests = protections.keepUnfoundQuestTargets
    ? await database
        .collection<ArtHistorianQuest>("quests")
        .find({ owner_id: playerId })
        .project<Pick<ArtHistorianQuest, "target" | "fulfilled_targets">>({
          target: 1,
          fulfilled_targets: 1,
        })
        .toArray()
    : [];
  const questTargetIds = new Set(
    quests.flatMap(getUnfulfilledHistorianTargetIds),
  );
  const allowedIds = new Set(
    hydratedCandidates
      .map((item) => ({
        ...item,
        unsubmittedQuestTarget: questTargetIds.has(item.artwork_id),
      }))
      .filter((item) => getBulkItemProtection(item, protections, settings.active.offerRevealThresholds).allowed)
      .map((item) => item._id),
  );
  const items = eligibleCandidates.filter(
    (item) => allowedIds.has(item._id),
  );
  return {
    candidates: eligibleCandidates,
    hydratedCandidates,
    items,
    questTargetIds,
  };
}

export async function getBulkDisposalPermission(
  database: Db,
  playerId: string,
  item: GameItem,
  request: Request,
): Promise<ItemPermission> {
  const body = await request.json().catch(() => null) as { bulkAction?: unknown } | null;
  if (body?.bulkAction !== true) return { allowed: true };
  if (item.revealed === false) {
    return { allowed: false, reason: "Reveal every selected item before using bulk actions." };
  }

  const player = await database.collection<{
    _id: string;
    profile?: { view_settings?: { bulkSaleProtections?: unknown } };
  }>("players").findOne(
    { _id: playerId },
    { projection: { "profile.view_settings.bulkSaleProtections": 1 } },
  );
  const protections = getSavedBulkSaleProtections(player?.profile?.view_settings?.bulkSaleProtections);
  const result = await filterBulkLootCandidates(database, playerId, protections, [item]);
  if (result.items.length > 0) return { allowed: true };
  return protections.keepUnfoundQuestTargets && result.questTargetIds.has(item.artwork_id)
    ? { allowed: false, reason: "Unsubmitted quest targets are protected by your bulk-action preferences." }
    : { allowed: false, reason: "Unrevealed or protected items cannot be processed by bulk actions." };
}

export async function getBulkRevealPermission(
  database: Db,
  item: GameItem,
  bulkAction: unknown,
): Promise<ItemPermission> {
  if (bulkAction !== true || item.revealed === true) return { allowed: true };
  if (item.revealed !== false) {
    const [items, settings] = await Promise.all([
      hydrateGameItems(database, [item]),
      getGameplaySettings(database),
    ]);
    if (items[0] && isRevealedForBulkAction(items[0], settings.active.offerRevealThresholds)) {
      return { allowed: true };
    }
  }
  return { allowed: false, reason: "Reveal every selected item before using bulk actions." };
}

export async function creditItemDisposal(
  database: Db,
  item: GameItem,
  kind: BulkOperationKind,
  filter: Filter<GameItem>,
  increments: Record<string, number>,
  { forgeryExit, xp = 0 }: { forgeryExit?: ForgeryExitContext; xp?: number } = {},
) {
  const operationId = randomUUID();
  const field = kind === "sale" ? "bulk_sale_operation" : "bulk_donation_operation";
  const status = kind === "sale" ? "bulk_sale_pending" : "bulk_donate_pending";
  const players = database.collection<{
    _id: string;
    active: boolean;
    profile: { level: number; xp: number; card_style_consumables?: Record<string, number>; bulk_operation_receipt?: BulkOperationReceipt };
  }>("players");
  let forgeryReward: ForgeryExitReward | null = null;
  try {
    const started = await players.updateOne({
      _id: item.owner, active: true, "profile.bulk_operation_receipt": { $exists: false },
    }, { $set: { "profile.bulk_operation_receipt": {
      id: operationId, kind, state: "reserved", started_at: new Date().toISOString(),
    } } });
    if (started.modifiedCount !== 1) throw new Error("Another inventory disposal is still being completed.");
    const reserved = await database.collection<GameItem>("items").findOneAndUpdate(
      { ...filter, _id: item._id, owner: item.owner },
      { $set: { status, [field]: operationId, bulk_disposal_status: item.status } },
      { returnDocument: "after" },
    );
    if (!reserved) {
      await recoverPendingBulkOperations(database, item.owner, { forceOperationId: operationId });
      return null;
    }
    if (forgeryExit) {
      forgeryReward = await prepareForgeryExitReward(database, operationId, reserved, forgeryExit);
      if (forgeryReward) {
        const saved = await players.updateOne({
          _id: item.owner, "profile.bulk_operation_receipt.id": operationId,
          "profile.bulk_operation_receipt.state": "reserved",
          "profile.bulk_operation_receipt.recovering": { $ne: true },
        }, { $set: { "profile.bulk_operation_receipt.forgery_reward": forgeryReward } });
        if (saved.matchedCount !== 1) throw new Error("The disposal reservation is no longer available.");
        await reserveForgeryExitReward(database, forgeryReward);
      }
    }
    // The reward and receipt are one atomic player write; the item survives until credit is confirmed.
    let player;
    for (;;) {
      const current = xp > 0 ? await players.findOne({
        _id: item.owner, active: true, "profile.bulk_operation_receipt.id": operationId,
        "profile.bulk_operation_receipt.state": "reserved",
        "profile.bulk_operation_receipt.recovering": { $ne: true },
      }) : null;
      if (xp > 0 && !current) throw new Error("The disposal could not be credited to your account.");
      const progress = current ? applyXp(current.profile.level, current.profile.xp, xp) : null;
      player = await players.findOneAndUpdate({
        _id: item.owner, active: true,
        "profile.bulk_operation_receipt.id": operationId,
        "profile.bulk_operation_receipt.state": "reserved",
        "profile.bulk_operation_receipt.recovering": { $ne: true },
        ...(current ? { "profile.level": current.profile.level, "profile.xp": current.profile.xp } : {}),
      }, {
        $inc: { ...increments, ...(progress ? { "profile.lottery_tickets": progress.lotteryTickets } : {}) },
        $set: {
          "profile.last_activity": new Date().toISOString(),
          "profile.bulk_operation_receipt.state": "credited",
          ...(progress ? {
            "profile.level": progress.level, "profile.xp": progress.xp,
            ...Object.fromEntries(Object.entries(getCapsForLevel(progress.level)).map(([key, value]) => [`profile.${key}`, value])),
          } : {}),
        },
      }, { returnDocument: "after" });
      if (player || xp <= 0) break;
    }
    if (!player) throw new Error("The disposal could not be credited to your account.");
    if (forgeryReward) await completeForgeryExitReward(database, forgeryReward);
    await finishCreditedBulkOperation(database, item.owner, operationId, { field, status, items: [reserved] });
    await players.updateOne(
      { _id: item.owner, "profile.bulk_operation_receipt.id": operationId },
      { $unset: { "profile.bulk_operation_receipt": "" } },
    );
    return player;
  } catch (error) {
    // Ambiguous writes are resolved from the receipt, never by blindly restoring paid artwork.
    await recoverPendingBulkOperations(database, item.owner, { forceOperationId: operationId }).catch(recoveryError => {
      console.error("Unable to recover artwork disposal; the pending receipt is retained", recoveryError);
    });
    if (forgeryReward && !await players.findOne({
      _id: item.owner, "profile.bulk_operation_receipt.id": operationId,
    })) await cancelForgeryExitReward(database, forgeryReward);
    throw error;
  }
}

export async function recoverPendingBulkOperations(
  database: Db,
  playerId: string,
  {
    forceOperationId,
    now = new Date(),
    recoverIncoming = true,
  }: {
    forceOperationId?: string;
    now?: Date;
    recoverIncoming?: boolean;
  } = {},
): Promise<void> {
  if (recoverIncoming) {
    const recipient = await database.collection<{
      _id: string; profile: { forgery_exit_reward?: ForgeryExitReceipt };
    }>("players").findOne({ _id: playerId });
    const incoming = recipient?.profile.forgery_exit_reward;
    if (incoming && incoming.source_player_id !== playerId) {
      const source = await database.collection<{
        _id: string; profile: { bulk_operation_receipt?: BulkOperationReceipt };
      }>("players").findOne({ _id: incoming.source_player_id });
      if (source?.profile.bulk_operation_receipt?.id === incoming.id) {
        await recoverPendingBulkOperations(database, source._id, { now, recoverIncoming: false });
      } else {
        await cancelForgeryExitReward(database, { ...incoming, forger_id: playerId });
      }
    }
    // A preparation command can finish after its source reservation was cancelled.
    for await (const staged of database.collection<GameItem>("items").find({ owner: playerId, status: "forgery_reward_pending" })) {
      const operation = staged.forgery_exit_operation;
      if (!operation) continue;
      if (!await database.collection<{ _id: string }>("players").findOne({
        _id: operation.source_player_id, "profile.bulk_operation_receipt.id": operation.id,
      })) {
        await database.collection<GameItem>("items").deleteOne({
          _id: staged._id, status: "forgery_reward_pending", "forgery_exit_operation.id": operation.id,
        });
      }
    }
  }
  const pending = await database.collection<GameItem>("items").find({
    owner: playerId,
    status: { $in: ["bulk_sale_pending", "bulk_donate_pending"] },
  }).toArray();
  const players = database.collection<{
    _id: string;
    profile: {
      bulk_operation_receipt?: BulkOperationReceipt;
      bulk_sale_operations?: string[];
      bulk_donation_operations?: string[];
    };
  }>("players");
  const player = await players.findOne({ _id: playerId });
  if (!player) return;

  const receipt = player.profile.bulk_operation_receipt;
  const receiptStartedAt = receipt
    ? new Date(receipt.started_at).getTime()
    : Number.NaN;
  const receiptRecoverable = Boolean(
    receipt &&
      (receipt.id === forceOperationId || !Number.isFinite(receiptStartedAt) ||
        receiptStartedAt <=
          now.getTime() - BULK_OPERATION_RECOVERY_DELAY_MS),
  );
  const recoveryExpired = !Number.isFinite(receiptStartedAt) ||
    receiptStartedAt <= now.getTime() - BULK_OPERATION_RECOVERY_DELAY_MS;
  if (receipt && (!receiptRecoverable || (receipt.recovering && !recoveryExpired))) return;
  if (!receipt && pending.length === 0) {
    if (player.profile.bulk_sale_operations || player.profile.bulk_donation_operations) {
      await players.updateOne({ _id: playerId, "profile.bulk_operation_receipt": { $exists: false } }, {
        $unset: { "profile.bulk_sale_operations": "", "profile.bulk_donation_operations": "" },
      });
    }
    return;
  }
  // Claim the existing bounded receipt before restoring items; an in-flight credit must not race recovery.
  const recoveryId = receipt?.id ?? randomUUID();
  const recovery = await players.updateOne({
    _id: playerId, "profile.bulk_operation_receipt": receipt ?? { $exists: false },
  }, { $set: { "profile.bulk_operation_receipt": {
    ...(receipt ?? { id: recoveryId, kind: "sale", state: "reserved" }),
    started_at: now.toISOString(), recovering: true,
  } } });
  if (recovery.modifiedCount !== 1) return;
  if (receipt?.forgery_reward) {
    if (receipt.state === "credited") await completeForgeryExitReward(database, receipt.forgery_reward);
    else await cancelForgeryExitReward(database, receipt.forgery_reward);
  }
  const legacySales = new Set(player.profile.bulk_sale_operations ?? []);
  const legacyDonations = new Set(
    player.profile.bulk_donation_operations ?? [],
  );
  const operations = new Map<
    string,
    {
      field: "bulk_sale_operation" | "bulk_donation_operation";
      items: GameItem[];
      kind: BulkOperationKind;
      status: "bulk_sale_pending" | "bulk_donate_pending";
    }
  >();

  for (const item of pending) {
    const saleOperationId = item.bulk_sale_operation;
    const donationOperationId = item.bulk_donation_operation;
    const operationId = saleOperationId ?? donationOperationId;
    if (!operationId) continue;
    const kind = saleOperationId ? "sale" : "donation";
    const existing = operations.get(operationId);
    if (existing) {
      existing.items.push(item);
    } else {
      operations.set(operationId, {
        field:
          kind === "sale"
            ? "bulk_sale_operation"
            : "bulk_donation_operation",
        items: [item],
        kind,
        status:
          kind === "sale"
            ? "bulk_sale_pending"
            : "bulk_donate_pending",
      });
    }
  }

  for (const [operationId, operation] of operations) {
    const matchesReceipt =
      receipt?.id === operationId && receipt.kind === operation.kind;
    const credited =
      (matchesReceipt && receipt?.state === "credited") ||
      (operation.kind === "sale"
        ? legacySales.has(operationId)
        : legacyDonations.has(operationId));

    if (credited) {
      await finishCreditedBulkOperation(
        database,
        playerId,
        operationId,
        operation,
      );
    } else {
      await database.collection<GameItem>("items").updateMany(
        {
          owner: playerId,
          status: operation.status,
          [operation.field]: operationId,
        },
        [
          { $set: { status: { $ifNull: ["$bulk_disposal_status", "unclaimed"] } } },
          { $unset: [operation.field, "bulk_disposal_status"] },
        ],
      );
    }
  }

  const unset: Record<string, ""> = {
    "profile.bulk_sale_operations": "",
    "profile.bulk_donation_operations": "",
    "profile.bulk_operation_receipt": "",
  };
  await players.updateOne({
    _id: playerId,
    "profile.bulk_operation_receipt.id": recoveryId,
    "profile.bulk_operation_receipt.recovering": true,
  }, { $unset: unset });
}

async function finishCreditedBulkOperation(
  database: Db,
  playerId: string,
  operationId: string,
  operation: {
    field: "bulk_sale_operation" | "bulk_donation_operation";
    items: GameItem[];
    status: "bulk_sale_pending" | "bulk_donate_pending";
  },
) {
  await acknowledgeItemDiscoveries(database, playerId, operation.items.map((item) => item._id));
  const hallOfFameIds = await transferHallOfFameItems(
    database,
    operation.items,
  );
  const itemIds = operation.items
    .map((item) => item._id)
    .filter((itemId) => !hallOfFameIds.has(itemId));
  await deleteCommunityReactions(database, "item", itemIds);
  await database.collection<GameItem>("items").deleteMany({
    _id: { $in: itemIds },
    owner: playerId,
    status: operation.status,
    [operation.field]: operationId,
  });
}
