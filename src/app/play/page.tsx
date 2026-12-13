import { notFound, redirect } from "next/navigation";

import { getCardStyleInventory } from "@/components/item-cards/catalog";
import { getCardRendererSettings } from "@/server/card-renderer-settings";
import { getDailyEventDayIndex } from "@/server/daily-event-time";
import {
  getDailyCrateState,
  getPlayerDailyCrateState,
  type DailyCrateMetadata,
} from "@/server/daily-crate";
import {
  getArchiveRecordArtStyles,
  getArchiveRecordModifiers,
} from "@/server/archive-gameplay";
import { getArchivePage, getArchiveSummaries } from "@/server/archive-browse";
import { getHallOfFameDisplayRecords } from "@/server/hall-of-fame";
import { getPlayerPlaythroughHistory } from "@/server/playthrough-snapshots";
import { ensureArchiveStorage } from "@/server/archive-storage";
import { registerPendingArchiveItems } from "@/server/archive-registration";
import { getArchiveDiscoveries } from "@/server/archive-discoveries";
import { recoverPendingBulkOperations } from "@/server/bulk-sale";
import { getArtHistorianQuestViews } from "@/server/art-historian-gameplay";
import {
  calculateGalleryRates,
  getCapsForLevel,
  getXpGoal,
  MAX_PLAYER_LEVEL,
  settleGalleryEarnings,
} from "@/server/collection-gameplay";
import {
  getPurchasableCrateOffers,
  getVisibleCrateOffers,
} from "@/server/crate-gameplay";
import { getGameplaySettings } from "@/server/game-settings";
import { refreshGalleryMetadata } from "@/server/gallery-metadata";
import {
  getAuthenticationPermission,
  getForgeryReturnPermission,
  sanitizePlayerFacingAuthenticity,
  settlePendingForgeryLiability,
} from "@/server/forgery-gameplay";
import { getDatabase } from "@/server/mongodb";
import { removeExpiredTransientItems } from "@/server/item-expiration";
import { ensureItemRevealStates } from "@/server/item-reveal";
import type { GameItem, ItemAttribute, LootData } from "@/server/gameplay";
import {
  hydrateGameItems,
} from "@/server/item-artwork";
import { PRESERVATIONIST_ATTRIBUTE_ID } from "@/server/item-leveling";
import {
  getArtworkEffects,
  getDisplayedArtworkEffect,
} from "@/server/artwork-effects";
import { MASTERPIECE_EFFECT_CODES } from "@/server/masterpiece-effects";
import { getSeasonalArtworkSelections } from "@/server/seasonal-artwork";
import {
  ensureRaffleState,
  settleRaffleIfDue,
  type RaffleEntry,
  type RaffleState,
} from "@/server/raffle-gameplay";
import {
  getGalleryNpcs,
  refreshNpcSpawns,
} from "@/server/npc-gameplay";
import { ensurePlayerKarma, normalizeKarmaBalance } from "@/server/karma";
import {
  createPlayerNotification,
  getPlayerNotifications,
} from "@/server/player-notifications";
import {
  getAuctionViews,
  getPlayerAuctionEscrow,
} from "@/server/auction-gameplay";
import { getPublicItemView } from "@/server/public-showcase";
import { getPlayerGalleryFinishes } from "@/server/player-gallery-finishes";
import { settlePlayerItemRepairs } from "@/server/preservationist-gameplay";
import { getAdminSession, requirePlayer } from "@/server/session";
import {
  getPlayerViewSettings,
  type PlayerViewSettings,
} from "@/server/player-view-settings";
import { refreshPlayerSocialBattery } from "@/server/social-battery";
import {
  resolvePlayerSupporterStatus,
  type SupporterStatus,
} from "@/server/supporter-status";
import { getCommemorateItemLimit } from "@/server/vintage-gameplay";
import { getSupporterPromptState } from "@/server/supporter-prompt";

import GameDashboard from "./game-dashboard";
import { getPlayerTutorial, type TutorialProgress } from "@/shared/tutorial";
import { resumeTutorial } from "@/server/tutorial";
import { TutorialProvider } from "@/components/tutorial/tutorial-provider";
import TutorialCoach from "@/components/tutorial/tutorial-coach";
import PlayerHeader from "./player-header";

type Player = {
  _id: string;
  active: boolean;
  email: string;
  screen_name: string;
  artist_id?: string;
  test_account?: boolean;
  tutorial?: TutorialProgress;
  oauth_screen_name_pending?: boolean;
  patreon?: {
    is_supporter?: boolean;
    requires_reauthorization?: boolean;
    tier_name?: string | null;
    tiers?: Array<{ title?: string | null }>;
  };
  supporter?: {
    admin_override?: SupporterStatus;
  };
  profile: {
    bank_balance: number;
    level: number;
    xp: number;
    lottery_tickets: number;
    entry_fee: string;
    daily_crate?: DailyCrateMetadata;
    inventory_cap: number;
    expansion_slots?: number;
    display_cap: number;
    pc_cap?: number;
    repairing_cap?: number;
    auction_cap: number;
    completed_quests?: number;
    karma?: number;
    card_style_consumables?: Record<string, number>;
    social_battery?: number;
    social_battery_reset_at?: string;
    market_expert?: { expiration?: string };
    dismissed_private_auction_ids?: string[];
    view_settings?: PlayerViewSettings;
    supporter_prompt_acknowledged_at?: Date | string | null;
  };
};

export const dynamic = "force-dynamic";

export default async function PlayerPage({
  searchParams,
}: {
  searchParams: Promise<{ item?: string | string[]; archiveArtwork?: string | string[] }>;
}) {
  const [session, query] = await Promise.all([
    requirePlayer(),
    searchParams,
  ]);
  const linkedItemId =
    typeof query.item === "string" ? query.item.trim() : "";
  const linkedArchiveArtworkId =
    typeof query.archiveArtwork === "string" ? query.archiveArtwork : "";
  const database = await getDatabase();
  const playerStatus = await database
    .collection<
      Pick<Player, "_id" | "active" | "oauth_screen_name_pending">
    >("players")
    .findOne({ _id: session.playerId });
  if (!playerStatus) {
    notFound();
  }
  if (playerStatus.active !== true) {
    return (
      <main className="deactivated-account-message">
        this account has been de-activated
      </main>
    );
  }
  if (playerStatus.oauth_screen_name_pending === true) {
    redirect("/play/onboarding");
  }
  await ensurePlayerKarma(database, session.playerId);
  await recoverPendingBulkOperations(database, session.playerId);
  await removeExpiredTransientItems(database);
  await ensureArchiveStorage(database);
  await registerPendingArchiveItems(database, session.playerId);
  const [playthroughSnapshots, hallOfFameRecords, activeAuctionCount] =
    await Promise.all([
      getPlayerPlaythroughHistory(database, session.playerId),
      getHallOfFameDisplayRecords(database),
      database.collection("auctions").countDocuments({
        $or: [
          { seller_id: session.playerId },
          { current_winner_id: session.playerId },
        ],
      }),
    ]);
  await settlePendingForgeryLiability(database, session.playerId);
  const settings = await getGameplaySettings(database);
  const cardRendererSettings = await getCardRendererSettings(database);
  const config = settings.active;
  const lootMetadata = await database
    .collection<{ _id: string; loot_data: LootData }>("metadata")
    .findOne({ _id: "loot-data" });
  if (!lootMetadata) {
    throw new Error("Loot metadata is unavailable.");
  }
  const archiveOptions = {
    activeArtStyles: cardRendererSettings.activeRendererIds,
    seasonalArtworkIds: Object.values(getSeasonalArtworkSelections(lootMetadata.loot_data))
      .filter((artworkId): artworkId is string => Boolean(artworkId)),
  };
  let raffleState: RaffleState;
  try {
    raffleState = await settleRaffleIfDue(database, config);
  } catch (error) {
    console.error("Unable to settle scheduled lottery drawing", error);
    raffleState = await ensureRaffleState(database, config);
  }
  try {
    const repairSettlement = await settlePlayerItemRepairs(
      database,
      session.playerId,
      config,
      new Date(),
    );
    if (repairSettlement.completedItems > 0) {
      await createPlayerNotification(database, session.playerId, {
        kind: "success",
        message: `${repairSettlement.completedItems} ${
          repairSettlement.completedItems === 1 ? "repair" : "repairs"
        } completed${
          repairSettlement.karma > 0
            ? ` and generated ${repairSettlement.karma.toLocaleString()} Karma`
            : ""
        }.`,
        dedupeUnread: false,
      });
    }
  } catch (error) {
    console.error("Unable to settle player item repairs", error);
  }
  await settleGalleryEarnings(
    database,
    session.playerId,
    config,
    new Date(),
  );
  const galleryMetadata = await refreshGalleryMetadata(
    database,
    session.playerId,
  );
  const player = await database
    .collection<Player>("players")
    .findOne({ _id: session.playerId, active: true });

  if (!player) {
    notFound();
  }
  const tutorialProgress = await resumeTutorial(database, player._id, getPlayerTutorial(player));
  const galleryFinishes = await getPlayerGalleryFinishes(
    database,
    player._id,
    galleryMetadata?._id ?? player._id,
  );
  const socialBattery = await refreshPlayerSocialBattery(
    database,
    player._id,
  );
  player.profile.social_battery = socialBattery.value;
  player.profile.social_battery_reset_at = socialBattery.resetAt;
  const linkedItem = linkedItemId
    ? await getPublicItemView(database, linkedItemId, player._id)
    : null;
  const adminSession = player.test_account ? await getAdminSession() : null;
  const impersonating = Boolean(adminSession && player.test_account);
  const [raffleRewardDocuments, raffleEntries] = await Promise.all([
    database
      .collection<GameItem>("items")
      .find({
        _id: { $in: raffleState.prizes.map((prize) => prize.item_id) },
      })
      .toArray(),
    database
      .collection<RaffleEntry>("raffle_entries")
      .find({ player_id: player._id })
      .toArray(),
  ]);
  const raffleRewards = await hydrateGameItems(
    database,
    raffleRewardDocuments.map((item) =>
      sanitizePlayerFacingAuthenticity(item, true),
    ),
  );
  const raffleRewardById = new Map(
    raffleRewards.map((item) => [item._id, item]),
  );
  const raffleTotals = await database
    .collection<RaffleEntry>("raffle_entries")
    .aggregate<{ _id: string; total: number }>([
      {
        $match: {
          item_id: {
            $in: raffleState.prizes.map((prize) => prize.item_id),
          },
        },
      },
      { $group: { _id: "$item_id", total: { $sum: "$tickets" } } },
    ])
    .toArray();
  const raffleTotalByItem = new Map(
    raffleTotals.map((total) => [total._id, total.total]),
  );
  const raffleEntryByItem = new Map(
    raffleEntries.map((entry) => [entry.item_id, entry.tickets]),
  );
  const rafflePrizes = raffleState.prizes.map((prize) => {
    const item = raffleRewardById.get(prize.item_id);
    if (!item) {
      throw new Error(`Lottery item ${prize.item_id} is unavailable.`);
    }
    return {
      item: JSON.parse(JSON.stringify(item)),
      potency: prize.potency,
      allocatedTickets: raffleEntryByItem.get(prize.item_id) ?? 0,
      totalTickets: raffleTotalByItem.get(prize.item_id) ?? 0,
    };
  });
  const crateOffers = getVisibleCrateOffers(
    await getPurchasableCrateOffers(
      database,
      player.profile.level,
      config,
      player.test_account === true,
    ),
    player.profile.level,
  ).map((offer) => ({
    id: offer.id,
    name: offer.name,
    quality: offer.quality,
    description: offer.description,
    highlights: offer.highlights,
    itemCount: offer.itemCount,
    cost: offer.cost,
    levelRequirement: offer.levelRequirement,
  }));

  const consignedAuctions = await database
    .collection<{ item_id: string }>("auctions")
    .find({ seller_id: player._id })
    .project<{ item_id: string }>({ item_id: 1 })
    .toArray();
  const consignedItemIds = consignedAuctions.map((auction) => auction.item_id);
  const rawItems = await database
    .collection<GameItem>("items")
    .find({
      owner: player._id,
      $or: [
        { status: { $in: ["unclaimed", "for_sale", "claimed", "displayed"] } },
        { _id: { $in: consignedItemIds }, status: "auctioned" },
      ],
    })
    .sort({ date_created: -1 })
    .toArray();
  const inventorySlotsUsed = await database
    .collection<GameItem>("items")
    .countDocuments({
      owner: player._id,
      $or: [
        { status: { $in: ["claimed", "displayed"] } },
        { _id: { $in: consignedItemIds }, status: "auctioned" },
      ],
      original: { $ne: true },
      vintage: { $ne: true },
    });
  const archiveDiscoveries = await getArchiveDiscoveries(database, player._id);
  const [rawArchives, { records: archives, ...archiveMeta }] = await Promise.all([
    getArchiveSummaries(database, player._id, [...new Set(rawItems.map((item) => item.artwork_id))]),
    getArchivePage(database, player._id, archiveOptions),
  ]);
  const initialArchiveEntry = archives.find((archive) => archive.artwork_id === linkedArchiveArtworkId)
    ?? (linkedArchiveArtworkId
      ? (await getArchivePage(database, player._id, { ...archiveOptions, artworkId: linkedArchiveArtworkId })).records[0] ?? null
      : null);
  const archiveByArtwork = new Map(
    rawArchives.map((archive) => [archive.artwork_id, archive]),
  );
  const items = (await hydrateGameItems(database, rawItems)).map((item) => {
    const archive = archiveByArtwork.get(item.artwork_id);
    const archivedCategories = archive
      ? getArchiveRecordModifiers(archive)
      : [];
    const archivedArtStyles = archive
      ? getArchiveRecordArtStyles(archive)
      : [];
    return {
      ...item,
      authenticationPermission: getAuthenticationPermission(item, player._id),
      redemptionPermission: getForgeryReturnPermission(
        item,
        player._id,
        config,
      ),
      archivedArtStyles,
      archivedCategories,
    };
  });
  const displayedItems = items.filter((item) => item.status === "displayed");
  const galleryRates = await calculateGalleryRates(
    database,
    player.profile.level,
    displayedItems,
    new Date(),
    config,
  );
  await refreshNpcSpawns(database, new Date(), config.npcSpawnIntervalMinutes, undefined, config.featuredArtistVisitorChance);
  const { auctions: privateAuctions } = await getAuctionViews(
    database,
    player._id,
    {
      exclusivity: "private",
      originatedPrivateOnly: true,
      pageSize: 48,
    },
  );
  const dismissedPrivateAuctionIds = new Set(
    player.profile.dismissed_private_auction_ids ?? [],
  );
  const visiblePrivateAuctions = privateAuctions.filter(
    (auction) => !dismissedPrivateAuctionIds.has(auction._id),
  );
  const legendaryAttributeIds = [
    ...new Set(
      [
        ...items.flatMap((item) =>
          item.artwork.effect_id ? [item.artwork.effect_id] : [],
        ),
        ...visiblePrivateAuctions.flatMap(
          (auction) =>
            auction.item.artwork.effect_id
              ? [auction.item.artwork.effect_id]
              : [],
        ),
        ...(linkedItem?.item.artwork.effect_id
          ? [linkedItem.item.artwork.effect_id]
          : []),
      ],
    ),
  ];
  const [
    npcs,
    notifications,
    npcSpawnAttributes,
    legendaryAttributes,
    transferableAuctionEffect,
    quests,
    auctionEscrow,
  ] =
    await Promise.all([
    getGalleryNpcs(database, player._id, new Date(), player._id),
    getPlayerNotifications(database, player._id),
    database
      .collection<ItemAttribute>("attributes")
      .find({ active: true })
      .sort({ npc_name: 1 })
      .toArray(),
    getArtworkEffects(database, legendaryAttributeIds),
    getDisplayedArtworkEffect(
      database,
      player._id,
      MASTERPIECE_EFFECT_CODES.transferableAuction,
    ),
    getArtHistorianQuestViews(database, player._id),
    getPlayerAuctionEscrow(database, player._id),
  ]);
  const displayedLegendaryIds = new Set(
    displayedItems
      .map((item) => item.artwork.effect_id)
      .filter((id): id is string => Boolean(id)),
  );
  const rerollDiscount = legendaryAttributes.find(
    (attribute) =>
      displayedLegendaryIds.has(attribute._id) &&
      attribute.active &&
      attribute.code === "REROLL_DISCOUNT",
  );
  const rerollCostMultiplier =
    typeof rerollDiscount?.parameters.cost_multiplier === "number"
      ? rerollDiscount.parameters.cost_multiplier
      : 1;
  const levelUpDiscount = legendaryAttributes.find(
    (attribute) =>
      displayedLegendaryIds.has(attribute._id) &&
      attribute.active &&
      attribute.code === "LEVEL_UP_COST_REDUCTION",
  );
  const levelUpDiscountAvailable = Boolean(
    levelUpDiscount &&
      npcs.some(
        (npc) => npc.attribute_id === PRESERVATIONIST_ATTRIBUTE_ID,
      ),
  );
  const levelUpConditionMinimum =
    typeof levelUpDiscount?.parameters.condition_minimum === "number"
      ? levelUpDiscount.parameters.condition_minimum
      : 0.8;
  const dealerDiscount = legendaryAttributes.find(
    (attribute) =>
      displayedLegendaryIds.has(attribute._id) &&
      attribute.active &&
      attribute.code === "DEALER_DISCOUNT",
  );
  const dealerPriceMultiplier =
    typeof dealerDiscount?.parameters.cost_multiplier === "number"
      ? dealerDiscount.parameters.cost_multiplier
      : 1;
  const directSaleBonus = legendaryAttributes.find(
    (attribute) =>
      displayedLegendaryIds.has(attribute._id) &&
      attribute.active &&
      attribute.code === "UNCLAIMED_ITEM_SELL_BONUS",
  );
  const directSaleMultiplier =
    typeof directSaleBonus?.parameters.sell_multiplier === "number"
      ? directSaleBonus.parameters.sell_multiplier
      : 1;
  const questSaleBonus = legendaryAttributes.find(
    (attribute) =>
      displayedLegendaryIds.has(attribute._id) &&
      attribute.active &&
      attribute.code === "QUEST_ITEM_SELL_BONUS",
  );
  const questSaleMultiplier = questSaleBonus
    ? typeof questSaleBonus.parameters.sell_multiplier === "number"
      ? questSaleBonus.parameters.sell_multiplier
      : 2
    : 1;

  const isMaxLevel = player.profile.level >= 50;
  const xpGoal = getXpGoal(player.profile.level);
  const supporterStatus = resolvePlayerSupporterStatus(player);
  const commemorateItemCount = getCommemorateItemLimit({
    baseCount: config.commemorateItemCount,
    rareSupporterBonusCount: config.commemorateRareSupporterBonusCount,
    supporterStatus,
  });
  const viewSettings = getPlayerViewSettings(player.profile.view_settings);
  const [revealedItems, revealedAuctionItems] = await Promise.all([
    ensureItemRevealStates(
      database,
      items.map((item) => ({
        ...sanitizePlayerFacingAuthenticity(item),
        reroll_cost: Math.max(0, Math.floor(item.reroll_cost * rerollCostMultiplier)),
      })),
      config.offerRevealThresholds,
      viewSettings.enableReveals,
    ),
    ensureItemRevealStates(
      database,
      visiblePrivateAuctions.map((auction) => auction.item),
      config.offerRevealThresholds,
      viewSettings.enableReveals,
    ),
  ]);

  const dailyCrate = await getPlayerDailyCrateState(database, player._id)
    ?? getDailyCrateState(undefined);

  return (
    <div className="game-shell">
      <PlayerHeader
        auctionEscrow={auctionEscrow}
        bankBalance={player.profile.bank_balance}
        lotteryTickets={player.profile.lottery_tickets}
        karma={player.profile.karma ?? 0}
        initialNotifications={notifications}
        impersonating={impersonating}
        isArtist={Boolean(player.artist_id)}
        supporterStatus={supporterStatus}
        supporterPrompt={{
          ...getSupporterPromptState(player),
          bonusCommemorationItems: config.commemorateRareSupporterBonusCount,
        }}
      />
      <TutorialProvider initialProgress={tutorialProgress} key={player._id}>
      <GameDashboard
        initialNow={new Date().getTime()}
        offerRevealThresholds={config.offerRevealThresholds}
        archiveArtStyleIds={cardRendererSettings.activeRendererIds.filter(
          (rendererId) => rendererId !== "museum",
        )}
        activeAuctionCount={activeAuctionCount}
        archives={JSON.parse(JSON.stringify(archives))}
        initialArchiveMeta={archiveMeta}
        initialArchiveEntry={initialArchiveEntry ? JSON.parse(JSON.stringify(initialArchiveEntry)) : null}
        initialArchiveDiscoveries={archiveDiscoveries}
        forgePricing={{
          lootData: JSON.parse(JSON.stringify(lootMetadata.loot_data)),
          mintValueMultiplier: config.mintValueMultiplier,
          seasonalArtworkIds: archiveOptions.seasonalArtworkIds,
        }}
        crateOffers={crateOffers}
        raffle={{
          availableTickets: player.profile.lottery_tickets,
          nextDrawAt: raffleState.next_draw_at,
          previousWinners: raffleState.previous_winners,
          prizes: rafflePrizes,
        }}
        dailyEventDay={getDailyEventDayIndex()}
        dailyDropCount={config.dailyDropCount}
        debugEnabled={settings.debugEnabled}
        dealerPriceMultiplier={dealerPriceMultiplier}
        directSaleMultiplier={directSaleMultiplier}
        questSaleMultiplier={questSaleMultiplier}
        items={JSON.parse(JSON.stringify(revealedItems))}
        galleryRates={galleryRates}
        galleryFinishes={galleryFinishes}
        galleryOverviewDistanceCm={config.galleryOverviewDistanceCm}
        galleryVisitorScale={config.galleryVisitorScale}
        galleryCameraHeightCm={config.galleryCameraHeightCm}
        galleryArtworkCenterHeightCm={config.galleryArtworkCenterHeightCm}
        galleryMetadata={
          galleryMetadata
            ? JSON.parse(JSON.stringify(galleryMetadata))
            : null
        }
        impersonating={impersonating}
        isTestPlayer={player.test_account === true}
        canMakePrivateAuctionsPublic={Boolean(transferableAuctionEffect)}
        levelUpDiscountAvailable={levelUpDiscountAvailable}
        levelUpConditionMinimum={levelUpConditionMinimum}
        legendaryAttributes={legendaryAttributes.map((attribute) => ({
          id: attribute._id,
          title: attribute.title,
          description: attribute.description,
          flavorText: attribute.flavor_text,
          code: attribute.code,
          active: attribute.active,
        }))}
        npcSpawnOptions={impersonating ? npcSpawnAttributes.map((attribute) => ({
          id: attribute._id,
          icon: attribute.icon,
          name: attribute.npc_name,
        })) : []}
        visitorTypes={npcSpawnAttributes
          .filter(attribute => typeof attribute.npc_name === "string" && attribute.npc_name.trim().length > 0)
          .map(attribute => ({ id: attribute._id, icon: attribute.icon, name: attribute.npc_name }))}
        npcSpawnIntervalMinutes={config.npcSpawnIntervalMinutes}
        npcs={npcs.map((npc) => ({
          ...JSON.parse(JSON.stringify(npc)),
          alreadyMet: npc.players_met.includes(player._id),
        }))}
        quests={quests}
        playerId={player._id}
        marketExpertExpiration={
          player.profile.market_expert?.expiration ?? null
        }
        linkedItem={
          linkedItem
            ? JSON.parse(JSON.stringify(linkedItem))
            : null
        }
        player={{
          screenName: player.screen_name,
          bankBalance: player.profile.bank_balance,
          level: player.profile.level,
          xp: player.profile.xp,
          xpGoal,
          isMaxLevel,
          raffleTickets: player.profile.lottery_tickets,
          inventoryCap:
            player.profile.inventory_cap +
            (player.profile.expansion_slots ?? 0),
          inventorySlotsUsed,
          dailyCrate,
          displayCap: player.profile.display_cap,
          maxDisplayCap: getCapsForLevel(MAX_PLAYER_LEVEL).display_cap,
          permanentCap: player.profile.pc_cap ?? 12,
          repairingCap: player.profile.repairing_cap ?? 4,
          socialBattery: socialBattery.value,
          socialBatteryResetAt: socialBattery.resetAt,
          karma: normalizeKarmaBalance(player.profile.karma),
          cardStyleInventory: getCardStyleInventory(
            player.profile.card_style_consumables,
          ),
          completedQuests: player.profile.completed_quests ?? 0,
          viewSettings,
        }}
        privateAuctions={JSON.parse(JSON.stringify(visiblePrivateAuctions.map(
          (auction, index) => ({ ...auction, item: revealedAuctionItems[index] }),
        )))}
        playthroughSnapshots={JSON.parse(JSON.stringify(playthroughSnapshots))}
        hallOfFameRecords={JSON.parse(JSON.stringify(hallOfFameRecords))}
        vintageConsiderationCount={config.vintageConsiderationCount}
        commemorateItemCount={commemorateItemCount}
      />
      <TutorialCoach />
      </TutorialProvider>
    </div>
  );
}
