import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { MongoClient, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import ts from "typescript";

import { DEFAULT_ACTUAL_GAMEPLAY_CONFIG } from "./game-settings.ts";
import {
  calculateItemValues,
  generateDailyDrop,
  type Artwork,
  type GameItem,
  type ItemAttribute,
  type LootData,
} from "./gameplay.ts";
import type { ArtworkEffect } from "./artwork-effects-core.ts";
import { getRerollCost } from "./item-reroll.ts";
import { setupTestDb } from "./test-utils/db-setup.ts";
import {
  RAFFLE_DEFAULT_BUFFER_COUNT,
  RAFFLE_GENERATION_CHANCES,
  getNextRaffleDrawAt,
  getLotteryPrizeDrawOutcome,
  ensureRaffleState,
  RAFFLE_OWNER_ID,
  RAFFLE_STATE_ID,
  selectWeightedRaffleEntry,
  type RaffleState,
} from "./raffle-gameplay.ts";

test("lottery drawings run weekly on Monday at noon America/New_York", () => {
  assert.equal(
    getNextRaffleDrawAt(new Date("2026-09-07T15:30:00.000Z")).toISOString(),
    "2026-09-07T16:00:00.000Z",
  );
  assert.equal(
    getNextRaffleDrawAt(new Date("2026-09-07T18:30:00.000Z")).toISOString(),
    "2026-09-14T16:00:00.000Z",
  );
  assert.equal(
    getNextRaffleDrawAt(new Date("2026-10-31T18:30:00.000Z")).toISOString(),
    "2026-11-02T17:00:00.000Z",
  );
});

test("lottery starts with three replacement items in its expandable buffer", () => {
  assert.equal(RAFFLE_DEFAULT_BUFFER_COUNT, 3);
});

test("random lottery prizes use elevated special property chances", () => {
  assert.ok(RAFFLE_GENERATION_CHANCES.foil >= 0.2);
  assert.ok(RAFFLE_GENERATION_CHANCES.unlocked >= 0.3);
  assert.ok(RAFFLE_GENERATION_CHANCES.mint >= 0.1);
  assert.equal(RAFFLE_GENERATION_CHANCES.cardStyle, 1);
});

test("lottery state preserves buffer entries beyond the default size", async () => {
  const server = await MongoMemoryServer.create();
  const client = new MongoClient(server.getUri());
  try {
    await client.connect();
    const database = client.db("expandable-lottery-buffer");
    const prizes = ["prize-1", "prize-2", "prize-3"].map((item_id) => ({
      item_id,
      potency: 1,
    }));
    const buffer = [
      "buffer-1",
      "buffer-2",
      "buffer-3",
      "buffer-4",
      "buffer-5",
    ].map((item_id) => ({ item_id, potency: 1 }));
    await database.collection("items").insertMany(
      [...prizes, ...buffer].map((prize) => ({
        _id: prize.item_id,
        owner: RAFFLE_OWNER_ID,
        lottery: prize.potency,
        card_renderer: "legacy",
      })),
    );
    await database.collection("metadata").insertOne({
      _id: RAFFLE_STATE_ID,
      prizes,
      buffer_prizes: buffer,
      next_draw_at: "2026-10-02T16:00:00.000Z",
      previous_winners: [],
    });

    const state = await ensureRaffleState(
      database,
      DEFAULT_ACTUAL_GAMEPLAY_CONFIG,
      new Date("2026-10-01T16:00:00.000Z"),
    );
    assert.deepEqual(state.buffer_prizes, buffer);
    assert.equal(state.next_draw_at, "2026-10-05T16:00:00.000Z");
  } finally {
    await client.close();
    await server.stop();
  }
});

test("lottery entry selection is weighted by allocated tickets", () => {
  const entries = [{ tickets: 1 }, { tickets: 9 }];
  assert.equal(selectWeightedRaffleEntry(entries, () => 0), entries[0]);
  assert.equal(selectWeightedRaffleEntry(entries, () => 0.11), entries[1]);
  assert.equal(selectWeightedRaffleEntry(entries, () => 0.99), entries[1]);
});

test("lottery draw outcomes award hits and roll over misses", () => {
  assert.equal(getLotteryPrizeDrawOutcome(10, 1, true), "award");
  assert.equal(getLotteryPrizeDrawOutcome(10, 1, false), "rollover");
  assert.equal(getLotteryPrizeDrawOutcome(10, 10, false), "award");
});

test("unticketed lottery items roll over until level ten then expire", () => {
  assert.equal(getLotteryPrizeDrawOutcome(0, 1, true), "rollover");
  assert.equal(getLotteryPrizeDrawOutcome(0, 9, false), "rollover");
  assert.equal(getLotteryPrizeDrawOutcome(0, 10, true), "replace");
});

async function loadLotteryPatch(database: Db) {
  const source = await readFile(new URL("../app/api/admin/lottery/route.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    "@/components/item-cards/catalog": await import("../components/item-cards/catalog.ts"),
    "@/server/mongodb": { getDatabase: async () => database },
    "@/server/admin-api": {
      requireAdminApi: async () => ({ ok: true, session: { email: "admin@example.com" } }),
    },
  };
  for (const [, name] of code.matchAll(/require\("([^"]+)"\)/g)) {
    if (name in dependencies) continue;
    assert.ok(name.startsWith("@/server/"), `Unexpected dependency: ${name}`);
    dependencies[name] = await import(new URL(`./${name.slice("@/server/".length)}.ts`, import.meta.url).href);
  }
  const route = runInNewContext(`${code}\nexports`, {
    exports: {}, console, Date,
    require: (name: string) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  }) as { PATCH: (request: Request) => Promise<Response> };
  return (properties: Record<string, unknown>) => route.PATCH(new Request("http://localhost/api/admin/lottery", {
    method: "PATCH",
    body: JSON.stringify({
      pool: "buffer", condition: 0.65, itemLevel: 12, potency: 3,
      foil: true, unlocked: false, mint: false, seasonal: true, cardRenderer: "legacy",
      ...properties,
    }),
  }));
}

test("admin lottery edits use normal effect-aware item generation", async (t) => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => {
    await client.close();
    await server.stop();
  });
  const database = client.db("lottery-item-updates");
  const attributes = Array.from({ length: 10 }, (_, index) => ({
    _id: `attribute-${index}`, title: `Attribute ${index}`, active: true,
    type: "regular", description: "", icon: "fa-user", npc_name: `Visitor ${index}`,
  })) satisfies ItemAttribute[];
  await setupTestDb(database, null, {
    attributes,
    artworks: (["common", "rare", "legendary", "masterpiece"] as const).map(rarity => ({
      _id: `${rarity}-art`, rarity, title: `${rarity} artwork`, active: true,
      artist: "Artist", artist_id: "artist", date: 2026, genre: "Abstract",
      medium: "Oil", width: 80, height: 100, value_scale: 0.5,
      ...(rarity === "rare" ? { special_attributes: ["attribute-2"] } : {}),
      ...(rarity === "legendary" || rarity === "masterpiece"
        ? { effect_id: `${rarity}-effect`, special_attributes: ["attribute-9"] }
        : {}),
    })),
  });
  await database.collection<ArtworkEffect>("artwork_effects").insertMany([
    {
      _id: "legendary-effect", effect_type: "legendary", code: "TEST_LEGENDARY",
      active: true, title: "Legendary effect", description: "", flavor_text: "",
      linked_attributes: ["attribute-0", "attribute-1"], parameters: {},
    },
    {
      _id: "masterpiece-effect", effect_type: "masterpiece", code: "TEST_MASTERPIECE",
      active: true, title: "Masterpiece effect", description: "", flavor_text: "",
      linked_attributes: ["attribute-2"], parameters: {},
    },
  ]);
  const generated = await generateDailyDrop(database, RAFFLE_OWNER_ID, 50, {
    itemCount: 6, targetArtworkId: "common-art", status: "claimed", source: "lottery",
    generationMap: {
      rarity: { common: 1, uncommon: 0, rare: 0, legendary: 0, masterpiece: 0 },
      foil: 0, mint: 0, unlocked: 0, cardStyle: 1, misprint: 0,
    },
  });
  await database.collection<RaffleState>("metadata").insertOne({
    _id: RAFFLE_STATE_ID,
    prizes: generated.slice(0, 3).map(item => ({ item_id: item._id, potency: 1 })),
    buffer_prizes: generated.slice(3).map(item => ({ item_id: item._id, potency: 1 })),
    next_draw_at: getNextRaffleDrawAt(new Date()).toISOString(),
    previous_winners: [],
  });
  const patch = await loadLotteryPatch(database);
  const itemId = generated[3]._id;
  const metadata = await database.collection<{ _id: string; loot_data: LootData }>("metadata")
    .findOne({ _id: "loot-data" });
  assert.ok(metadata);

  for (const rarity of ["legendary", "masterpiece", "rare", "common"] as const) {
    await t.test(`${rarity} edits retain the effect, correct counts, rolls and identity`, async () => {
      const artwork = await database.collection<Artwork>("artworks").findOne({ _id: `${rarity}-art` });
      assert.ok(artwork);
      for (const unlocked of [false, true]) {
        const response = await patch({ itemId, artworkId: artwork._id, unlocked });
        assert.equal(response.status, 200, await response.clone().text());
        const { item } = await response.json() as { item: GameItem & { artwork: Artwork } };
        const expectedSpecial = rarity === "legendary"
          ? ["attribute-0", "attribute-1"]
          : rarity === "masterpiece" || rarity === "rare" ? ["attribute-2"] : [];
        assert.deepEqual(item.attributes.special.map(attribute => attribute._id), expectedSpecial);
        assert.equal(item.attributes.locked.length, rarity === "common" || unlocked ? 0 : 1);
        assert.equal(item.attributes.unlocked.length, rarity === "common" ? 1 : rarity === "masterpiece" ? unlocked ? 4 : 3 : unlocked ? 2 : 1);
        const all = [...item.attributes.special, ...item.attributes.locked, ...item.attributes.unlocked];
        assert.equal(new Set(all.map(attribute => attribute._id)).size, all.length);
        assert.ok(item.attributes.special.every(attribute => attribute.value! >= 0.8 && attribute.value! <= 1));
        assert.equal(item.artwork.effect_id, artwork.effect_id);
        assert.equal(item._id, itemId);
        assert.equal(item.owner, RAFFLE_OWNER_ID);
        assert.equal(item.source, generated[3].source);
        assert.deepEqual(item.transaction_history, generated[3].transaction_history);
        assert.equal(item.original_drop_chance_coefficient, generated[3].original_drop_chance_coefficient);
        assert.equal(item.lottery, 3);
        assert.equal(item.level, 12);
        assert.deepEqual(item.values, calculateItemValues(item, artwork, metadata.loot_data));
        assert.equal(item.reroll_cost, getRerollCost(item, rarity, metadata.loot_data));
        const stored = await database.collection<GameItem>("items").findOne({ _id: itemId });
        assert.deepEqual(stored?.attributes, item.attributes);
        assert.equal(stored?.artwork_id, artwork._id);
        assert.equal(stored?.serial_number, item.serial_number);

        const saved = await patch({ itemId, artworkId: artwork._id, unlocked, potency: 5, mint: true });
        assert.equal(saved.status, 200);
        const sameArtwork = (await saved.json()).item as GameItem;
        assert.deepEqual(sameArtwork.attributes, item.attributes, "ordinary property edits must not reroll valid attributes");
        assert.equal(sameArtwork.serial_number, item.serial_number);
        assert.equal(sameArtwork.condition, 1);
        assert.equal(sameArtwork.lottery, 5);
      }
    });
  }

  await t.test("saving an already-broken prize repairs its missing special attributes", async () => {
    const selected = { itemId, artworkId: "masterpiece-art", unlocked: true };
    assert.equal((await patch(selected)).status, 200);
    await database.collection<GameItem>("items").updateOne({ _id: itemId }, {
      $set: { "attributes.special": [] },
    });
    const repaired = await patch(selected);
    assert.equal(repaired.status, 200);
    assert.deepEqual((await repaired.json()).item.attributes.special.map((attribute: ItemAttribute) => attribute._id), ["attribute-2"]);
  });

  await t.test("invalid artwork effects reject updates without changing the saved prize", async () => {
    const items = database.collection<GameItem>("items");
    const before = await items.findOne({ _id: itemId });
    const stateBefore = await database.collection<RaffleState>("metadata").findOne({ _id: RAFFLE_STATE_ID });
    const effects = database.collection<ArtworkEffect>("artwork_effects");
    await effects.updateOne({ _id: "legendary-effect" }, { $set: { active: false } });
    const inactive = await patch({ itemId, artworkId: "legendary-art" });
    assert.equal(inactive.status, 400);
    assert.match((await inactive.json()).error, /no active matching effect/);
    await effects.updateOne({ _id: "legendary-effect" }, {
      $set: { active: true, linked_attributes: ["attribute-0", "missing"] },
    });
    const missing = await patch({ itemId, artworkId: "legendary-art" });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error, /special attribute missing is unavailable/);
    assert.deepEqual(await items.findOne({ _id: itemId }), before);
    assert.deepEqual(await database.collection<RaffleState>("metadata").findOne({ _id: RAFFLE_STATE_ID }), stateBefore);
  });
});
