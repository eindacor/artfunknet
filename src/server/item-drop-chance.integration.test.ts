import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { MongoClient, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

import {
  migrateItemDropChances,
  migrateOriginalItemDropChances,
  migrateWeightedOriginalItemDropChances,
} from "../../scripts/database-migrations.mjs";
import type { ArtworkEffect } from "./artwork-effects.ts";
import {
  DEFAULT_ACTUAL_GAMEPLAY_CONFIG,
  DEFAULT_DEBUG_GAMEPLAY_CONFIG,
  toStoredGameplayConfig,
} from "./game-settings.ts";
import { generateDailyDrop, type Artwork, type GameItem, type LootData } from "./gameplay.ts";
import { getItemDropChanceContext, getItemDropChanceUpdate } from "./item-drop-chance.ts";
import { getDemintUpdate } from "./item-mint.ts";
import { MASTERPIECE_EFFECT_CODES } from "./masterpiece-effects.ts";
import * as gameplay from "./gameplay.ts";
import * as dropChances from "./item-drop-chance.ts";
import * as artworkInput from "./artwork-create-input.ts";
import * as reroll from "./item-reroll.ts";

async function loadArtworkRoute(database: Db, globals: Record<string, unknown> = {}) {
  const require = createRequire(import.meta.url);
  const source = await readFile(new URL("../app/api/admin/artworks/[id]/route.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  return runInNewContext(`${code}\nexports`, {
    exports: {}, console, Date, Error, ...globals,
    require: (id: string) => ({
      "next/server": require("next/server"),
      "@/server/admin-api": { requireAdminApi: async () => ({ ok: true, session: { email: "admin@example.com" } }) },
      "@/server/mongodb": { getDatabase: async () => database },
      "@/server/gameplay": gameplay,
      "@/server/item-drop-chance": dropChances,
      "@/server/artwork-create-input": artworkInput,
      "@/server/item-reroll": reroll,
      "@/server/artwork-storage": {},
      "@/server/community-reaction-cleanup": {},
      "@/server/artwork-effects": {},
      "@/server/rare-special-attributes": {},
    })[id] ?? require(id),
  }) as { PATCH: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response> };
}

async function loadAdminRoute<T>(database: Db, path: string, overrides: Record<string, unknown> = {}) {
  const require = createRequire(import.meta.url);
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependencies: Record<string, unknown> = {
    "next/server": require("next/server"),
    "@/server/admin-api": { requireAdminApi: async () => ({ ok: true, session: { email: "admin@example.com" } }) },
    "@/server/mongodb": { getDatabase: async () => database },
    "@/server/artwork-storage": {},
    "@/server/artwork-files": {},
    "@/server/artwork-image-processing": {},
    "@/server/operational-logging": {
      createOperationId: () => "item-refresh-test",
      logOperationalInfo: () => {},
      logOperationalError: () => {},
    },
    ...overrides,
  };
  for (const [, id] of code.matchAll(/require\("([^"]+)"\)/g)) {
    if (id in dependencies) continue;
    dependencies[id] = id.startsWith("@/")
      ? await import(new URL(`../${id.slice(2)}.ts`, import.meta.url).href)
      : require(id);
  }
  return runInNewContext(`${code}\nexports`, {
    exports: {}, console, Date, Error, File,
    require: (id: string) => {
      assert.ok(id in dependencies, `Unexpected dependency: ${id}`);
      return dependencies[id];
    },
  }) as T;
}

const config = {
  ...DEFAULT_ACTUAL_GAMEPLAY_CONFIG,
  rarityWeights: {
    common: 714, uncommon: 200, rare: 70, legendary: 15, masterpiece: 1,
  },
  foilProbability: 0.1,
  unlockedProbability: 0.2,
  cardRendererProbability: 0.25,
  mintProbability: 0.02,
  cardStyleWeights: {
    ...DEFAULT_ACTUAL_GAMEPLAY_CONFIG.cardStyleWeights,
    legacy: 3, postcard: 1,
  },
};

async function seed(database: Db) {
  const lootData: LootData = {
    basic_crate_cost: 1,
    items_per_basic_crate: 1,
    crate_expense_per_masterpiece: 1,
    rarity_values: {
      common: { min: 1, max: 10 },
      uncommon: { min: 10, max: 20 },
      rare: { min: 20, max: 30 },
      legendary: { min: 30, max: 40 },
      masterpiece: { min: 40, max: 50 },
    },
    seasonal_items: { common: [], uncommon: [], rare: [], legendary: [], masterpiece: [] },
    global_foil_chance: 0.9,
    global_patreon_chance: 0,
    global_unlocked_chance: 0.9,
    global_misprint_chance: 0,
  };
  await database.collection<{ _id: string }>("metadata").insertMany([
    { _id: "loot-data", loot_data: lootData },
    { _id: "gameplay-settings", gameplay: { configs: { actual: toStoredGameplayConfig(config) } } },
    { _id: "card-renderer-settings", active_renderer_ids: ["legacy", "postcard", "museum"] },
  ]);
  const artwork: Artwork = {
    _id: "art", active: true, rarity: "common", artist_id: "artist",
    artist: "Artist", title: "Test", date: 2000, genre: "Test",
    medium: "Test", value_scale: 0.5, height: 10, width: 10,
  };
  await database.collection<Artwork>("artworks").insertMany([
    artwork,
    { ...artwork, _id: "second-art" },
    { ...artwork, _id: "inactive-art", active: false },
  ]);
  await database.collection<{ _id: string }>("attributes").insertMany(
    Array.from({ length: 10 }, (_, index) => ({
      _id: `attr-${index}`, active: true, type: "test", title: "Attribute",
      description: "Test", icon: "fa-star", npc_name: "Test",
    })),
  );
  return artwork;
}

test("stored drop odds follow live configuration, generation, mutations and production backfill", async (t) => {
  const server = await MongoMemoryServer.create();
  const client = new MongoClient(server.getUri());
  t.after(async () => {
    await client.close();
    await server.stop();
  });
  await client.connect();

  await t.test("weighted original odds are rebased once and remain unchanged by later migration runs", async () => {
    const database = client.db("weighted-originals-once");
    await seed(database);
    await database.collection<Artwork>("artworks").updateOne({ _id: "art" }, { $set: { value_scale: 0 } });
    await database.collection<Artwork>("artworks").updateOne({ _id: "second-art" }, { $set: { value_scale: 1 } });
    const items = database.collection<GameItem>("items");
    const original = {
      _id: "low", artwork_id: "art", mint: false, foil: false, unlocked: false, seasonal: false,
      odds: "old odds", drop_chance_coefficient: 0.9, original_drop_chance_coefficient: 0.8,
      owner: "player", status: "claimed", values: { actual: 123 },
    } as GameItem;
    await items.insertMany([
      original,
      { ...original, _id: "high", artwork_id: "second-art" },
      { ...original, _id: "forged", odds: "forged", original_drop_chance_coefficient: 0 },
      { ...original, _id: "unavailable", mint: true, card_renderer: "arcade" },
    ]);
    await migrateItemDropChances(database);
    await migrateOriginalItemDropChances(database);
    assert.deepEqual(await migrateWeightedOriginalItemDropChances(database), { updated: 4, skipped: false });
    const rebased = await items.find({}).toArray();
    for (const item of rebased) {
      assert.equal(item.original_drop_chance_coefficient, item.drop_chance_coefficient);
      assert.equal(item.owner, original.owner);
      assert.deepEqual(item.values, original.values);
    }
    assert.equal(rebased.find(item => item._id === "low")?.original_drop_chance_coefficient, 0.476);
    assert.equal(rebased.find(item => item._id === "high")?.original_drop_chance_coefficient, 0.238);
    assert.equal(rebased.find(item => item._id === "forged")?.odds, "forged");
    assert.equal(rebased.find(item => item._id === "unavailable")?.original_drop_chance_coefficient, 0);

    await database.collection<Artwork>("artworks").updateOne({ _id: "art" }, { $set: { value_scale: 1 } });
    await items.insertOne({ ...original, _id: "created-later", original_drop_chance_coefficient: 0.123 });
    await migrateItemDropChances(database);
    await migrateOriginalItemDropChances(database);
    assert.deepEqual(await migrateWeightedOriginalItemDropChances(database), { updated: 0, skipped: true });
    for (const before of rebased) {
      assert.equal((await items.findOne({ _id: before._id }))?.original_drop_chance_coefficient, before.original_drop_chance_coefficient);
    }
    assert.equal((await items.findOne({ _id: "low" }))?.drop_chance_coefficient, 0.357);
    assert.equal((await items.findOne({ _id: "created-later" }))?.original_drop_chance_coefficient, 0.123);
  });

  await t.test("interrupted original-odds rebasing resumes without rewriting already migrated items", async () => {
    const database = client.db("weighted-originals-retry");
    await seed(database);
    const items = database.collection<GameItem>("items");
    const original = {
      artwork_id: "art", mint: false, foil: false, unlocked: false, seasonal: false,
      odds: "old odds", drop_chance_coefficient: 0.9, original_drop_chance_coefficient: 0.8,
    } as GameItem;
    await items.insertMany([{ ...original, _id: "first" }, { ...original, _id: "second" }]);
    await migrateItemDropChances(database);
    const interrupted = {
      collection(name: string) {
        if (name !== "items") return database.collection(name);
        return {
          async updateMany(...[filter, update]: Parameters<typeof items.updateMany>) {
            await items.updateOne({ ...filter, _id: "first" }, update);
            throw new Error("Migration interrupted after its first item");
          },
        };
      },
    };
    await assert.rejects(migrateWeightedOriginalItemDropChances(interrupted), /Migration interrupted/);
    assert.equal((await items.findOne({ _id: "first" }))?.original_drop_chance_coefficient, 0.357);
    assert.equal((await items.findOne({ _id: "second" }))?.original_drop_chance_coefficient, 0.8);
    await database.collection<Artwork>("artworks").updateOne({ _id: "art" }, { $set: { value_scale: 1 } });
    await migrateItemDropChances(database);
    assert.deepEqual(await migrateWeightedOriginalItemDropChances(database), { updated: 1, skipped: false });
    assert.equal((await items.findOne({ _id: "first" }))?.original_drop_chance_coefficient, 0.357);
    assert.equal((await items.findOne({ _id: "second" }))?.original_drop_chance_coefficient, 0.2856);
    assert.deepEqual(await migrateWeightedOriginalItemDropChances(database), { updated: 0, skipped: true });
  });

  await t.test("concurrent weighted original-odds migrations claim each item only once", async () => {
    const database = client.db("weighted-originals-concurrent");
    await seed(database);
    await database.collection("items").insertMany(Array.from({ length: 20 }, (_, index) => ({
      _id: String(index), artwork_id: "art", foil: false, mint: false, seasonal: false, unlocked: false,
      drop_chance_coefficient: 0.9, original_drop_chance_coefficient: 0.8,
    })));
    await migrateItemDropChances(database);
    const results = await Promise.all([
      migrateWeightedOriginalItemDropChances(database),
      migrateWeightedOriginalItemDropChances(database),
    ]);
    assert.equal(results.reduce((sum, result) => sum + result.updated, 0), 20);
    assert.equal(await database.collection("items").countDocuments({ original_drop_chance_coefficient: 0.357 }), 20);
    assert.deepEqual(await migrateWeightedOriginalItemDropChances(database), { updated: 0, skipped: true });
  });

  await t.test("value-scale edits persist only that field and refresh peer odds without changing original snapshots", async () => {
    const database = client.db("catalog-value-scale");
    await seed(database);
    await database.collection("artists").insertOne({ _id: "artist", artist_name: "Artist" });
    const generated: GameItem[] = [];
    for (const artworkId of ["art", "second-art"]) {
      generated.push(...await generateDailyDrop(database, "player", 0, {
        itemCount: 1, targetArtworkId: artworkId, conditionMinimum: 1,
        generationMap: {
          rarity: { common: 1, uncommon: 0, rare: 0, legendary: 0, masterpiece: 0 },
          foil: 0, mint: 0, unlocked: 0, cardStyle: 0, misprint: 0,
        },
      }));
    }
    const { PATCH } = await loadArtworkRoute(database);
    const update = (value: unknown) => PATCH(new Request("http://localhost/api/admin/artworks/art", {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "value-scale", value_scale: value }),
    }), { params: Promise.resolve({ id: "art" }) });
    for (const invalid of [-0.1, 1.1, null, "0.5"]) assert.equal((await update(invalid)).status, 400);
    const before = await database.collection<Artwork>("artworks").findOne({ _id: "art" });
    const response = await update(0);
    assert.equal(response.status, 200);
    const { artwork } = await response.json() as { artwork: Artwork };
    assert.equal(artwork.value_scale, 0);
    for (const [key, value] of Object.entries(before!)) {
      if (key !== "value_scale") assert.deepEqual((artwork as unknown as Record<string, unknown>)[key], value, key);
    }
    for (const [index, item] of generated.entries()) {
      const saved = await database.collection<GameItem>("items").findOne({ _id: item._id });
      assert.ok(Math.abs(saved!.drop_chance_coefficient! - 0.714 * (index === 0 ? 100 : 75) / 175) < 1e-15);
      assert.equal(saved!.original_drop_chance_coefficient, item.original_drop_chance_coefficient);
      if (index === 0) assert.notDeepEqual(saved!.values, item.values);
      else assert.deepEqual(saved!.values, item.values);
    }
    assert.equal((await update(1)).status, 200);
    assert.equal((await getItemDropChanceContext(database)).artworkProbabilities.get("art"), 0.4);
    const itemsBeforeFailure = await database.collection<GameItem>("items").find({}).toArray();
    let writes = 0;
    const failingDatabase = {
      collection(name: string) {
        const collection = database.collection(name);
        if (name !== "items") return collection;
        return new Proxy(collection, {
          get(target, key) {
            if (key === "bulkWrite") return async (...args: Parameters<typeof collection.bulkWrite>) => {
              if (++writes === 1) {
                await target.bulkWrite(args[0].slice(0, 1));
                throw new Error("Simulated peer-odds write failure");
              }
              return target.bulkWrite(...args);
            };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    } as unknown as Db;
    const failingRoute = await loadArtworkRoute(failingDatabase);
    await assert.rejects(failingRoute.PATCH(new Request("http://localhost/api/admin/artworks/art", {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "value-scale", value_scale: 0.2 }),
    }), { params: Promise.resolve({ id: "art" }) }), /Simulated peer-odds write failure/);
    assert.equal((await database.collection<Artwork>("artworks").findOne({ _id: "art" }))?.value_scale, 1);
    assert.deepEqual(await database.collection<GameItem>("items").find({}).toArray(), itemsBeforeFailure);
  });

  for (const action of ["value-scale", "catalog", "approve"] as const) {
    await t.test(`${action} refreshes every artwork item's values and current odds across owners and statuses`, async () => {
      const database = client.db(`value-scale-refresh-${action}`);
      const artwork = await seed(database);
      await database.collection("artists").insertOne({ _id: "artist", artist_name: "Artist" });
      const [generated] = await generateDailyDrop(database, "player", 0, {
        itemCount: 1, targetArtworkId: artwork._id,
        generationMap: {
          rarity: { common: 1, uncommon: 0, rare: 0, legendary: 0, masterpiece: 0 },
          foil: 0, mint: 0, unlocked: 0, cardStyle: 0, misprint: 0,
        },
      });
      const metadata = await database.collection<{ _id: string; loot_data: LootData }>("metadata").findOne({ _id: "loot-data" });
      const items = database.collection<GameItem>("items");
      await items.deleteOne({ _id: generated._id });
      const variants: Partial<GameItem>[] = [
        { _id: "claimed", owner: "first-player", status: "claimed" },
        { _id: "displayed", owner: "second-player", status: "displayed", foil: true },
        { _id: "auction", owner: "system:auction-house", status: "auctioned", mint: true, mint_value_multiplier: 3, card_renderer: "postcard" },
        { _id: "shop", owner: "system:shop", status: "for_sale", odds: "forged" },
      ];
      const originals = variants.map((variant, index) => {
        const item: GameItem = {
          ...generated, condition: 1, level: 0,
          attributes: { locked: [], unlocked: [], special: [] },
          original_drop_chance_coefficient: index === 0 ? 0 : 0.123,
          ...variant,
        };
        return { ...item, values: gameplay.calculateItemValues(item, artwork, metadata!.loot_data) };
      });
      const peer: GameItem = { ...originals[0], _id: "peer", artwork_id: "second-art" };
      await items.insertMany([...originals, peer]);
      if (action === "approve") {
        await database.collection("artworks").updateOne({ _id: artwork._id }, {
          $set: { active: false, submission_status: "pending" },
        });
        await dropChances.backfillItemDropChances(database);
      }
      const request = () => new Request("http://localhost/api/admin/artworks/art", {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify(action === "catalog" ? { ...artwork, value_scale: 1 }
          : action === "approve" ? { action, rarity: "common" } : { action, value_scale: 1 }),
      });
      const globals = { Math: Object.assign(Object.create(Math), { random: () => 0.9 }) };
      if (action === "approve") {
        const beforeArtwork = await database.collection("artworks").findOne({ _id: artwork._id });
        const beforeItems = await items.find({}).toArray();
        let failed = false;
        const failingDatabase = {
          collection(name: string) {
            const collection = database.collection(name);
            if (name !== "items") return collection;
            return new Proxy(collection, {
              get(target, key) {
                if (key === "bulkWrite") return async (...args: Parameters<typeof collection.bulkWrite>) => {
                  if (!failed) {
                    failed = true;
                    await target.bulkWrite(args[0].slice(0, 1));
                    throw new Error("Simulated approval item refresh failure");
                  }
                  return target.bulkWrite(...args);
                };
                const value = Reflect.get(target, key);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
          },
        } as unknown as Db;
        const failingRoute = await loadArtworkRoute(failingDatabase, globals);
        const failure = await failingRoute.PATCH(request(), { params: Promise.resolve({ id: artwork._id }) });
        assert.equal(failure.status, 400);
        assert.match((await failure.json()).error, /Simulated approval item refresh failure/);
        assert.deepEqual(await database.collection("artworks").findOne({ _id: artwork._id }), beforeArtwork);
        assert.deepEqual(await items.find({}).toArray(), beforeItems);
      }
      const { PATCH } = await loadArtworkRoute(database, globals);
      const response = await PATCH(request(), { params: Promise.resolve({ id: artwork._id }) });
      assert.equal(response.status, 200);
      const savedArtwork = await database.collection<Artwork>("artworks").findOne({ _id: artwork._id });
      assert.equal(savedArtwork?.value_scale, action === "approve" ? 0.9 : 1);
      const expectedValues = action === "approve" ? [7, 36, 21, 7] : [8, 40, 24, 8];
      const weight = gameplay.getArtworkGenerationWeight(savedArtwork!, metadata!.loot_data);
      const baseOdds = 0.714 * weight / (weight + 75);
      for (const [index, original] of originals.entries()) {
        const saved = await items.findOne({ _id: original._id });
        assert.equal(saved!.values.actual, expectedValues[index]);
        assert.deepEqual(saved!.values, gameplay.calculateItemValues(original, savedArtwork!, metadata!.loot_data));
        assert.equal(saved!.reroll_cost, reroll.getRerollCost(original, "common", metadata!.loot_data));
        const factor = index === 1 ? 0.1 : index === 2 ? 0.02 * 0.25 * 0.25 : 1;
        assert.ok(Math.abs(saved!.drop_chance_coefficient! - baseOdds * factor) < 1e-15);
        assert.deepEqual(saved, {
          ...original, values: saved!.values, reroll_cost: saved!.reroll_cost,
          drop_chance_coefficient: saved!.drop_chance_coefficient, odds: saved!.odds,
        });
      }
      assert.equal((await items.findOne({ _id: "shop" }))?.odds, "forged");
      const updatedPeer = await items.findOne({ _id: peer._id });
      assert.deepEqual(updatedPeer!.values, peer.values);
      assert.ok(Math.abs(updatedPeer!.drop_chance_coefficient! - 0.714 * 75 / (weight + 75)) < 1e-15);
    });
  }

  await t.test("generation rebuilds artwork selection weights and new item values immediately after value-scale edits", async t => {
    const database = client.db("generation-after-value-scale-edit");
    const artwork = await seed(database);
    await database.collection("artists").insertOne({ _id: "artist", artist_name: "Artist" });
    t.mock.method(Math, "random", () => 0.45);
    const generate = () => generateDailyDrop(database, "player", 0, {
      itemCount: 1,
      generationMap: {
        rarity: { common: 1, uncommon: 0, rare: 0, legendary: 0, masterpiece: 0 },
        foil: 0, mint: 0, unlocked: 0, cardStyle: 0, misprint: 0,
      },
    });
    assert.equal((await generate())[0].artwork_id, "art");
    const { PATCH } = await loadArtworkRoute(database);
    const update = (value: number) => PATCH(new Request("http://localhost/api/admin/artworks/art", {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "value-scale", value_scale: value }),
    }), { params: Promise.resolve({ id: "art" }) });
    assert.equal((await update(1)).status, 200);
    const [after] = await generate();
    assert.equal(after.artwork_id, "second-art", "The same roll must use the changed artwork weights");
    assert.ok(Math.abs(after.original_drop_chance_coefficient! - 0.714 * 75 / 125) < 1e-15);
    assert.equal((await update(0)).status, 200);
    const [restored] = await generate();
    assert.equal(restored.artwork_id, "art");
    assert.ok(Math.abs(restored.original_drop_chance_coefficient! - 0.714 * 100 / 175) < 1e-15);
    assert.deepEqual(restored.values, gameplay.calculateItemValues(restored, { ...artwork, value_scale: 0 },
      (await database.collection<{ _id: string; loot_data: LootData }>("metadata").findOne({ _id: "loot-data" }))!.loot_data));
  });

  await t.test("configuration and active catalog changes invalidate derived probabilities", async () => {
    const database = client.db("live-drop-config");
    await seed(database);
    const before = await getItemDropChanceContext(database);
    assert.equal(before.rarity.common, 0.714);
    assert.equal(before.artworkCounts.common, 2);
    assert.equal(before.artworkProbabilities.get("art"), 0.5);
    assert.deepEqual(before.styles, { legacy: 0.75, postcard: 0.25 });
    await database.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
      $set: { "gameplay.configs.actual.card_style_weights.postcard": 3 },
    });
    assert.deepEqual((await getItemDropChanceContext(database)).styles, {
      legacy: 0.5, postcard: 0.5,
    });
    await database.collection<Artwork>("artworks").updateOne(
      { _id: "inactive-art" }, { $set: { active: true } },
    );
    assert.equal((await getItemDropChanceContext(database)).artworkCounts.common, 3);
    await database.collection<Artwork>("artworks").updateOne(
      { _id: "art" }, { $set: { value_scale: 1 } },
    );
    const weighted = await getItemDropChanceContext(database);
    assert.equal(weighted.artworkProbabilities.get("art"), 0.25);
    assert.equal(weighted.artworkProbabilities.get("second-art"), 0.375);
  });

  await t.test("full refresh updates every value and current odds in batches without touching original odds or item state", async () => {
    const database = client.db("full-item-refresh");
    const artwork = await seed(database);
    const [base] = await generateDailyDrop(database, "player", 50, {
      itemCount: 1, targetArtworkId: artwork._id,
      generationMap: {
        rarity: config.rarityWeights, foil: 1, mint: 1, unlocked: 0,
        cardStyle: 1, cardStyles: { legacy: 1 }, misprint: 0,
      },
    });
    const items = database.collection<GameItem>("items");
    await items.deleteOne({ _id: base._id });
    const originals = Array.from({ length: 501 }, (_, index) => {
      const item: GameItem = {
        ...base, _id: `item-${index}`, owner: `owner-${index % 3}`,
        artwork_id: index === 500 ? "inactive-art" : base.artwork_id,
        status: (["claimed", "displayed", "auctioned", "for_sale", "unclaimed"] as const)[index % 5],
        drop_chance_coefficient: 0.9, original_drop_chance_coefficient: index === 0 ? 0 : 0.123,
        odds: index === 1 ? "forged" : index === 2 ? "unknown" : "stale",
        reroll_cost: -1,
        values: { actual: -1, sell: -1, purchase: -1, auction_min: -1, collector: -1, dealer: -1 },
      };
      if (index === 3) delete (item as Partial<GameItem>).original_drop_chance_coefficient;
      return item;
    });
    await items.insertMany(originals);
    const batchSizes: number[] = [];
    const monitored = {
      collection(name: string) {
        const collection = database.collection(name);
        if (name !== "items") return collection;
        return new Proxy(collection, {
          get(target, key) {
            if (key === "bulkWrite") return async (...args: Parameters<typeof collection.bulkWrite>) => {
              batchSizes.push(args[0].length);
              return target.bulkWrite(...args);
            };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    } as unknown as Db;
    assert.deepEqual(await dropChances.refreshItemValuesAndDropChances(monitored), { scanned: 501, updated: 501, skipped: 0 });
    assert.deepEqual(batchSizes, [500, 1]);
    const metadata = await database.collection<{ _id: string; loot_data: LootData }>("metadata").findOne({ _id: "loot-data" });
    const context = await getItemDropChanceContext(database);
    const artworks = await database.collection<Artwork>("artworks").find({}).toArray();
    for (const original of originals) {
      const saved = await items.findOne({ _id: original._id });
      const selectedArtwork = artworks.find(entry => entry._id === original.artwork_id)!;
      assert.deepEqual(saved, {
        ...original,
        ...dropChances.calculateItemDropChance(original, selectedArtwork, context),
        values: gameplay.calculateItemValues(original, selectedArtwork, metadata!.loot_data),
        reroll_cost: reroll.getRerollCost(original, selectedArtwork.rarity, metadata!.loot_data),
      });
    }
    assert.deepEqual(await dropChances.refreshItemValuesAndDropChances(database), { scanned: 501, updated: 0, skipped: 0 });
  });

  await t.test("a refresh cannot overwrite derived values after an item's inputs change concurrently", async () => {
    const database = client.db("concurrent-item-refresh");
    const artwork = await seed(database);
    const [item] = await generateDailyDrop(database, "player", 0, {
      itemCount: 1, targetArtworkId: artwork._id,
      generationMap: { rarity: config.rarityWeights, foil: 0, mint: 0, cardStyle: 0, unlocked: 0 },
    });
    const items = database.collection<GameItem>("items");
    await items.updateOne({ _id: item._id }, { $set: { "values.actual": -1 } });
    const concurrent = {
      collection(name: string) {
        const collection = database.collection(name);
        if (name !== "items") return collection;
        return new Proxy(collection, {
          get(target, key) {
            if (key === "bulkWrite") return async (...args: Parameters<typeof collection.bulkWrite>) => {
              await items.updateOne({ _id: item._id }, { $set: { level: item.level + 1, "values.actual": 123 } });
              return target.bulkWrite(...args);
            };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    } as unknown as Db;
    assert.deepEqual(await dropChances.refreshItemValuesAndDropChances(concurrent), { scanned: 1, updated: 0, skipped: 1 });
    const changed = await items.findOne({ _id: item._id });
    assert.equal(changed?.values.actual, 123);
    assert.equal(changed?.level, item.level + 1);
    assert.deepEqual(await dropChances.refreshItemValuesAndDropChances(database), { scanned: 1, updated: 1, skipped: 0 });
    assert.equal((await items.findOne({ _id: item._id }))?.original_drop_chance_coefficient, item.original_drop_chance_coefficient);
  });

  await t.test("overlapping refreshes serialize and finish with the latest saved configuration", async () => {
    const database = client.db("serialized-item-refresh");
    const artwork = await seed(database);
    const [item] = await generateDailyDrop(database, "player", 0, {
      itemCount: 1, targetArtworkId: artwork._id,
      generationMap: { rarity: config.rarityWeights, foil: 1, mint: 0, cardStyle: 0, unlocked: 0 },
    });
    const items = database.collection<GameItem>("items");
    await items.updateOne({ _id: item._id }, { $set: { "values.actual": -1 } });
    let writing!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { writing = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const delayed = {
      collection(name: string) {
        const collection = database.collection(name);
        if (name !== "items") return collection;
        return new Proxy(collection, {
          get(target, key) {
            if (key === "bulkWrite") return async (...args: Parameters<typeof collection.bulkWrite>) => {
              writing();
              await blocked;
              return target.bulkWrite(...args);
            };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    } as unknown as Db;
    const first = dropChances.refreshItemValuesAndDropChances(delayed);
    await started;
    try {
      await database.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
        $set: { "gameplay.configs.actual.foil_probability": 0.8 },
      });
      const second = dropChances.refreshItemValuesAndDropChances(database);
      release();
      await Promise.all([first, second]);
      const saved = await items.findOne({ _id: item._id });
      assert.equal(saved?.drop_chance_coefficient, 0.714 * 0.5 * 0.8);
      assert.equal(saved?.original_drop_chance_coefficient, item.original_drop_chance_coefficient);
      assert.deepEqual(await dropChances.refreshItemValuesAndDropChances(database), { scanned: 1, updated: 0, skipped: 0 });
    } finally {
      release();
      await first;
    }
  });

  await t.test("the manual refresh is admin-only and reports errors and complete results", async () => {
    const database = client.db("manual-item-refresh");
    await seed(database);
    const routePath = "../app/api/admin/loot-pool/refresh-items/route.ts";
    const denied = await loadAdminRoute<typeof import("../app/api/admin/loot-pool/refresh-items/route.ts")>(database, routePath, {
      "@/server/admin-api": { requireAdminApi: async () => ({ ok: false, response: Response.json({}, { status: 403 }) }) },
      "@/server/mongodb": { getDatabase: () => assert.fail("Unauthorized refresh must not access the database") },
    });
    assert.equal((await denied.POST()).status, 403);
    const failed = await loadAdminRoute<typeof denied>(database, routePath, {
      "@/server/item-drop-chance": { refreshItemValuesAndDropChances: async () => { throw new Error("refresh interrupted"); } },
    });
    assert.equal((await failed.POST()).status, 500);
    const route = await loadAdminRoute<typeof denied>(database, routePath);
    assert.deepEqual(await (await route.POST()).json(), { status: "ok", scanned: 0, updated: 0, skipped: 0 });
  });

  await t.test("configuration saves and renderer changes automatically refresh existing values and current odds", async () => {
    const database = client.db("automatic-config-refresh");
    const artwork = await seed(database);
    const [original] = await generateDailyDrop(database, "player", 50, {
      itemCount: 1, targetArtworkId: artwork._id,
      generationMap: { rarity: config.rarityWeights, foil: 1, mint: 1, unlocked: 0, cardStyle: 1, cardStyles: { legacy: 1 } },
    });
    const settings = await loadAdminRoute<typeof import("../app/api/admin/gameplay-settings/route.ts")>(
      database, "../app/api/admin/gameplay-settings/route.ts",
    );
    const metadata = await database.collection<{ _id: string; loot_data: LootData }>("metadata").findOne({ _id: "loot-data" });
    const ranges = Object.fromEntries(Object.entries(metadata!.loot_data.rarity_values)
      .map(([rarity, range]) => [rarity, { min: range.min * 10, max: range.max * 10 }]));
    const body = {
      debugEnabled: false, actual: { ...config, foilProbability: 0.5 },
      debug: DEFAULT_DEBUG_GAMEPLAY_CONFIG, rarityValues: ranges,
    };
    const items = database.collection<GameItem>("items");
    for (const debugEnabled of [false, true]) {
      body.debugEnabled = debugEnabled;
      const response = await settings.PATCH(new Request("http://localhost", { method: "PATCH", body: JSON.stringify(body) }));
      assert.equal(response.status, 200);
      assert.equal((await response.json()).itemRefresh.updated, 1);
      const saved = await items.findOne({ _id: original._id });
      assert.notEqual(saved?.drop_chance_coefficient, original.drop_chance_coefficient);
      assert.equal(saved?.original_drop_chance_coefficient, original.original_drop_chance_coefficient);
      assert.deepEqual(saved?.values, gameplay.calculateItemValues(original, artwork, { ...metadata!.loot_data, rarity_values: ranges as LootData["rarity_values"] }));
      assert.equal(saved?.mint_value_multiplier, original.mint_value_multiplier);
      assert.deepEqual(await dropChances.refreshItemValuesAndDropChances(database), { scanned: 1, updated: 0, skipped: 0 });
    }
    const beforeStyle = await items.findOne({ _id: original._id });
    const renderers = await loadAdminRoute<typeof import("../app/api/admin/card-renderers/[id]/route.ts")>(
      database, "../app/api/admin/card-renderers/[id]/route.ts",
    );
    assert.equal((await renderers.PATCH(new Request("http://localhost", {
      method: "PATCH", body: JSON.stringify({ active: false }),
    }), { params: Promise.resolve({ id: "postcard" }) })).status, 200);
    assert.notEqual((await items.findOne({ _id: original._id }))?.drop_chance_coefficient, beforeStyle?.drop_chance_coefficient);
    assert.deepEqual(await dropChances.refreshItemValuesAndDropChances(database), { scanned: 1, updated: 0, skipped: 0 });
  });

  await t.test("new uploads and imported approvals refresh the existing artwork pool", async () => {
    const database = client.db("new-artwork-refresh");
    await seed(database);
    await database.collection("artists").insertOne({ _id: "artist", artist_name: "Artist" });
    const [original] = await generateDailyDrop(database, "player", 0, {
      itemCount: 1, targetArtworkId: "art",
      generationMap: { rarity: config.rarityWeights, foil: 0, mint: 0, unlocked: 0, cardStyle: 0 },
    });
    const image = { variants: { full: { width: 100, height: 100 } } };
    const upload = await loadAdminRoute<typeof import("../app/api/admin/artworks/route.ts")>(
      database, "../app/api/admin/artworks/route.ts", {
        "@/server/artwork-storage": { publishArtworkUpload: async () => image },
      },
    );
    const draft = { artist_id: "artist", title: "New artwork", date: 2026, genre: "Test", medium: "Oil", rarity: "common", height: 100, active: true };
    const form = new FormData();
    form.set("image", new File(["fixture"], "fixture.png", { type: "image/png" }));
    form.set("metadata", JSON.stringify(draft));
    const response = await upload.POST(new Request("http://localhost", { method: "POST", body: form }));
    assert.equal(response.status, 201, await response.clone().text());
    const items = database.collection<GameItem>("items");
    const afterUpload = await items.findOne({ _id: original._id });
    assert.ok(afterUpload!.drop_chance_coefficient! < original.drop_chance_coefficient!);
    const submissionId = "imported-artwork-12345678";
    await database.collection("artwork_submissions").insertOne({
      _id: submissionId, status: "pending", image: { variants: image, sources: [] },
    });
    const approval = await loadAdminRoute<typeof import("../app/api/admin/artwork-submissions/[id]/approve/route.ts")>(
      database, "../app/api/admin/artwork-submissions/[id]/approve/route.ts",
    );
    assert.equal((await approval.POST(new Request("http://localhost", {
      method: "POST", body: JSON.stringify(draft),
    }), { params: Promise.resolve({ id: submissionId }) })).status, 200);
    const afterApproval = await items.findOne({ _id: original._id });
    assert.ok(afterApproval!.drop_chance_coefficient! < afterUpload!.drop_chance_coefficient!);
    assert.equal(afterApproval?.original_drop_chance_coefficient, original.original_drop_chance_coefficient);
    assert.deepEqual(await dropChances.refreshItemValuesAndDropChances(database), { scanned: 1, updated: 0, skipped: 0 });
  });

  await t.test("effect edits, artwork activation and seasonal configuration use the same refresh", async () => {
    const database = client.db("automatic-effect-refresh");
    const artwork = await seed(database);
    const masterpiece: Artwork = { ...artwork, _id: "masterpiece", rarity: "masterpiece", effect_id: "mint-effect" };
    const effect: ArtworkEffect = {
      _id: "mint-effect", effect_type: "masterpiece", code: MASTERPIECE_EFFECT_CODES.preservationMint,
      active: true, title: "Test", description: "Test", flavor_text: "Test",
      linked_attributes: ["attr-0"], parameters: {},
    };
    await database.collection<Artwork>("artworks").insertOne(masterpiece);
    await database.collection<ArtworkEffect>("artwork_effects").insertOne(effect);
    await database.collection("artists").insertOne({ _id: "artist", artist_name: "Artist" });
    const [original] = await generateDailyDrop(database, "player", 50, {
      itemCount: 1, targetArtworkId: masterpiece._id,
      generationMap: { rarity: config.rarityWeights, foil: 0, mint: 0, unlocked: 0, cardStyle: 0 },
    });
    assert.equal(original.mint, true);
    const effectsBase = await loadAdminRoute<typeof import("../app/api/admin/legendary-attributes/route.ts")>(
      database, "../app/api/admin/legendary-attributes/route.ts",
    );
    const effects = await loadAdminRoute<typeof import("../app/api/admin/legendary-attributes/[id]/route.ts")>(
      database, "../app/api/admin/legendary-attributes/[id]/route.ts", { "../route": effectsBase },
    );
    const effectResponse = await effects.PATCH(new Request("http://localhost", {
      method: "PATCH",
      body: JSON.stringify({
        effectType: "masterpiece", code: "TEST_OTHER_EFFECT", linkedAttributes: ["attr-0"],
        active: true, title: "Test", description: "Test", flavorText: "Test", parameters: {},
      }),
    }), { params: Promise.resolve({ id: effect._id }) });
    assert.equal(effectResponse.status, 200);
    const items = database.collection<GameItem>("items");
    assert.equal((await items.findOne({ _id: original._id }))?.drop_chance_coefficient,
      original.drop_chance_coefficient! * config.mintProbability);

    const catalog = await loadArtworkRoute(database);
    for (const active of [false, true]) {
      const response = await catalog.PATCH(new Request("http://localhost", {
        method: "PATCH", body: JSON.stringify({ ...masterpiece, active }),
      }), { params: Promise.resolve({ id: masterpiece._id }) });
      assert.equal(response.status, 200);
      const saved = await items.findOne({ _id: original._id });
      assert.equal(saved?.drop_chance_coefficient, active
        ? original.drop_chance_coefficient! * config.mintProbability : 0);
      assert.equal(saved?.original_drop_chance_coefficient, original.original_drop_chance_coefficient);
    }

    await items.updateOne({ _id: original._id }, { $set: { "values.actual": -1 } });
    const seasonal = await loadAdminRoute<typeof import("../app/api/admin/seasonal-artwork/route.ts")>(
      database, "../app/api/admin/seasonal-artwork/route.ts",
    );
    assert.equal((await seasonal.PATCH(new Request("http://localhost", {
      method: "PATCH",
      body: JSON.stringify({ selections: { common: null, uncommon: null, rare: null, legendary: null, masterpiece: masterpiece._id } }),
    }))).status, 200);
    const saved = await items.findOne({ _id: original._id });
    assert.deepEqual(saved?.values, original.values);
    assert.equal(saved?.seasonal, original.seasonal);
    assert.equal(saved?.original_drop_chance_coefficient, original.original_drop_chance_coefficient);
    assert.deepEqual(await dropChances.refreshItemValuesAndDropChances(database), { scanned: 1, updated: 0, skipped: 0 });
  });

  await t.test("new rare private auction stock stays unrevealed while public stock remains known", async () => {
    const database = client.db("auction-stock-reveal-state");
    await seed(database);
    for (const source of ["private auction", "public auction"]) {
      const [item] = await generateDailyDrop(database, "system:auction-house", 0, {
        itemCount: 1,
        source,
        status: "auctioned",
        generationMap: {
          rarity: { common: 1, uncommon: 0, rare: 0, legendary: 0, masterpiece: 0 },
          foil: 1, mint: 1, cardStyle: 1, cardStyles: { legacy: 1, postcard: 0 },
        },
      });
      assert.equal(item.revealed, source !== "private auction");
      assert.equal((await database.collection<GameItem>("items").findOne({ _id: item._id }))?.revealed, item.revealed);
    }
  });

  await t.test("generation saves baseline odds rather than boosted source or low-level odds, and deminting refreshes them", async () => {
    const database = client.db("generated-drop-odds");
    await seed(database);
    const [item] = await generateDailyDrop(database, "player", 0, {
      itemCount: 1,
      generationMap: {
        rarity: { common: 1, uncommon: 0, rare: 0, legendary: 0, masterpiece: 0 },
        foil: 1, mint: 1, cardStyle: 1, cardStyles: { legacy: 1, postcard: 0 },
      },
    });
    assert.equal(item.mint, true);
    assert.equal(item.foil, true);
    assert.equal(item.card_renderer, "legacy");
    assert.ok(Math.abs(item.drop_chance_coefficient! - 0.000133875) < 1e-18);
    assert.equal(item.odds, "1 in 7,470");
    assert.equal(item.revealed, false);
    const stored = await database.collection<GameItem>("items").findOne({ _id: item._id });
    assert.equal(stored?.drop_chance_coefficient, item.drop_chance_coefficient);
    assert.equal(stored?.revealed, false);
    assert.equal(item.original_drop_chance_coefficient, item.drop_chance_coefficient);
    assert.equal(stored?.original_drop_chance_coefficient, item.drop_chance_coefficient);
    assert.equal(item.serial_number, 1);
    assert.equal(stored?.serial_number, 1);
    assert.equal(Object.hasOwn(stored!, "serial_prefix"), false);
    assert.equal((await database.collection<Artwork>("artworks").findOne({
      _id: item.artwork_id,
    }))?.serial_counter, 1);
    const deminted = await getDemintUpdate(database, item, { card_renderer: "postcard" });
    assert.equal(deminted?.mint, false);
    assert.ok(Math.abs(deminted!.drop_chance_coefficient! - 0.0357) < 1e-18);
    assert.equal(deminted?.odds, "1 in 28");
    assert.equal(Object.hasOwn(deminted!, "original_drop_chance_coefficient"), false);
    const items = database.collection<GameItem>("items");
    await items.updateOne({ _id: item._id }, { $set: deminted! });
    await database.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
      $set: { "gameplay.configs.actual.foil_probability": 0.2 },
    });
    assert.deepEqual(await migrateItemDropChances(database), { updated: 1 });
    const recalculated = await items.findOne({ _id: item._id });
    assert.ok(Math.abs(recalculated!.drop_chance_coefficient! - 0.0714) < 1e-18);
    assert.equal(recalculated?.original_drop_chance_coefficient, item.drop_chance_coefficient);
    assert.deepEqual(await migrateItemDropChances(database), { updated: 0 });
  });

  await t.test("Legendary generation keeps items hidden even when reveal cutoffs are disabled", async () => {
    const database = client.db("legendary-reveal-floor");
    const original = await seed(database);
    const artwork: Artwork = {
      ...original, _id: "legendary", rarity: "legendary", effect_id: "legendary-test",
    };
    await database.collection<Artwork>("artworks").insertOne(artwork);
    await database.collection<ArtworkEffect>("artwork_effects").insertOne({
      _id: "legendary-test", effect_type: "legendary", code: "legendary-test",
      active: true, title: "Test effect", description: "Test",
      flavor_text: "", linked_attributes: ["attr-0", "attr-1"], parameters: {},
    });
    await database.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
      $set: { "gameplay.configs.actual.offer_reveal_thresholds": { level1: 0, level2: 0, level3: 0 } },
    });
    const [generated] = await generateDailyDrop(database, "player", 0, {
      itemCount: 1, targetArtworkId: artwork._id,
      generationMap: {
        rarity: { common: 0, uncommon: 0, rare: 0, legendary: 1, masterpiece: 0 },
        foil: 0, mint: 0, cardStyle: 0, unlocked: 0, misprint: 0,
      },
    });
    assert.ok(generated.drop_chance_coefficient! > 0.00001);
    assert.equal(generated.revealed, false);
    assert.equal((await database.collection<GameItem>("items").findOne({ _id: generated._id }))?.revealed, false);
  });

  await t.test("guaranteed-Mint effect odds include styles only until de-minted, preserving original odds during migration", async () => {
    const database = client.db("guaranteed-mint-drop-odds");
    const original = await seed(database);
    const artwork: Artwork = {
      ...original, _id: "masterpiece", rarity: "masterpiece", effect_id: "always-mint",
    };
    await database.collection<Artwork>("artworks").insertOne(artwork);
    await database.collection<ArtworkEffect>("artwork_effects").insertOne({
      _id: "always-mint",
      effect_type: "masterpiece",
      code: MASTERPIECE_EFFECT_CODES.preservationMint,
      active: true,
      title: "Preserved Mint",
      description: "Always generated Mint.",
      flavor_text: "",
      linked_attributes: ["attr-0"],
      parameters: {},
    });
    await database.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
      $set: {
        "gameplay.configs.actual.mint_probability": 0,
        "gameplay.configs.actual.offer_reveal_thresholds": { level1: 0, level2: 0, level3: 0 },
      },
    });
    const [item] = await generateDailyDrop(database, "player", 0, {
      itemCount: 1,
      targetArtworkId: artwork._id,
      generationMap: {
        rarity: { common: 1, uncommon: 0, rare: 0, legendary: 0, masterpiece: 0 },
        foil: 0, mint: 0, unlocked: 0, misprint: 0,
        cardStyle: 1, cardStyles: { legacy: 1, postcard: 0 },
      },
    });
    assert.equal(item.mint, true);
    assert.equal(item.card_renderer, "legacy");
    assert.ok(Math.abs(item.drop_chance_coefficient! - 0.0001875) < 1e-18);
    assert.equal(item.odds, "1 in 5,333");
    assert.equal(item.revealed, false);
    const saved = await database.collection<GameItem>("items").findOne({ _id: item._id });
    assert.equal(saved?.revealed, false);
    assert.equal(Object.hasOwn(saved!, "artwork"), false);
    const chance = await getItemDropChanceUpdate(database, item, artwork);
    assert.equal(chance.drop_chance_coefficient, item.drop_chance_coefficient);
    assert.equal(chance.odds, item.odds);
    const deminted = await getDemintUpdate(database, item, { card_renderer: "postcard" });
    assert.equal(deminted?.mint, false);
    assert.equal(deminted?.drop_chance_coefficient, 0.001);
    assert.equal(deminted?.odds, "1 in 1,000");
    const items = database.collection<GameItem>("items");
    await items.updateOne({ _id: item._id }, {
      $set: { drop_chance_coefficient: 0, odds: "Not currently droppable" },
    });
    assert.deepEqual(await migrateItemDropChances(database), { updated: 1 });
    const backfilled = await items.findOne({ _id: item._id });
    assert.equal(backfilled?.mint, true);
    assert.equal(backfilled?.drop_chance_coefficient, item.drop_chance_coefficient);
    assert.equal(backfilled?.odds, item.odds);
    assert.deepEqual(await migrateItemDropChances(database), { updated: 0 });
    await items.updateOne({ _id: item._id }, {
      $set: {
        ...deminted!,
        card_renderer: "postcard",
        drop_chance_coefficient: 0.00025,
        odds: "1 in 4,000",
      },
    });
    assert.deepEqual(await migrateItemDropChances(database), { updated: 1 });
    const updatedDeminted = await items.findOne({ _id: item._id });
    assert.equal(updatedDeminted?.drop_chance_coefficient, 0.001);
    assert.equal(updatedDeminted?.odds, "1 in 1,000");
    assert.equal(updatedDeminted?.original_drop_chance_coefficient, item.original_drop_chance_coefficient);
    assert.deepEqual(await migrateItemDropChances(database), { updated: 0 });
    assert.deepEqual(await migrateOriginalItemDropChances(database), { updated: 0 });
    await database.collection<ArtworkEffect>("artwork_effects").updateOne(
      { _id: artwork.effect_id }, { $set: { active: false } },
    );
    assert.equal((await getItemDropChanceUpdate(database, item, artwork))
      .drop_chance_coefficient, 0);
  });

  await t.test("production migration updates every item including untouched Mint, in batches, idempotently", async () => {
    const database = client.db("backfilled-drop-odds");
    await seed(database);
    const items = database.collection<{
      _id: string; artwork_id: string; mint: boolean; odds: string;
      drop_chance_coefficient?: number;
      original_drop_chance_coefficient?: number;
    }>("items");
    const originals = Array.from({ length: 502 }, (_, index) => ({
      _id: `item-${index}`, artwork_id: "art", mint: true,
      condition: 1, mint_value_multiplier: 2, foil: false,
      unlocked: false, seasonal: false, status: "claimed",
      owner: "player", odds: "old odds", values: { actual: 123 },
    }));
    await items.insertMany(originals);
    await items.updateOne({ _id: "item-1" }, {
      $set: { original_drop_chance_coefficient: 0 },
    });
    await items.updateOne({ _id: "item-2" }, {
      $set: { original_drop_chance_coefficient: 0.123 },
    });
    await items.insertMany([
      { ...originals[0], _id: "seasonal", mint: false, seasonal: true },
      { ...originals[0], _id: "forged", odds: "forged" },
      {
        ...originals[0], _id: "transferred-style", mint: false,
        card_renderer: "postcard", drop_chance_coefficient: 0.044625,
        odds: "1 in 22",
      },
      {
        ...originals[0], _id: "rounded-one", mint: false,
        drop_chance_coefficient: 0.714, odds: "1 in 1",
      },
    ]);
    assert.deepEqual(await migrateItemDropChances(database), { updated: 506 });
    const updated = await items.findOne({ _id: "item-0" });
    assert.deepEqual(updated, {
      ...originals[0], drop_chance_coefficient: 0.00714, odds: "1 in 140",
    });
    assert.equal((await items.findOne({ _id: "seasonal" }))?.drop_chance_coefficient, 0.357);
    assert.equal((await items.findOne({ _id: "forged" }))?.odds, "forged");
    const styled = await items.findOne({ _id: "transferred-style" });
    assert.equal(styled?.drop_chance_coefficient, 0.357);
    assert.equal(styled?.odds, "1 in 3");
    const roundedOne = await items.findOne({ _id: "rounded-one" });
    assert.equal(roundedOne?.drop_chance_coefficient, 0.357);
    assert.equal(roundedOne?.odds, "1 in 3");
    assert.deepEqual(await migrateItemDropChances(database), { updated: 0 });
    await database.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
      $set: { "gameplay.configs.actual.mint_probability": 0.01 },
    });
    assert.deepEqual(await migrateItemDropChances(database), { updated: 503 });
    assert.equal((await items.findOne({ _id: "item-501" }))?.drop_chance_coefficient, 0.00357);
    assert.equal((await items.findOne({ _id: "item-1" }))?.original_drop_chance_coefficient, 0);
    assert.equal((await items.findOne({ _id: "item-2" }))?.original_drop_chance_coefficient, 0.123);
    assert.equal(Object.hasOwn((await items.findOne({ _id: "item-0" }))!,
      "original_drop_chance_coefficient"), false);
  });

  await t.test("original-odds migration initializes only missing snapshots from refreshed coefficients once", async () => {
    const database = client.db("legacy-original-drop-odds");
    await seed(database);
    const items = database.collection<{
      _id: string;
      artwork_id: string;
      mint: boolean;
      odds: string;
      drop_chance_coefficient: number;
      original_drop_chance_coefficient?: number;
    }>("items");
    const legacy = {
      _id: "legacy-mint", artwork_id: "art", mint: true, foil: false,
      unlocked: false, seasonal: false, odds: "Admin created",
      drop_chance_coefficient: 0.99, condition: 1, values: { actual: 123 },
    };
    await items.insertMany([
      legacy,
      { ...legacy, _id: "seasonal", mint: false, seasonal: true },
      { ...legacy, _id: "forged", mint: false, odds: "forged" },
      { ...legacy, _id: "zero-chance", card_renderer: "inactive" },
      { ...legacy, _id: "existing-zero", original_drop_chance_coefficient: 0 },
      { ...legacy, _id: "existing-original", original_drop_chance_coefficient: 0.123 },
    ]);
    assert.deepEqual(await migrateItemDropChances(database), { updated: 6 });
    const refreshed = await items.find({}).toArray();
    assert.deepEqual(await migrateOriginalItemDropChances(database), { updated: 4 });
    for (const before of refreshed) {
      assert.deepEqual(await items.findOne({ _id: before._id }), {
        ...before,
        original_drop_chance_coefficient:
          before.original_drop_chance_coefficient ?? before.drop_chance_coefficient,
      });
    }
    assert.equal((await items.findOne({ _id: "legacy-mint" }))?.original_drop_chance_coefficient, 0.00714);
    assert.equal((await items.findOne({ _id: "seasonal" }))?.original_drop_chance_coefficient, 0.357);
    assert.equal((await items.findOne({ _id: "forged" }))?.original_drop_chance_coefficient, 0.357);
    assert.equal((await items.findOne({ _id: "zero-chance" }))?.original_drop_chance_coefficient, 0);
    assert.deepEqual(await migrateOriginalItemDropChances(database), { updated: 0 });

    await database.collection("metadata").updateOne({ _id: "gameplay-settings" }, {
      $set: { "gameplay.configs.actual.mint_probability": 0.01 },
    });
    assert.deepEqual(await migrateItemDropChances(database), { updated: 3 });
    assert.deepEqual(await migrateOriginalItemDropChances(database), { updated: 0 });
    const migrated = await items.findOne({ _id: "legacy-mint" });
    assert.equal(migrated?.drop_chance_coefficient, 0.00357);
    assert.equal(migrated?.original_drop_chance_coefficient, 0.00714);
    assert.equal((await items.findOne({ _id: "existing-zero" }))?.original_drop_chance_coefficient, 0);
    assert.equal((await items.findOne({ _id: "existing-original" }))?.original_drop_chance_coefficient, 0.123);
    assert.equal((await items.findOne({ _id: "forged" }))?.odds, "forged");

    const invalid = [
      { _id: "missing-current" },
      { _id: "null-current", drop_chance_coefficient: null },
      { _id: "string-current", drop_chance_coefficient: "0.5" },
      { _id: "negative-current", drop_chance_coefficient: -0.1 },
      { _id: "large-current", drop_chance_coefficient: 1.1 },
    ];
    await database.collection("items").insertMany(invalid);
    assert.deepEqual(await migrateOriginalItemDropChances(database), { updated: 0 });
    for (const item of invalid) {
      assert.deepEqual(await database.collection("items").findOne({ _id: item._id }), item);
    }
  });
});
