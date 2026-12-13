import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { Collection, MongoClient, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import ts from "typescript";

import type { GameItem } from "./gameplay.ts";
import * as archiveGameplay from "./archive-gameplay.ts";
import * as archiveRegistration from "./archive-registration.ts";
import * as archiveDiscoveries from "./archive-discoveries.ts";
import * as permissions from "./item-permissions.ts";
import * as inventoryCapacity from "./inventory-capacity.ts";
import * as bulkSale from "./bulk-sale.ts";
import * as offerReveal from "./offer-reveal.ts";
import * as itemTags from "./item-tags.ts";
import * as gameplay from "./gameplay.ts";
import * as itemReroll from "./item-reroll.ts";
import * as itemLeveling from "./item-leveling.ts";
import * as itemMint from "./item-mint.ts";
import * as masterpieceEffects from "./masterpiece-effects.ts";
import * as forgeryRules from "./forgery-gameplay.ts";
import * as auctionGameplay from "./auction-gameplay.ts";
import * as galleryCore from "./gallery-metadata-core.ts";
import * as showcase from "./public-showcase-core.ts";
import { setupTestDb } from "./test-utils/db-setup.ts";
import * as gallerySelection from "./gallery-selection.ts";
import * as npcGameplay from "./npc-gameplay.ts";
import * as tutorial from "./tutorial.ts";
import * as tutorialElements from "../shared/tutorial.ts";

type Route = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
type Acquisition = { acquireForDisposal: (db: Db, item: GameItem) => Promise<GameItem> };

async function load<T>(path: string, dependencies: Record<string, unknown>): Promise<T> {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return runInNewContext(`${code}\nexports`, {
    exports: {}, console, Date, structuredClone,
    require: (name: string) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  }) as T;
}

function offer(status: GameItem["status"] = "for_sale"): GameItem {
  return {
    _id: "offer", artwork_id: "art", owner: "player", status,
    archive_discovery_owner: "player",
    archive_seen_at: new Date().toISOString(),
    condition: 1, mint: false, mint_value_multiplier: 1, original_style: true,
    foil: true, unlocked: false, seasonal: false, lottery: 0,
    vintage: false, original: false, permanent: false, repairing: false,
    level: 1, attributes: { locked: [], unlocked: [], special: [] },
    authenticity: { forgery: false, identified: false },
    values: { actual: 200, dealer: 100, sell: 50, purchase: 100, auction_min: 100, collector: 100 },
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  } as GameItem;
}

async function seed(db: Db, item = offer(), bankBalance = 500) {
  await db.collection<{ _id: string }>("players").insertOne({
    _id: "player", active: true, screen_name: "Test", profile: {
      inventory_cap: 2, expansion_slots: 0, bank_balance: bankBalance, karma: 0,
      playthrough_stats: { items_collected: 0, money_spent: 0 },
    },
  });
  await db.collection<GameItem>("items").insertMany([
    { ...offer("claimed"), _id: "keeper", artwork_id: "kept" }, item,
  ]);
  await db.collection<{ _id: string }>("quests").insertOne({
    _id: "quest", owner_id: "player", target: ["art"], fulfilled_targets: [],
    reward: { money: 100 },
  });
}

async function routes(db: Db, overrides: Record<string, unknown> = {}) {
  const noop = async () => {};
  const hof = {
    checkItemForHallOfFameStatus: noop, transferIfHallOfFameItem: async () => false,
    restoreTransferredHallOfFameItem: noop, transferHallOfFameItems: async () => new Set<string>(),
  };
  const expiry = await load<{
    getUnexpiredItemFilter: (now: Date) => unknown;
  }>("./item-expiration.ts", { "./hall-of-fame.ts": hof });
  const effects = {
    getDisplayedLegendaryEffect: async (_db: Db, _id: string, code: string) =>
      code === "DEALER_DISCOUNT" ? { parameters: { cost_multiplier: 0.5 } }
        : code === "DEALER_PURCHASE_ROLL_COUNT_SET" ? { parameters: { roll_count: -20 } } : null,
    getLegendaryNumberParameter: (effect: { parameters: Record<string, number> } | null, key: string, fallback: number) =>
      effect?.parameters[key] ?? fallback,
  };
  const metrics = { recordEconomyMetricsSafely: noop };
  const acquisition = await load<Acquisition>("./acquire-for-disposal.ts", {
    "./item-expiration.ts": expiry, "./legendary-attributes.ts": effects,
    "./economy-metrics.ts": metrics, "./hall-of-fame.ts": hof,
    "./inventory-capacity.ts": inventoryCapacity,
    "./archive-gameplay.ts": archiveGameplay,
    "./archive-registration.ts": archiveRegistration,
    "./archive-discoveries.ts": archiveDiscoveries,
    "./tutorial.ts": tutorial, "../shared/tutorial.ts": tutorialElements,
  });
  const dependencies: Record<string, unknown> = {
    "node:crypto": { randomUUID },
    "next/server": { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    "@/server/player-api": { requirePlayerApi: async () => ({ ok: true, session: { playerId: "player" } }) },
    "@/server/mongodb": { getDatabase: async () => db },
    "@/server/acquire-for-disposal": acquisition,
    "@/server/inventory-capacity": inventoryCapacity,
    "@/server/legendary-attributes": effects,
    "@/server/economy-metrics": metrics,
    "@/server/hall-of-fame": hof,
    "@/server/item-expiration": { ...expiry, removeExpiredTransientItems: noop },
    "@/server/community-reaction-cleanup": { deleteCommunityReactions: noop },
    "@/server/item-artwork": { hydrateGameItems: async (_db: Db, items: GameItem[]) =>
      items.map((item) => ({ ...item, artwork: { title: "Test", rarity: "common" } })) },
    "@/server/art-expert-gameplay": { calculateDonationKarma: () => 7, getItemKarmaValue: () => 0 },
    "@/server/art-historian-gameplay": { isHistorianSpecialItem: () => false },
    "@/server/forgery-gameplay": { ...forgeryRules, transferForgeryLiability: noop },
    "@/server/karma": { ensurePlayerKarma: noop },
    "@/server/artwork-effects": { getDisplayedArtworkEffect: async () => null, getArtworkEffect: async () => null },
    "@/server/masterpiece-effects": masterpieceEffects,
    "@/server/gameplay": gameplay,
    "@/server/item-reroll": itemReroll,
    "@/server/item-leveling": itemLeveling,
    "@/server/item-mint": itemMint,
    "@/server/item-drop-chance": { getItemDropChanceUpdate: async () => ({}) },
    "@/server/auction-gameplay": { ...auctionGameplay, settleExpiredAuctions: noop },
    "@/server/preservationist-gameplay": { settlePlayerItemRepairs: async () => ({ completedItems: 0, karma: 0 }) },
    "@/server/card-renderer-settings": { getCardRendererCatalog: async () => [] },
    "@/components/item-cards/catalog": { getCardStyleInventory: () => ({}), getCardCosmetic: () => undefined },
    "@/server/gallery-metadata": { refreshGalleryMetadata: noop },
    "@/server/item-permissions": permissions,
    "@/server/gallery-selection": gallerySelection,
    "@/server/npc-gameplay": npcGameplay,
    "@/server/tutorial": tutorial,
    "@/shared/tutorial": tutorialElements,
    "@/server/item-tags": itemTags,
    "@/server/bulk-sale": bulkSale,
    "@/server/game-settings": { getGameplaySettings: async () => ({ active: {
      offerRevealThresholds: offerReveal.DEFAULT_OFFER_REVEAL_THRESHOLDS,
    } }) },
    "@/server/offer-reveal": offerReveal,
    "@/server/quest-item-sell": {
      evaluateQuestItemSellBonus: async () => ({ multiplier: 1 }),
      getActiveQuestTargetIds: async () => new Set<string>(),
    },
    "@/server/bulk-acquisition": await import("./bulk-acquisition.ts"),
    "@/server/bulk-claim": await import("./bulk-claim.ts"),
    "@/server/archive-gameplay": archiveGameplay,
    "@/server/archive-registration": archiveRegistration,
    "@/server/archive-discoveries": archiveDiscoveries,
    "@/server/archive-storage": {
      ensureArchiveStorage: noop,
      addItemToArchiveRecord: async (_db: Db, item: GameItem) => {
        await db.collection("exit_archive_records").insertOne({ item_id: item._id });
        return true;
      },
    },
    ...overrides,
  };
  const sale = await load("./item-sale.ts", dependencies);
  const donation = await load("./item-donation.ts", dependencies);
  dependencies["@/server/item-sale"] = sale;
  dependencies["@/server/item-donation"] = donation;
  dependencies["@/server/bulk-disposal"] = await load("./bulk-disposal.ts", {
    "next/server": dependencies["next/server"], "./bulk-sale.ts": bulkSale,
    "./item-permissions.ts": permissions, "./item-sale.ts": sale, "./item-donation.ts": donation,
  });
  const route = async (name: string) =>
    (await load<{ POST: Route }>(`../app/api/play/items/[id]/${name}/route.ts`, dependencies)).POST;
  return {
    acquisition,
    donate: await route("donate"), historian: await route("send-to-historian"),
    archive: await route("archive"), claim: await route("claim"), purchase: await route("purchase"),
    setForSale: await route("purchase-and-set-for-sale"),
    claimForSale: await route("claim-and-set-for-sale"),
    sell: await route("sell"), decline: await route("decline"), collector: await route("collector-sale"),
    reroll: await route("reroll"), level: await route("level"),
    authenticate: await route("authenticate"), auction: await route("auction"), repair: await route("repair"),
    display: await route("display"), undisplay: await route("undisplay"),
    cardRenderer: await route("card-renderer"),
    setGallery: (await load<{ POST: (request: Request) => Promise<Response> }>("../app/api/play/items/set-gallery/route.ts", dependencies)).POST,
    tags: (await load<{ PATCH: Route }>("../app/api/play/items/[id]/tags/route.ts", dependencies)).PATCH,
    sellAll: (await load<{ POST: (request: Request) => Promise<Response> }>("../app/api/play/items/sell-all/route.ts", dependencies)).POST,
    donateAll: (await load<{ POST: (request: Request) => Promise<Response> }>("../app/api/play/items/donate-all/route.ts", dependencies)).POST,
    declineAll: (await load<{ POST: (request: Request) => Promise<Response> }>("../app/api/play/items/decline-all/route.ts", dependencies)).POST,
    dismiss: (await load<{ POST: Route }>("../app/api/play/auctions/[id]/dismiss/route.ts", dependencies)).POST,
    dismissAll: (await load<{ POST: (request: Request) => Promise<Response> }>("../app/api/play/auctions/dismiss-all/route.ts", dependencies)).POST,
    makeAllPublic: (await load<{ POST: (request: Request) => Promise<Response> }>("../app/api/play/auctions/make-all-public/route.ts", dependencies)).POST,
    acquireMany: (await load<{ POST: (request: Request) => Promise<Response> }>("../app/api/play/items/acquire-many/route.ts", dependencies)).POST,
    claimAll: (await load<{ POST: (request: Request) => Promise<Response> }>("../app/api/play/items/claim-all/route.ts", dependencies)).POST,
  };
}

function invoke(route: Route, questId = "quest") {
  return route(new Request("http://localhost", {
    method: "POST", body: JSON.stringify({ questId }),
  }), { params: Promise.resolve({ id: "offer" }) });
}

test("offer actions preserve seen discoveries but never discover unseen works through acquisition or disposal", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const [action, status] of [
    ["claim", "unclaimed"], ["claimForSale", "unclaimed"],
    ["purchase", "for_sale"], ["setForSale", "for_sale"],
    ["sell", "unclaimed"], ["sell", "for_sale"],
    ["donate", "unclaimed"], ["donate", "for_sale"],
    ["historian", "unclaimed"], ["historian", "for_sale"],
  ] as const) {
    await t.test(`${status}: ${action}`, async () => {
      const db = client.db(`register-${status}-${action}`);
      const item = {
        ...offer(status), card_renderer: "arcade", tags: [],
        authenticity: { ...offer().authenticity, identified: true },
      };
      Object.assign(item, archiveGameplay.getArchiveAcquisitionUpdate(item));
      await seed(db, item);
      await db.collection("artworks").insertOne({ _id: "art", title: "Test", rarity: "common" });
      await archiveDiscoveries.createArchiveDiscovery(db, "player", "art", "unrelated", ["vintage"], null);
      const api = await routes(db);
      const response = await invoke(api[action]);
      assert.equal(response.status, 200, JSON.stringify(await response.json()));
      const archive = await db.collection<archiveGameplay.PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
      assert.ok(archive?.modifiers.includes("standard"));
      assert.deepEqual(archive?.art_styles, ["arcade"]);
      assert.equal("entries" in archive!, false);
      const discoveries = await archiveDiscoveries.getArchiveDiscoveries(db, "player");
      assert.equal(discoveries.recent.length, 2);
      assert.equal(discoveries.recent[0].sourceItemId, item._id);
      assert.equal(discoveries.recent[0].acknowledged, true);
      assert.equal(discoveries.unread, true);
      assert.deepEqual(discoveries.unacknowledgedItemIds, ["unrelated"]);
      const collected = status === "unclaimed" && ["sell", "donate"].includes(action) ? 0 : 1;
      assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.playthrough_stats.items_collected, collected);
      const saved = await db.collection<GameItem>("items").findOne({ _id: item._id });
      if (["sell", "donate", "historian"].includes(action)) assert.equal(saved, null);
      else assert.equal(saved?.status, "claimed");
    });
  }
  for (const action of ["sellAll", "donateAll"] as const) {
    await t.test(`${action}: an invalid status cannot dispose of a different offer category`, async () => {
      const db = client.db(`invalid-status-${action}`);
      await seed(db, offer("unclaimed"));
      const api = await routes(db);
      const response = await api[action](new Request("http://localhost", {
        method: "POST", body: JSON.stringify({ status: "claimed" }),
      }));
      assert.equal(response.status, 400);
      assert.equal(await db.collection("items").countDocuments({ owner: "player" }), 2);
      assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.bank_balance, 500);
    });
  }
  for (const action of ["claim", "sellAll", "donateAll"] as const) {
    await t.test(`${action}: unseen offers do not register discoveries`, async () => {
      const db = client.db(`unseen-${action}`);
      const item = {
        ...offer("unclaimed"), revealed: true, archive_discovery_owner: "player",
        authenticity: { ...offer().authenticity, identified: true },
      };
      delete item.archive_seen_at;
      await seed(db, item);
      await db.collection("artworks").insertOne({ _id: "art", title: "Test", artist: "Artist", rarity: "common" });
      const api = await routes(db);
      const response = action === "claim" ? await invoke(api.claim) : await api[action](new Request("http://localhost", {
        method: "POST", body: JSON.stringify({ keepUnfoundQuestTargets: false }),
      }));
      assert.equal(response.status, 200);
      assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
      assert.equal(await db.collection("archive_discoveries").countDocuments(), 0);
    });
  }
  await t.test("full inventory supports sequential dealer resales, with full upfront purchase cost", async () => {
    const db = client.db("register-sequential-resales");
    const item = { ...offer(), revealed: true, authenticity: { ...offer().authenticity, identified: true } };
    await seed(db, item, 40);
    await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.inventory_cap": 1 } });
    await db.collection("artworks").insertOne({ _id: "art", title: "Test", artist: "Artist", rarity: "common" });
    await db.collection<GameItem>("items").insertMany([
      { ...item, _id: "second" }, { ...item, _id: "third" },
    ]);
    const api = await routes(db);
    const request = () => new Request("http://localhost", { method: "POST", body: JSON.stringify({
      status: "for_sale", keepUnfoundQuestTargets: false,
    }) });
    assert.equal((await api.sellAll(request())).status, 409);
    assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
    await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.bank_balance": 50 } });
    const response = await api.sellAll(request());
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.processed, 3);
    assert.equal(body.amount, 150);
    assert.equal(body.purchaseAmount, 150);
    assert.equal(body.netAmount, 0);
    assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.bank_balance, 50);
    const archive = await db.collection<archiveGameplay.PlayerArtworkArchive>("player_artwork_archives").findOne({ owner: "player" });
    assert.deepEqual(archive?.modifiers, ["standard", "foil"]);
    assert.equal("entries" in archive!, false, "disposing of duplicate offers does not retain per-item records");
    assert.equal(await db.collection("items").countDocuments({ owner: "player" }), 1);
  });
  for (const action of ["sell", "donate", "sellAll", "donateAll"] as const) {
    for (const status of ["unclaimed", "for_sale"] as const) {
      await t.test(`${action}: ${status} offers ignore retired archive protection even with full inventory`, async () => {
        const db = client.db(`archive-protection-${status}-${action}`);
        const item = { ...offer(status), revealed: true, authenticity: { ...offer().authenticity, identified: true } };
        Object.assign(item, archiveGameplay.getArchiveAcquisitionUpdate(item));
        await seed(db, item);
        await db.collection("artworks").insertOne({ _id: "art", title: "Test", artist: "Artist", rarity: "common" });
        const protections = {
          keptArtStyleIds: [], keepRares: false, keepLegendaries: false, keepMasterpieces: false,
          keepUnfoundQuestTargets: false, keepUnarchived: true,
        };
        await db.collection("players").updateOne({ _id: "player" }, {
          $set: { "profile.view_settings.bulkSaleProtections": protections, "profile.inventory_cap": 1 },
        });
        const api = await routes(db);
        const isAll = action === "sellAll" || action === "donateAll";
        const request = new Request("http://localhost", {
          method: "POST", body: JSON.stringify(isAll ? { ...protections, status } : { bulkAction: true }),
        });
        const response = action === "sellAll" || action === "donateAll"
          ? await api[action](request)
          : await api[action](request, { params: Promise.resolve({ id: item._id }) });
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.equal(await db.collection("items").countDocuments({ _id: item._id }), 0);
        assert.equal(await db.collection("player_artwork_archives").countDocuments(), 1);
        assert.equal((await db.collection("players").findOne({ _id: "player" }))?.profile.playthrough_stats.items_collected,
          status === "unclaimed" ? 0 : 1, "direct unclaimed disposal must not collect the item");
      });
    }
  }
  for (const action of ["sell", "donate", "sellAll", "donateAll"] as const) {
    for (const status of ["unclaimed", "for_sale"] as const) {
      for (const identified of [false, true]) {
        await t.test(`${action}: ${status} detected ${identified ? "known" : "unknown"} forgery still resolves with full inventory`, async () => {
          const db = client.db(`full-forgery-${action}-${status}-${identified}`);
          const item = {
            ...offer(status), revealed: true,
            authenticity: { ...offer().authenticity, forgery: true, identified, forgery_quality: 0.8 },
          };
          await seed(db, item);
          await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.inventory_cap": 1 } });
          await db.collection("artworks").insertOne({ _id: "art", title: "Test", rarity: "common" });
          const notifications: string[] = [];
          const api = await routes(db, { "@/server/forgery-gameplay": {
            ...forgeryRules, rollForgeryDetected: () => true,
            notifyForgeryDetection: async (_db: Db, _playerId: string, message: string) => { notifications.push(message); },
            transferForgeryLiability: async () => {},
          } });
          const request = new Request("http://localhost", { method: "POST", body: JSON.stringify({ status }) });
          const response = action === "sellAll" || action === "donateAll"
            ? await api[action](request)
            : await api[action](request, { params: Promise.resolve({ id: item._id }) });
          const body = await response.json();
          assert.equal(response.status, 200, JSON.stringify(body));
          assert.ok(body.actionDialog);
          assert.equal(notifications.length, 1);
          assert.match(notifications[0], identified ? /destroyed/ : /returned to your inventory/);
          const saved = await db.collection<GameItem>("items").findOne({ _id: item._id });
          if (identified) assert.equal(saved, null);
          else {
            assert.equal(saved?.status, "claimed");
            assert.equal(saved?.authenticity.identified, true);
            assert.equal(saved?.authenticity.forgery_quality, 0.7);
            assert.equal(saved?.expires_at, undefined);
          }
          const player = await db.collection("players").findOne({ _id: "player" });
          assert.equal(player?.profile.bank_balance, status === "for_sale" ? 450 : 500);
          assert.equal(player?.profile.karma, 0);
          assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
        });
      }
    }
  }
  await t.test("manual archiving is retired and unclaimed items cannot be declined", async () => {
    const db = client.db("retired-archive");
    await seed(db, offer("unclaimed"));
    const api = await routes(db);
    assert.equal((await invoke(api.archive)).status, 410);
    assert.equal((await invoke(api.decline)).status, 409);
    assert.equal((await db.collection<GameItem>("items").findOne({ _id: "offer" }))?.status, "unclaimed");
    assert.equal(await db.collection("player_artwork_archives").countDocuments(), 0);
  });
  for (const status of ["claimed", "unclaimed", "for_sale"] as const) {
    await t.test(`the immediate-sale bonus applies to ${status} artwork`, async () => {
      const db = client.db(`direct-sale-bonus-${status}`);
      await seed(db, offer(status));
      const api = await routes(db, { "@/server/legendary-attributes": {
        getDisplayedLegendaryEffect: async (_db: Db, _id: string, code: string) => ({
          parameters: code === "UNCLAIMED_ITEM_SELL_BONUS" ? { sell_multiplier: 1.5 } : { cost_multiplier: 0.5 },
        }),
        getLegendaryNumberParameter: (effect: { parameters: Record<string, number> } | null, key: string, fallback: number) =>
          effect?.parameters[key] ?? fallback,
      } });
      const response = await invoke(api.sell);
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.amount, 75);
      assert.equal(result.purchaseAmount, status === "for_sale" ? 50 : 0);
      assert.equal(result.netAmount, status === "for_sale" ? 25 : 75);
    });
  }
  await t.test("changing or removing a style never changes archive credit or restores original-style eligibility", async () => {
    const db = client.db("style-registration-boundary");
    const item = { ...offer("claimed"), card_renderer: "arcade", date_received: new Date().toISOString(),
      authenticity: { ...offer().authenticity, identified: true } };
    Object.assign(item, archiveGameplay.getArchiveAcquisitionUpdate(item));
    await seed(db, item);
    await archiveRegistration.registerCollectedItem(db, item);
    const archive = await db.collection("player_artwork_archives").findOne({ owner: "player" });
    assert.ok(archive);
    await db.collection("artworks").insertOne({ _id: "art", title: "Test", rarity: "common" });
    await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.card_style_consumables.zine": 1 } });
    const api = await routes(db, { "@/components/item-cards/catalog": {
      getCardCosmetic: (id: string) => ["arcade", "zine"].includes(id) ? { id } : undefined,
      getCardStyleInventory: () => ({}),
    } });
    for (const body of [{ rendererId: "zine" }, { removeStyle: true }]) {
      const response = await api.cardRenderer(new Request("http://localhost", { method: "POST", body: JSON.stringify(body) }),
        { params: Promise.resolve({ id: item._id }) });
      assert.equal(response.status, 200, JSON.stringify(await response.json()));
      assert.equal((await db.collection<GameItem>("items").findOne({ _id: item._id }))?.original_style, false);
      assert.deepEqual(await db.collection("player_artwork_archives").findOne({ owner: "player" }), archive);
    }
  });
});

test("offer acknowledgements follow successful single, bulk and partial actions without clearing skipped discoveries", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const action of ["decline", "dismiss", "claimAll", "acquireMany", "sellAll", "donateAll"] as const) {
    await t.test(action, async () => {
      const db = client.db(`acknowledge-${action}`);
      const status = action === "claimAll" ? "unclaimed" : action === "dismiss" ? "auctioned" : "for_sale";
      const item = { ...offer(status), revealed: true, tags: [] };
      await seed(db, item, 50);
      await db.collection<GameItem>("items").insertOne({
        ...item, _id: "skipped", artwork_id: "skipped-art",
        values: { ...item.values, actual: 100, dealer: 300 },
      });
      await db.collection("artworks").insertMany([
        { _id: "art", title: "Work", rarity: "common" },
        { _id: "skipped-art", title: "Skipped work", rarity: "common" },
      ]);
      await archiveDiscoveries.createArchiveDiscovery(db, "player", "art", item._id, ["foil"], null);
      await archiveDiscoveries.createArchiveDiscovery(db, "player", "skipped-art", "skipped", ["foil"], null);
      if (action === "dismiss") {
        await db.collection("items").updateOne({ _id: item._id }, { $set: { owner: "system:auction-house" } });
        await db.collection("auctions").insertOne({
          _id: "auction", item_id: item._id, viewer: "player",
          expiration: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      const api = await routes(db);
      const response = action === "decline" ? await invoke(api.decline)
        : action === "dismiss" ? await api.dismiss(new Request("http://localhost", { method: "POST" }), {
          params: Promise.resolve({ id: "auction" }),
        })
          : await api[action](new Request("http://localhost", { method: "POST", body: JSON.stringify(
            action === "acquireMany" ? { mode: "selected", itemIds: [item._id] }
              : { status, keepUnfoundQuestTargets: false },
          ) }));
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      const snapshot = await archiveDiscoveries.getArchiveDiscoveries(db, "player");
      assert.deepEqual(snapshot.unacknowledgedItemIds, ["skipped"]);
      assert.equal(snapshot.recent.find(entry => entry.sourceItemId === item._id)?.acknowledged, true);
      if (action === "sellAll" || action === "donateAll") {
        assert.equal(body.processed, 1, "an unaffordable remaining offer must not be acknowledged");
      }
    });
  }
  for (const action of ["claim", "purchase", "historian"] as const) {
    await t.test(`rejected ${action}`, async () => {
      const db = client.db(`acknowledge-rejected-${action}`);
      const item = offer(action === "purchase" ? "for_sale" : "unclaimed");
      await seed(db, item, 0);
      await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.inventory_cap": 1 } });
      await db.collection("artworks").insertOne({ _id: "art", title: "Work", rarity: "common" });
      await archiveDiscoveries.createArchiveDiscovery(db, "player", "art", item._id, ["foil"], null);
      const api = await routes(db);
      const response = await invoke(api[action], "invalid-quest");
      assert.equal(response.status, 409);
      assert.equal((await db.collection<GameItem>("items").findOne({ _id: item._id }))?.status, item.status);
      assert.deepEqual((await archiveDiscoveries.getArchiveDiscoveries(db, "player")).unacknowledgedItemIds, [item._id]);
    });
  }
});

test("sale and donation endpoints recover the original forger's rewards after notification failures", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const action of ["sell", "donate", "sellAll", "donateAll"] as const) {
    await t.test(action, async t => {
      const db = client.db(`forgery-reward-${action}`);
      const item = { ...offer("unclaimed"), revealed: true, authenticity: {
        ...offer().authenticity, forgery: true, identified: false, forgery_quality: 0.5, original_owner: "forger",
      } };
      await seed(db, item);
      await db.collection("players").insertOne({
        _id: "forger", active: true, profile: { level: 1, xp: 0, lottery_tickets: 0 },
      });
      await db.collection("artworks").insertOne({ _id: "art", title: "Work", rarity: "common" });
      const noop = async () => {};
      const api = await routes(db, { "@/server/forgery-gameplay": {
        ...forgeryRules, transferForgeryLiability: noop, rollForgeryDetected: () => false,
      } });
      const original = Collection.prototype.insertOne;
      const failure = t.mock.method(Collection.prototype, "insertOne", function (...args) {
        if (this.collectionName === "player_notifications") throw new Error("messages unavailable");
        return original.apply(this, args);
      });
      t.mock.method(console, "error", () => {});
      if (action === "sell" || action === "donate") {
        await assert.rejects(invoke(api[action]), /messages unavailable/);
      } else {
        assert.equal((await api[action](new Request("http://localhost", { method: "POST", body: "{}" }))).status, 409);
      }
      const source = (await db.collection("players").findOne({ _id: "player" }))!;
      assert.equal(source.profile.bulk_operation_receipt.state, "credited");
      const xp = source.profile.bulk_operation_receipt.forgery_reward.xp;
      assert.ok(xp > 0);
      assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.xp, xp);
      failure.mock.restore();
      await bulkSale.recoverPendingBulkOperations(db, "forger", { now: new Date(Date.now() + 180_000) });
      assert.equal((await db.collection("players").findOne({ _id: "player" }))!.profile.bulk_operation_receipt, undefined);
      assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.xp, xp);
      assert.equal(await db.collection("player_notifications").countDocuments({ user_id: "forger" }), 1);
      assert.equal(await db.collection("items").countDocuments({ _id: item._id }), 0);
    });
  }
});

test("bulk disposal keeps rewards and recoverable artwork consistent through credit and cleanup failures", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const action of ["sellAll", "donateAll"] as const) {
    for (const failure of ["before-credit", "after-credit", "cleanup", "reservation", "acknowledgement"] as const) {
      await t.test(`${action}: ${failure}`, async t => {
        const db = client.db(`disposal-${action}-${failure}`);
        const item = { ...offer("unclaimed"), revealed: true, card_renderer: "arcade",
          authenticity: { ...offer().authenticity, identified: true } };
        await seed(db, item);
        await db.collection("artworks").insertOne({ _id: "art", title: "Test", rarity: "common" });
        await archiveDiscoveries.createArchiveDiscovery(db, "player", "art", item._id, ["standard"], null);
        const api = await routes(db, { "@/server/card-renderer-settings": {
          getCardRendererCatalog: async () => [{ id: "arcade", name: "Pixel Art" }],
        } });
        const originalUpdate = Collection.prototype.findOneAndUpdate;
        let injected = false;
        const creditFailure = t.mock.method(Collection.prototype, "findOneAndUpdate", async function (...args) {
          if (!injected && this.dbName === db.databaseName) {
            if (failure === "reservation" && this.collectionName === "items" && args[1].$set?.bulk_disposal_status) {
              injected = true;
              await originalUpdate.apply(this, args);
              throw new Error("reservation acknowledgement lost");
            }
            if (this.collectionName === "players" && args[1].$set?.["profile.bulk_operation_receipt.state"] === "credited" &&
                (failure === "before-credit" || failure === "after-credit")) {
              injected = true;
              if (failure === "after-credit") await originalUpdate.apply(this, args);
              throw new Error("credit interrupted");
            }
          }
          return originalUpdate.apply(this, args);
        });
        const originalDelete = Collection.prototype.deleteMany;
        const originalUpdateMany = Collection.prototype.updateMany;
        const acknowledgementFailure = t.mock.method(Collection.prototype, "updateMany", async function (...args) {
          if (failure === "acknowledgement" && this.dbName === db.databaseName && this.collectionName === "archive_discoveries") {
            injected = true;
            throw new Error("acknowledgement unavailable");
          }
          return originalUpdateMany.apply(this, args);
        });
        const cleanupFailure = t.mock.method(Collection.prototype, "deleteMany", async function (...args) {
          if (failure === "cleanup" && this.dbName === db.databaseName && this.collectionName === "items" &&
              args[0].status?.startsWith("bulk_")) {
            injected = true;
            throw new Error("cleanup unavailable");
          }
          return originalDelete.apply(this, args);
        });
        t.mock.method(console, "error", () => {});
        const request = () => new Request("http://localhost", { method: "POST", body: "{}" });
        const response = await api[action](request());
        assert.equal(response.status, 409);
        assert.ok(injected);
        const credited = failure === "after-credit" || failure === "cleanup" || failure === "acknowledgement";
        const player = (await db.collection("players").findOne({ _id: "player" }))!;
        assert.equal(player.profile.bank_balance, action === "sellAll" && credited ? 550 : 500);
        assert.equal(player.profile.karma, action === "donateAll" && credited ? 7 : 0);
        assert.equal(player.profile.card_style_consumables?.arcade, action === "donateAll" && credited ? 1 : undefined);
        const pending = await db.collection<GameItem>("items").findOne({ _id: item._id });
        if (failure === "cleanup" || failure === "acknowledgement") {
          assert.ok(pending?.status.startsWith("bulk_"));
          assert.equal(player.profile.bulk_operation_receipt.state, "credited");
        } else if (credited) {
          assert.equal(pending, null);
          assert.equal(player.profile.bulk_operation_receipt, undefined);
        } else {
          assert.deepEqual(pending, item, "unpaid work retains all original fields, including its offer status");
          assert.equal(player.profile.bulk_operation_receipt, undefined);
        }
        assert.equal((await archiveDiscoveries.getArchiveDiscoveries(db, "player")).recent[0].acknowledged,
          credited && failure !== "acknowledgement");
        creditFailure.mock.restore();
        cleanupFailure.mock.restore();
        acknowledgementFailure.mock.restore();
        await bulkSale.recoverPendingBulkOperations(db, "player", { now: new Date(Date.now() + 180_000) });
        if (!credited) assert.equal((await api[action](request())).status, 200);
        await bulkSale.recoverPendingBulkOperations(db, "player");
        const settled = (await db.collection("players").findOne({ _id: "player" }))!;
        assert.equal(settled.profile.bank_balance, action === "sellAll" ? 550 : 500);
        assert.equal(settled.profile.karma, action === "donateAll" ? 7 : 0);
        assert.equal(settled.profile.card_style_consumables?.arcade, action === "donateAll" ? 1 : undefined);
        assert.equal(settled.profile.bulk_operation_receipt, undefined);
        assert.equal(await db.collection("items").countDocuments({ _id: item._id }), 0);
        assert.equal((await archiveDiscoveries.getArchiveDiscoveries(db, "player")).unread, false);
      });
    }
    await t.test(`${action}: concurrent attempts cannot reward the same artwork twice`, async () => {
      const db = client.db(`disposal-${action}-concurrent`);
      await seed(db, { ...offer("unclaimed"), revealed: true });
      await db.collection("artworks").insertOne({ _id: "art", title: "Test", rarity: "common" });
      const api = await routes(db);
      const responses = await Promise.all(Array.from({ length: 2 }, () =>
        api[action](new Request("http://localhost", { method: "POST", body: "{}" }))));
      assert.equal(responses.filter(response => response.ok).length, 1);
      const player = (await db.collection("players").findOne({ _id: "player" }))!;
      assert.equal(player.profile.bank_balance, action === "sellAll" ? 550 : 500);
      assert.equal(player.profile.karma, action === "donateAll" ? 7 : 0);
      assert.equal(player.profile.bulk_operation_receipt, undefined);
      assert.equal(await db.collection("items").countDocuments({ _id: "offer" }), 0);
    });
    await t.test(`${action}: recovery fences a delayed credit before returning unpaid artwork`, async t => {
      const db = client.db(`disposal-${action}-delayed-credit`);
      await seed(db, { ...offer("unclaimed"), revealed: true });
      await db.collection("artworks").insertOne({ _id: "art", title: "Test", rarity: "common" });
      const api = await routes(db);
      let resume!: () => void;
      let notify!: () => void;
      const waiting = new Promise<void>(resolve => { notify = resolve; });
      const released = new Promise<void>(resolve => { resume = resolve; });
      const original = Collection.prototype.findOneAndUpdate;
      const delay = t.mock.method(Collection.prototype, "findOneAndUpdate", async function (...args) {
        if (this.dbName === db.databaseName && this.collectionName === "players" &&
            args[1].$set?.["profile.bulk_operation_receipt.state"] === "credited") {
          notify();
          await released;
        }
        return original.apply(this, args);
      });
      const request = () => new Request("http://localhost", { method: "POST", body: "{}" });
      const disposing = api[action](request());
      await waiting;
      try {
        await bulkSale.recoverPendingBulkOperations(db, "player", { now: new Date(Date.now() + 180_000) });
        assert.equal((await db.collection("items").findOne({ _id: "offer" }))?.status, "unclaimed");
      } finally {
        resume();
      }
      assert.equal((await disposing).status, 409);
      delay.mock.restore();
      const unpaid = (await db.collection("players").findOne({ _id: "player" }))!;
      assert.equal(unpaid.profile.bank_balance, 500);
      assert.equal(unpaid.profile.karma, 0);
      assert.equal((await api[action](request())).status, 200);
      const paid = (await db.collection("players").findOne({ _id: "player" }))!;
      assert.equal(paid.profile.bank_balance, action === "sellAll" ? 550 : 500);
      assert.equal(paid.profile.karma, action === "donateAll" ? 7 : 0);
    });
  }
});

async function promotedGallery(db: Db, overrides: Record<string, unknown> = {}) {
  const artwork: gameplay.Artwork = {
    _id: "art", active: true, rarity: "common", value_scale: 0.5,
    title: "Promoted work", artist: "Artist", artist_id: "artist",
    date: 2026, genre: "Abstract", medium: "Oil", width: 80, height: 100,
  };
  const attribute: gameplay.ItemAttribute = {
    _id: "chosen", title: "Chosen", type: "regular", value: 0.6,
    description: "", icon: "fa-user", npc_name: "Visitor", active: true,
  };
  await setupTestDb(db, "player", {
    playerProfile: { bankBalance: 100_000 }, artworks: [artwork],
    attributes: [attribute, { ...attribute, _id: "replacement", title: "Replacement" }],
  });
  await db.collection("players").updateOne({ _id: "player" }, {
    $set: { screen_name: "Player", "profile.karma": 50_000, "profile.display_cap": 5, "profile.auction_cap": 5 },
  });
  const work = {
    ...offer("displayed"), revealed: true, roll_count: 0, tags: ["favorite"],
    time_displayed: new Date(Date.now() - 60_000).toISOString(),
    authenticity: { ...offer().authenticity, fee: 100 },
    attributes: { locked: [], unlocked: [attribute], special: [] },
  };
  const loot = await db.collection<{ _id: string; loot_data: gameplay.LootData }>("metadata").findOne({ _id: "loot-data" });
  work.values = gameplay.calculateItemValues(work, artwork, loot!.loot_data);
  await db.collection<GameItem>("items").insertOne(work);
  await db.collection<{ _id: string }>("quests").insertOne({
    _id: "quest", owner_id: "player", target: ["art"], fulfilled_targets: [], reward: { money: 100 },
  });
  const metadata = await load<typeof import("./gallery-metadata.ts")>("./gallery-metadata.ts", {
    "server-only": {}, "./gallery-metadata-core": galleryCore,
    "./masterpiece-effects.ts": masterpieceEffects, "./public-showcase-core.ts": showcase,
  });
  await metadata.refreshGalleryMetadata(db, "player");
  return { work, api: await routes(db, { "@/server/gallery-metadata": metadata, ...overrides }) };
}

test("failed bulk claims restore each offer's original archive snapshot and acquisition fields", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const captured of [true, false]) {
    await t.test(captured ? "frozen generated snapshot" : "legacy uncaptured offer", async t => {
      const db = client.db(`claim-rollback-${captured}`);
      const item = { ...offer("unclaimed"), revealed: true, date_received: "2026-12-01T12:00:00.000Z" };
      if (captured) Object.assign(item, archiveGameplay.getArchiveAcquisitionUpdate(item));
      else delete item.original_style;
      await seed(db, item);
      const api = await routes(db);
      const collection = db.collection.bind(db);
      const players = collection("players");
      t.mock.method(players, "updateOne", async () => ({
        acknowledged: true, matchedCount: 1, modifiedCount: 0, upsertedCount: 0, upsertedId: null,
      }));
      t.mock.method(db, "collection", ((name: string) => name === "players" ? players : collection(name)) as Db["collection"]);
      const response = await api.claimAll(new Request("http://localhost", { method: "POST" }));
      assert.equal(response.status, 500);
      const saved = await collection<GameItem>("items").findOne({ _id: item._id });
      assert.equal(saved?.status, "unclaimed");
      for (const field of ["date_received", "expires_at", "original_style", "archive_acquisition", "archive_registration_pending"] as const) {
        assert.deepEqual(saved?.[field], item[field], field);
      }
      assert.equal(saved?.bulk_claim_operation, undefined);
      assert.equal(await collection("player_artwork_archives").countDocuments(), 0);
    });
  }
});

test("item actions preserve acquisition limits, Original protections and promoted gallery metadata", async (t) => {
  const server = await MongoMemoryServer.create();
  const client = new MongoClient(server.getUri());
  t.after(async () => { await client.close(); await server.stop(); });
  await client.connect();

  const noProtections = {
    keptArtStyleIds: [], keepRares: false, keepLegendaries: false, keepMasterpieces: false,
    keepUnfoundQuestTargets: false,
  };
  for (const action of ["sell", "donate", "decline", "dismiss", "display", "undisplay", "repair", "historian", "collector", "tags"] as const) {
    await t.test(`selected bulk ${action} never touches sealed items, even with all optional protections disabled`, async () => {
      const db = client.db(`sealed-selected-${action}`);
      const status = action === "dismiss" ? "auctioned"
        : action === "undisplay" ? "displayed"
          : ["display", "repair", "collector", "tags"].includes(action) ? "claimed" : "for_sale";
      await seed(db, {
        ...offer(action === "sell" ? "unclaimed" : status), tags: [], condition: 0.5,
        revealed: false, odds: "unknown", drop_chance_coefficient: 0.5,
      });
      await db.collection("players").updateOne({ _id: "player" }, { $set: {
        "profile.view_settings": { enableReveals: false, bulkSaleProtections: noProtections },
      } });
      if (action === "dismiss") {
        await db.collection("items").updateOne({ _id: "offer" }, { $set: { owner: "system:auction-house" } });
        await db.collection("auctions").insertOne({
          _id: "offer", item_id: "offer", viewer: "player", expiration: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      const api = await routes(db);
      const playerBefore = await db.collection("players").findOne({ _id: "player" });
      const itemBefore = await db.collection("items").findOne({ _id: "offer" });
      const response = await api[action](new Request("http://localhost", {
        method: action === "tags" ? "PATCH" : "POST",
        body: JSON.stringify({ bulkAction: true, ...(action === "tags" ? { tags: ["favorite"] } : { questId: "quest", offered: true }) }),
      }), { params: Promise.resolve({ id: "offer" }) });
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /Reveal every selected item/);
      assert.deepEqual(await db.collection("players").findOne({ _id: "player" }), playerBefore);
      assert.deepEqual(await db.collection("items").findOne({ _id: "offer" }), itemBefore);
      assert.equal(await db.collection("exit_archive_records").countDocuments(), 0);
    });
  }

  for (const action of ["sellAll", "donateAll", "declineAll", "dismissAll", "makeAllPublic", "claimAll", "acquireMany"] as const) {
    await t.test(`${action} skips sealed items before selection, charging, forgery inspection or mutation`, async () => {
      const db = client.db(`sealed-all-${action}`);
      const privateAuction = action === "dismissAll" || action === "makeAllPublic";
      const status = privateAuction ? "auctioned"
        : action === "declineAll" || action === "acquireMany" ? "for_sale" : "unclaimed";
      await seed(db, { ...offer(status), revealed: false, tags: [], odds: "unknown" });
      await db.collection("artworks").insertMany([
        { _id: "art", rarity: "common" }, { _id: "ordinary-art", rarity: "common" },
      ]);
      await db.collection<GameItem>("items").insertOne({
        ...offer(status), _id: "ordinary", artwork_id: "ordinary-art", revealed: true, tags: [],
      });
      await db.collection("players").updateOne({ _id: "player" }, { $set: {
        "profile.inventory_cap": 2,
        "profile.view_settings": { enableReveals: false, bulkSaleProtections: noProtections },
      } });
      if (privateAuction) {
        await db.collection("items").updateMany({ status: "auctioned" }, { $set: { owner: "system:auction-house" } });
        await db.collection("auctions").insertMany(["offer", "ordinary"].map(id => ({
          _id: `auction-${id}`, item_id: id, viewer: "player", transferable: true,
          expiration: new Date(Date.now() + 60_000).toISOString(),
        })));
      }
      const api = await routes(db, {
        "@/server/artwork-effects": { getDisplayedArtworkEffect: async () => ({ parameters: {} }) },
      });
      const itemBefore = await db.collection("items").findOne({ _id: "offer" });
      const invokeAll = () => api[action](new Request("http://localhost", {
        method: "POST", body: JSON.stringify({ ...noProtections, mode: "all-for-sale" }),
      }));
      const response = await invokeAll();
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.deepEqual(await db.collection("items").findOne({ _id: "offer" }), itemBefore);
      if (action === "makeAllPublic") {
        assert.deepEqual(result.madePublicAuctionIds, ["auction-ordinary"]);
        assert.equal((await db.collection("auctions").findOne({ _id: "auction-offer" }))?.viewer, "player");
      } else if (action === "dismissAll") {
        assert.deepEqual(result.dismissedPrivateAuctionIds, ["auction-ordinary"]);
      } else if (action === "claimAll" || action === "acquireMany") {
        assert.equal((await db.collection("items").findOne({ _id: "ordinary" }))?.status, "claimed");
      } else {
        assert.equal(await db.collection("items").findOne({ _id: "ordinary" }), null);
      }
      const playerAfter = await db.collection("players").findOne({ _id: "player" });
      assert.equal((await invokeAll()).status, 409, "a sealed-only batch has no valid targets");
      assert.deepEqual(await db.collection("players").findOne({ _id: "player" }), playerAfter);
      assert.deepEqual(await db.collection("items").findOne({ _id: "offer" }), itemBefore);
    });
  }

  await t.test("selected acquisition rejects mixed sealed batches without partial purchases", async () => {
    const db = client.db("sealed-selected-acquisition");
    await seed(db, { ...offer(), revealed: false });
    await db.collection<GameItem>("items").insertOne({ ...offer(), _id: "ordinary", revealed: true });
    await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.inventory_cap": 10 } });
    const api = await routes(db);
    const itemsBefore = await db.collection("items").find({}).toArray();
    const playerBefore = await db.collection("players").findOne({ _id: "player" });
    const response = await api.acquireMany(new Request("http://localhost", {
      method: "POST", body: JSON.stringify({ mode: "selected", itemIds: ["ordinary", "offer"] }),
    }));
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /Reveal every selected item/);
    assert.deepEqual(await db.collection("items").find({}).toArray(), itemsBefore);
    assert.deepEqual(await db.collection("players").findOne({ _id: "player" }), playerBefore);
  });

  for (const implicit of [false, true]) {
    await t.test(`Set Gallery protects ${implicit ? "implicitly removed" : "selected"} sealed items`, async () => {
      const db = client.db(`sealed-set-gallery-${implicit}`);
      await seed(db, { ...offer("claimed"), revealed: implicit });
      await db.collection("items").updateOne({ _id: "keeper" }, { $set: {
        status: implicit ? "displayed" : "claimed", revealed: !implicit,
      } });
      await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.display_cap": 5 } });
      const api = await routes(db);
      const itemsBefore = await db.collection("items").find({}).toArray();
      const response = await api.setGallery(new Request("http://localhost", {
        method: "POST", body: JSON.stringify({ itemIds: implicit ? ["offer"] : ["keeper", "offer"] }),
      }));
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /Reveal every affected item/);
      assert.deepEqual(await db.collection("items").find({}).toArray(), itemsBefore);
    });
  }

  for (const action of ["sellAll", "donateAll", "declineAll", "dismissAll"] as const) {
    await t.test(`${action} preserves quest targets with an owned copy while processing unrelated offers`, async () => {
      const db = client.db(`quest-protected-${action}`);
      const status = action === "declineAll" ? "for_sale" : action === "dismissAll" ? "auctioned" : "unclaimed";
      const target = { ...offer(status), revealed: true };
      await seed(db, target);
      await db.collection("players").updateOne({ _id: "player" }, {
        $set: { "profile.view_settings.bulkSaleProtections.keepUnfoundQuestTargets": true },
      });
      await db.collection("items").updateOne({ _id: "keeper" }, { $set: { artwork_id: "art" } });
      await db.collection<GameItem>("items").insertOne({ ...target, _id: "ordinary", artwork_id: "ordinary-art" });
      await db.collection("artworks").insertMany([
        { _id: "art", rarity: "common", active: true },
        { _id: "ordinary-art", rarity: "common", active: true },
      ]);
      await archiveDiscoveries.createArchiveDiscovery(db, "player", "art", "offer", ["standard"], null);
      await archiveDiscoveries.createArchiveDiscovery(db, "player", "ordinary-art", "ordinary", ["standard"], null);
      if (action === "dismissAll") {
        await db.collection("items").updateMany({ status: "auctioned" }, { $set: { owner: "system:auction-house" } });
        await db.collection("auctions").insertMany(["offer", "ordinary"].map(itemId => ({
          _id: `auction-${itemId}`, item_id: itemId, viewer: "player", expiration: new Date(Date.now() + 60_000).toISOString(),
        })));
      }
      const api = await routes(db);
      const response = await api[action](new Request("http://localhost", {
        method: "POST", body: JSON.stringify({ keepUnfoundQuestTargets: true }),
      }));
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.ok(await db.collection("items").findOne({ _id: "offer" }));
      assert.ok(await db.collection("items").findOne({ _id: "keeper" }));
      const discoveries = await archiveDiscoveries.getArchiveDiscoveries(db, "player");
      assert.deepEqual(discoveries.unacknowledgedItemIds, ["offer"]);
      assert.equal(discoveries.recent.find(entry => entry.sourceItemId === "ordinary")?.acknowledged, true);
      if (action === "dismissAll") {
        assert.deepEqual(body.dismissedPrivateAuctionIds, ["auction-ordinary"]);
      } else {
        assert.equal(await db.collection("items").findOne({ _id: "ordinary" }), null);
      }
    });
  }

  for (const action of ["sell", "donate", "decline", "dismiss"] as const) {
    await t.test(`selected bulk ${action} rejects a protected quest target before deleting, charging, or dismissing it`, async () => {
      const db = client.db(`selected-quest-protected-${action}`);
      await seed(db, { ...offer(action === "decline" ? "for_sale" : "unclaimed"), revealed: true });
      await db.collection("artworks").insertOne({ _id: "art", rarity: "common" });
      await db.collection("players").updateOne({ _id: "player" }, {
        $set: { "profile.view_settings.bulkSaleProtections.keepUnfoundQuestTargets": true },
      });
      await db.collection("items").updateOne({ _id: "keeper" }, { $set: { artwork_id: "art", status: "displayed" } });
      if (action === "dismiss") {
        await db.collection("items").updateOne({ _id: "offer" }, { $set: { status: "auctioned", owner: "system:auction-house" } });
        await db.collection("auctions").insertOne({
          _id: "offer", item_id: "offer", viewer: "player", expiration: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      const api = await routes(db);
      const playerBefore = await db.collection("players").findOne({ _id: "player" });
      const itemBefore = await db.collection("items").findOne({ _id: "offer" });
      const response = await api[action](new Request("http://localhost", {
        method: "POST", body: JSON.stringify({ bulkAction: true }),
      }), { params: Promise.resolve({ id: "offer" }) });
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /quest targets are protected/);
      assert.deepEqual(await db.collection("players").findOne({ _id: "player" }), playerBefore);
      assert.deepEqual(await db.collection("items").findOne({ _id: "offer" }), itemBefore);
    });
  }

  for (const action of ["display", "setGallery"] as const) {
    await t.test(`${action} preserves existing Collector offerings when promoting artwork`, async () => {
      const db = client.db(`promote-for-sale-${action}`);
      const { api, work } = await promotedGallery(db);
      await db.collection<GameItem>("items").updateOne({ _id: work._id }, {
        $set: { status: "claimed", tags: ["favorite", "for sale"] }, $unset: { time_displayed: "" },
      });
      const request = new Request("http://localhost", { method: "POST", body: JSON.stringify({ itemIds: [work._id] }) });
      const response = action === "display"
        ? await api.display(request, { params: Promise.resolve({ id: work._id }) })
        : await api.setGallery(request);
      assert.equal(response.status, 200);
      assert.deepEqual((await db.collection<GameItem>("items").findOne({ _id: work._id }))?.tags, ["favorite", "for sale"]);
      assert.equal((await db.collection("galleries").findOne({ owner_id: "player" }))?.display_count, 1);
    });
  }
  await t.test("art style changes refresh promoted Mint values in gallery metadata", async () => {
    const db = client.db("promoted-art-style");
    const { api, work } = await promotedGallery(db, {
      "@/components/item-cards/catalog": { getCardCosmetic: () => ({ id: "zine" }), getCardStyleInventory: () => ({}) },
      "@/server/item-mint": { getDemintUpdate: async () => ({
        mint: false, mint_value_multiplier: 1, values: { ...offer().values, actual: 321 },
      }) },
    });
    await db.collection<GameItem>("items").updateOne({ _id: work._id }, {
      $set: { mint: true, mint_value_multiplier: 2, card_renderer: "zine" },
    });
    const response = await api.cardRenderer(new Request("http://localhost", {
      method: "POST", body: JSON.stringify({ removeStyle: true }),
    }), { params: Promise.resolve({ id: work._id }) });
    assert.equal(response.status, 200);
    const saved = await db.collection<GameItem>("items").findOne({ _id: work._id });
    assert.equal(saved?.status, "displayed");
    assert.equal(saved?.mint, false);
    assert.equal(saved?.card_renderer, undefined);
    assert.equal((await db.collection("galleries").findOne({ owner_id: "player" }))?.value, 321);
  });

  await t.test("claim shortcuts and bulk claims count as collecting offers, but dealer purchases do not", async () => {
    const { TutorialElement: Step } = tutorialElements;
    for (const kind of ["claimForSale", "claimAll", "acquireMany", "dealer"] as const) {
      const db = client.db(`walkthrough-acquire-${kind}`);
      await seed(db, offer(kind === "dealer" ? "for_sale" : "unclaimed"));
      await db.collection("players").updateOne({ _id: "player" }, {
        $set: { "profile.inventory_cap": 3, tutorial: { step: Step.TUTORIAL_CLAIM_ITEM, revision: 6 } },
      });
      const api = await routes(db);
      const response = kind === "claimForSale" ? await invoke(api.claimForSale)
        : kind === "claimAll" ? await api.claimAll(new Request("http://localhost", { method: "POST" }))
          : await api.acquireMany(new Request("http://localhost", {
            method: "POST", body: JSON.stringify({ mode: "selected", itemIds: ["offer"] }),
          }));
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      const saved = await db.collection<{ _id: string; tutorial: tutorialElements.TutorialProgress }>("players")
        .findOne({ _id: "player" });
      assert.equal(saved?.tutorial.step, kind === "dealer" ? Step.TUTORIAL_CLAIM_ITEM : Step.TUTORIAL_DAILY_CRATE);
      if (kind !== "dealer") assert.equal(result.tutorial.step, Step.TUTORIAL_DAILY_CRATE);
    }
  });

  await t.test("reroll tutorial steps advance only for the active successful mode", async () => {
    const db = client.db("walkthrough-reroll");
    const { api, work } = await promotedGallery(db);
    const { TutorialElement: Step } = tutorialElements;
    await db.collection("players").updateOne({ _id: "player" }, {
      $set: { tutorial: { step: Step.TUTORIAL_REROLL_ATTRIBUTE, revision: 10 } },
    });
    const reroll = (mode: string, attributeId: string) => api.reroll(new Request("http://localhost", {
      method: "POST", body: JSON.stringify({ mode, attributeId }),
    }), { params: Promise.resolve({ id: work._id }) });
    assert.equal((await (await reroll("value", "chosen")).json()).tutorial.step, Step.TUTORIAL_REROLL_ATTRIBUTE);
    assert.equal((await reroll("attribute", "missing")).status, 409);
    assert.equal((await (await reroll("attribute", "chosen")).json()).tutorial.step, Step.TUTORIAL_REROLL_VALUE);
    assert.equal((await (await reroll("value", "replacement")).json()).tutorial.step, Step.TUTORIAL_SEE_ACTION_INFO);
    assert.equal((await (await reroll("value", "replacement")).json()).tutorial.step, Step.TUTORIAL_SEE_ACTION_INFO);
  });

  for (const action of ["sell", "donate", "historian", "collector", "authenticate", "reroll", "level", "auction", "repair"] as const) {
    await t.test(`promoted artwork enforces ${action} permissions without stale gallery metadata`, async () => {
      const db = client.db(`promoted-${action}`);
      const { api, work } = await promotedGallery(db);
      const body = action === "reroll" ? { mode: "attribute", attributeId: "chosen" }
        : action === "auction" ? { startingBid: work.values.auction_min, buyNow: null, durationMinutes: 60 }
          : { questId: "quest" };
      const response = await api[action](new Request("http://localhost", {
        method: "POST", body: JSON.stringify(body),
      }), { params: Promise.resolve({ id: work._id }) });
      const disposalAction = action === "collector" ? "collector-sale" : action;
      const restricted = ["sell", "donate", "historian", "collector", "auction", "repair"].includes(action);
      assert.equal(response.status, restricted ? 409 : 200, JSON.stringify(await response.clone().json()));
      if (restricted && disposalAction !== "repair") {
        assert.equal((await response.json()).error, permissions.getItemDisposalPermission(
          work, disposalAction as permissions.ItemDisposalAction,
        ).reason);
      }
      const saved = await db.collection<GameItem>("items").findOne({ _id: work._id });
      const gallery = await db.collection("galleries").findOne({ owner_id: "player" });
      {
        assert.ok(saved);
        assert.equal(saved.status, "displayed");
        assert.equal(saved.time_displayed, work.time_displayed);
        assert.equal(saved.repairing, false);
        assert.equal(gallery?.item_count, 1);
        assert.equal(gallery?.value, saved.values.actual);
        assert.equal(gallery?.featured_value, saved.values.actual);
        if (action === "reroll") {
          assert.equal(saved.attributes.unlocked[0]._id, "replacement");
          assert.equal(gallery?.attributes[0].id, "replacement");
          assert.equal(gallery?.score, Math.floor(Number(saved.attributes.unlocked[0].value!.toFixed(6)) * 100));
        }
        if (action === "level") assert.equal(saved.level, 2);
        if (action === "authenticate") assert.equal(saved.authenticity.identified, true);
        if (action === "collector") assert.equal(saved.tags.includes("for sale"), false);
        if (action === "auction") assert.equal(await db.collection("auctions").countDocuments({ item_id: work._id }), 0);
      }
    });
  }
  await t.test("eligible auctions still restore inventory and sale tags when creation fails", async () => {
    const db = client.db("eligible-auction-failure");
    const { api, work } = await promotedGallery(db, {
      "@/server/auction-gameplay": {
        ...auctionGameplay, settleExpiredAuctions: async () => {},
        createAuction: async () => { throw new Error("Auction creation failed"); },
      },
    });
    assert.equal((await invoke(api.undisplay)).status, 200);
    await db.collection<GameItem>("items").updateOne({ _id: work._id }, { $addToSet: { tags: "for sale" } });
    const response = await api.auction(new Request("http://localhost", {
      method: "POST", body: JSON.stringify({ startingBid: work.values.auction_min, durationMinutes: 60 }),
    }), { params: Promise.resolve({ id: work._id }) });
    assert.equal(response.status, 500);
    const saved = await db.collection<GameItem>("items").findOne({ _id: work._id });
    assert.equal(saved?.status, "claimed");
    assert.equal(saved?.time_displayed, undefined);
    assert.deepEqual(saved?.tags, ["favorite", "for sale"]);
    const gallery = await db.collection("galleries").findOne({ owner_id: "player" });
    assert.equal(gallery?.item_count, 0);
    assert.equal(gallery?.value, 0);
  });

  await t.test("promoted and permanent works reject every destructive endpoint and custom sale tag without side effects", async () => {
    for (const flags of [
      { status: "displayed", permanent: false },
      { status: "claimed", permanent: true },
      { status: "displayed", permanent: true },
    ] as const) {
      const db = client.db(`protected-actions-${flags.status}-${flags.permanent}`);
      const work = { ...offer(flags.status), ...flags, tags: [] };
      await seed(db, work);
      const api = await routes(db);
      const playerBefore = await db.collection("players").findOne({ _id: "player" });
      for (const action of ["sell", "donate", "historian", "auction", "collector"] as const) {
        const body = action === "auction"
          ? { startingBid: work.values.auction_min, durationMinutes: 60 }
          : { questId: "quest", offered: true };
        const response = await api[action](new Request("http://localhost", {
          method: "POST", body: JSON.stringify(body),
        }), { params: Promise.resolve({ id: work._id }) });
        assert.equal(response.status, 409, action);
        assert.equal((await response.json()).error, permissions.getItemDisposalPermission(
          work, action === "collector" ? "collector-sale" : action,
        ).reason, action);
      }
      const tagResponse = await api.tags(new Request("http://localhost", {
        method: "PATCH", body: JSON.stringify({ tags: ["for sale"] }),
      }), { params: Promise.resolve({ id: work._id }) });
      assert.equal(tagResponse.status, 409);
      assert.equal((await tagResponse.json()).error, permissions.getItemDisposalPermission(work, "collector-sale").reason);
      assert.deepEqual(await db.collection<GameItem>("items").findOne({ _id: work._id }), work);
      assert.deepEqual(await db.collection("players").findOne({ _id: "player" }), playerBefore);
      assert.equal(await db.collection("auctions").countDocuments(), 0);
      assert.deepEqual((await db.collection("quests").findOne({ _id: "quest" }))?.fulfilled_targets, []);
      await db.collection<GameItem>("items").updateOne({ _id: work._id }, { $set: { tags: ["for sale"] } });
      assert.equal((await invoke(api.collector)).status, 200);
      assert.deepEqual((await db.collection<GameItem>("items").findOne({ _id: work._id }))?.tags, []);
    }
  });

  await t.test("stopping promotion restores ordinary disposal and sale actions", async () => {
    for (const action of ["sell", "donate", "historian", "auction", "collector"] as const) {
      const db = client.db(`unprotected-${action}`);
      const { api, work } = await promotedGallery(db);
      assert.equal((await invoke(api.undisplay)).status, 200);
      const response = await api[action](new Request("http://localhost", {
        method: "POST",
        body: JSON.stringify(action === "auction"
          ? { startingBid: work.values.auction_min, durationMinutes: 60 }
          : { questId: "quest" }),
      }), { params: Promise.resolve({ id: work._id }) });
      assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    }
  });

  await t.test("Originals cannot be quick sold or donated, including unclaimed loot and dealer offers", async () => {
    for (const status of ["claimed", "displayed", "unclaimed", "for_sale"] as const) {
      const db = client.db(`original-disposal-${status}`);
      const original = { ...offer(status), original: true };
      await seed(db, original);
      const api = await routes(db);
      const playerBefore = await db.collection("players").findOne({ _id: "player" });
      assert.equal((await invoke(api.sell)).status, 409);
      assert.equal((await invoke(api.donate)).status, 409);
      assert.deepEqual(await db.collection<GameItem>("items").findOne({ _id: original._id }), original);
      assert.deepEqual(await db.collection("players").findOne({ _id: "player" }), playerBefore);
      if (status === "claimed") {
        assert.equal((await api.sell(new Request("http://localhost", { method: "POST" }), {
          params: Promise.resolve({ id: "keeper" }),
        })).status, 200);
        assert.equal(await db.collection<GameItem>("items").findOne({ _id: "keeper" }), null);
      }
    }
  });
  await t.test("quick sale and donation recheck Original and gallery protections before removing an item", async () => {
    for (const action of ["sell", "donate"] as const) {
      for (const protection of [{ original: true }, { permanent: true }, { status: "displayed" }] as const) {
        const db = client.db(`protected-before-removal-${action}-${Object.keys(protection)[0]}`);
        const item = offer("claimed");
        await seed(db, item);
        const playerBefore = await db.collection("players").findOne({ _id: "player" });
        const api = await routes(db, {
          "@/server/item-artwork": {
            hydrateGameItems: async (_db: Db, items: GameItem[]) => {
              await db.collection<GameItem>("items").updateOne({ _id: item._id }, { $set: protection });
              return items.map((item) => ({ ...item, artwork: { title: "Test", rarity: "common" } }));
            },
          },
        });
        assert.equal((await invoke(api[action])).status, 409);
        assert.deepEqual(await db.collection<GameItem>("items").findOne({ _id: item._id }), { ...item, ...protection });
        assert.deepEqual(await db.collection("players").findOne({ _id: "player" }), playerBefore);
      }
    }
  });
  await t.test("Originals cannot be offered through Collector toggles or custom tags, but existing offerings can be removed", async () => {
    const db = client.db("original-collector-offerings");
    const original = { ...offer("claimed"), original: true, tags: [] };
    await seed(db, original);
    const api = await routes(db);
    assert.equal((await invoke(api.collector)).status, 409);
    const tags = (value: string[]) => api.tags(new Request("http://localhost", {
      method: "PATCH", body: JSON.stringify({ tags: value }),
    }), { params: Promise.resolve({ id: "offer" }) });
    assert.equal((await tags([" for SALE "])).status, 409);
    assert.equal((await tags(["favorite"])).status, 200);
    await db.collection<GameItem>("items").updateOne({ _id: "offer" }, { $addToSet: { tags: "for sale" } });
    assert.equal((await invoke(api.collector)).status, 200);
    assert.deepEqual((await db.collection<GameItem>("items").findOne({ _id: "offer" }))?.tags, ["favorite"]);
  });
  await t.test("claim and purchase Collector shortcuts reject Originals without charging, while ordinary purchase remains available", async () => {
    for (const status of ["unclaimed", "for_sale"] as const) {
      const db = client.db(`original-collector-acquisition-${status}`);
      const original = { ...offer(status), original: true, tags: [] };
      await seed(db, original);
      const api = await routes(db);
      const playerBefore = await db.collection("players").findOne({ _id: "player" });
      assert.equal((await invoke(status === "unclaimed" ? api.claimForSale : api.setForSale)).status, 409);
      assert.equal((await api.acquireMany(new Request("http://localhost", {
        method: "POST", body: JSON.stringify({ mode: "selected", itemIds: ["offer"], setForSale: true }),
      }))).status, 409);
      assert.deepEqual(await db.collection<GameItem>("items").findOne({ _id: "offer" }), original);
      assert.deepEqual(await db.collection("players").findOne({ _id: "player" }), playerBefore);
      if (status === "for_sale") {
        assert.equal((await invoke(api.purchase)).status, 200);
      } else {
        assert.equal((await api.acquireMany(new Request("http://localhost", {
          method: "POST", body: JSON.stringify({ mode: "selected", itemIds: ["offer"], setForSale: false }),
        }))).status, 200);
      }
      assert.equal((await db.collection<GameItem>("items").findOne({ _id: "offer" }))?.status, "claimed");
    }
  });
  for (const action of ["sellAll", "donateAll"] as const) {
    await t.test(`${action} preserves Originals even with every optional protection disabled`, async () => {
      const db = client.db(`original-${action}`);
      const original = { ...offer("unclaimed"), original: true, tags: [] };
      await seed(db, original);
      await db.collection<GameItem>("items").insertOne({ ...offer("unclaimed"), _id: "ordinary", artwork_id: "ordinary-art" });
      await db.collection<{ _id: string }>("artworks").insertMany([
        { _id: "art", rarity: "common", active: true },
        { _id: "ordinary-art", rarity: "common", active: true },
      ]);
      const api = await routes(db);
      const request = () => new Request("http://localhost", { method: "POST", body: "{}" });
      const response = await api[action](request());
      assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
      assert.deepEqual(await db.collection<GameItem>("items").findOne({ _id: "offer" }), original);
      assert.equal(await db.collection<GameItem>("items").findOne({ _id: "ordinary" }), null);
      const player = await db.collection("players").findOne({ _id: "player" });
      assert.equal(player?.profile.bank_balance, action === "sellAll" ? 550 : 500);
      assert.equal(player?.profile.karma, action === "donateAll" ? 7 : 0);
      assert.equal((await api[action](request())).status, 409);
      assert.deepEqual(await db.collection<GameItem>("items").findOne({ _id: "offer" }), original);
    });
  }

  for (const action of ["sell", "donate", "historian"] as const) {
    await t.test(`purchase and ${action} works with full inventory`, async () => {
      const db = client.db(`full-${action}`);
      await seed(db);
      await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.inventory_cap": 1 } });
      const api = await routes(db);
      const response = await invoke(api[action]);
      assert.equal(response.status, 200, JSON.stringify(await response.json()));
      assert.equal(await db.collection<GameItem>("items").findOne({ _id: "offer" }), null);
      assert.equal(await db.collection("items").countDocuments({ status: "claimed" }), 1);
      const player = await db.collection<{ _id: string; profile: {
        bank_balance: number; karma: number; playthrough_stats: { items_collected: number; money_spent: number };
      } }>("players").findOne({ _id: "player" });
      assert.equal(player?.profile.bank_balance, action === "sell" ? 500 : 450);
      assert.equal(player?.profile.playthrough_stats.items_collected, 1);
      assert.equal(player?.profile.playthrough_stats.money_spent, 50);
      if (action === "donate") assert.equal(player?.profile.karma, 7);
      if (action === "historian") {
        const quest = await db.collection<{ _id: string; fulfilled_targets: { item_snapshot: GameItem }[] }>("quests")
          .findOne({ _id: "quest" });
        assert.equal(quest?.fulfilled_targets[0].item_snapshot.roll_count, -20);
      }
    });
  }
  await t.test("ordinary purchase and purchase/set-for-sale still reject full inventory", async () => {
    const db = client.db("ordinary-capacity");
    await seed(db);
    await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.inventory_cap": 1 } });
    const api = await routes(db);
    assert.equal((await invoke(api.purchase)).status, 409);
    assert.equal((await invoke(api.setForSale)).status, 409);
    assert.equal((await db.collection<GameItem>("items").findOne({ _id: "offer" }))?.status, "for_sale");
  });
  await t.test("unclaimed Historian targets require neither a slot nor money", async () => {
    const db = client.db("unclaimed-historian");
    await seed(db, offer("unclaimed"), -10);
    const api = await routes(db);
    await db.collection("players").updateOne({ _id: "player" }, { $set: { "profile.inventory_cap": 1 } });
    assert.equal((await invoke(api.historian)).status, 200);
    assert.equal(await db.collection<GameItem>("items").findOne({ _id: "offer" }), null);
  });
  await t.test("invalid quests and unaffordable donations do not acquire an offer", async () => {
    const db = client.db("invalid-disposal");
    await seed(db, offer(), 49);
    const api = await routes(db);
    assert.equal((await invoke(api.historian, "missing")).status, 409);
    assert.equal((await invoke(api.donate)).status, 409);
    assert.equal((await db.collection<GameItem>("items").findOne({ _id: "offer" }))?.status, "for_sale");
    const player = await db.collection<{ _id: string; profile: { bank_balance: number } }>("players")
      .findOne({ _id: "player" });
    assert.equal(player?.profile.bank_balance, 49);
  });
  await t.test("expired and competing acquisitions refund unsuccessful charges", async () => {
    const db = client.db("disposal-races");
    const expired = { ...offer(), expires_at: new Date(0).toISOString() };
    await seed(db, expired);
    const { acquisition } = await routes(db);
    await assert.rejects(acquisition.acquireForDisposal(db, expired), /expired/);
    await db.collection<GameItem>("items").replaceOne({ _id: "offer" }, offer());
    const results = await Promise.allSettled([
      acquisition.acquireForDisposal(db, offer()), acquisition.acquireForDisposal(db, offer()),
    ]);
    assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
    const player = await db.collection<{ _id: string; profile: {
      bank_balance: number; playthrough_stats: { items_collected: number; money_spent: number };
    } }>("players").findOne({ _id: "player" });
    assert.equal(player?.profile.bank_balance, 450);
    assert.equal(player?.profile.playthrough_stats.items_collected, 1);
    assert.equal(player?.profile.playthrough_stats.money_spent, 50);
  });
});
