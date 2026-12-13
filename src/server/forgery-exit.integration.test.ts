import assert from "node:assert/strict";
import test from "node:test";
import { Collection, MongoClient, ServerApiVersion, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

import { creditItemDisposal, recoverPendingBulkOperations } from "./bulk-sale.ts";
import { awardForgeryXpAmount, calculateForgeryOffloadXpMultiplier } from "./forgery-gameplay.ts";
import { applyXp, getXpChunk } from "./collection-gameplay.ts";
import type { ForgeryExitReward } from "./forgery-exit.ts";
import type { GameItem } from "./gameplay.ts";

const future = () => new Date(Date.now() + 180_000);
const context = { artworkTitle: "Work", rarity: "common", method: "sale" } as const;

async function seed(database: Db, returnChance = 1): Promise<GameItem> {
  await database.collection("players").insertMany(["seller", "forger"].map(_id => ({
    _id, active: true, profile: { level: 1, xp: 0, lottery_tickets: 0, bank_balance: 100 },
  })));
  await database.collection("artworks").insertOne({ _id: "effect-art", rarity: "masterpiece", effect_id: "return" });
  await database.collection("artwork_effects").insertOne({
    _id: "return", active: true, effect_type: "masterpiece", code: "MP_FORGERY_RETURN",
    parameters: { chance: returnChance, expiration_minutes: 10 },
  });
  const item = {
    _id: "forgery", artwork_id: "art", owner: "seller", status: "claimed",
    level: 1, mint: false, foil: false, unlocked: false, seasonal: false, vintage: false, lottery: 0,
    authenticity: { forgery: true, identified: false, original_owner: "forger", forgery_quality: 0.5 },
    attributes: { locked: [], unlocked: [], special: [] }, tags: [],
    values: { actual: 100, sell: 10 },
  } as GameItem;
  await database.collection("items").insertMany([
    item, { _id: "displayed", owner: "forger", artwork_id: "effect-art", status: "displayed" },
  ]);
  return item;
}

function expectedXp(item: GameItem, method: "sale" | "donation" | "collector" = "sale") {
  return Math.floor(getXpChunk(1) * calculateForgeryOffloadXpMultiplier({
    ...item, artwork: { rarity: "common" },
  }, method));
}

test("forgery disposal recovers every reward step without duplicate XP, returned items or notifications", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri(), {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  }).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const stage of ["xp", "notification", "return", "completion", "removal", "receipt"] as const) {
    for (const ambiguous of [false, true]) {
      await t.test(`${stage}: ${ambiguous ? "write succeeded but confirmation lost" : "write failed"}`, async t => {
        const db = client.db(`${stage}-${ambiguous}`);
        const item = await seed(db);
        const update = Collection.prototype.updateOne;
        const insert = Collection.prototype.insertOne;
        const remove = Collection.prototype.deleteMany;
        let failures = 0;
        async function intercept(original: (...args: never[]) => unknown, collection: Collection, args: unknown[], matches: boolean) {
          if (!matches) return original.apply(collection, args as never[]);
          failures++;
          if (ambiguous) await original.apply(collection, args as never[]);
          throw new Error("interrupted reward step");
        }
        const updateFailure = t.mock.method(Collection.prototype, "updateOne", function (...args) {
          const [filter, change] = args;
          const matches = stage === "xp"
            ? filter._id === "forger" && change.$set?.["profile.forgery_exit_reward.state"] === "credited"
            : stage === "return"
              ? this.collectionName === "items" && filter.status === "forgery_reward_pending" && change.$set?.status === "unclaimed"
              : stage === "completion"
                ? filter._id === "seller" && change.$set?.["profile.bulk_operation_receipt.forgery_reward_completed"] === true
                : stage === "receipt" && filter._id === "seller" && change.$unset?.["profile.bulk_operation_receipt"] === "";
          return intercept(update, this, args, matches);
        });
        const insertFailure = t.mock.method(Collection.prototype, "insertOne", function (...args) {
          return intercept(insert, this, args, stage === "notification" && this.collectionName === "player_notifications");
        });
        const removeFailure = t.mock.method(Collection.prototype, "deleteMany", function (...args) {
          return intercept(remove, this, args, stage === "removal" && this.collectionName === "items" && args[0].status === "bulk_sale_pending");
        });
        t.mock.method(console, "error", () => {});
        await assert.rejects(creditItemDisposal(db, item, "sale", { status: "claimed" },
          { "profile.bank_balance": 10 }, { forgeryExit: context }), /interrupted reward step/);
        assert.ok(failures > 0);
        const before = await db.collection("players").findOne({ _id: "seller" });
        const reward = before?.profile.bulk_operation_receipt?.forgery_reward as ForgeryExitReward | undefined;
        const returned = await db.collection("items").findOne({ source: "returned forgery" });
        assert.ok(returned, "the return is durably staged before disposal credit");
        const returnId = returned._id;
        updateFailure.mock.restore();
        insertFailure.mock.restore();
        removeFailure.mock.restore();
        await db.collection("artwork_effects").updateOne({ _id: "return" }, { $set: { "parameters.chance": 0 } });
        // Recovery can be driven by the forger, even if the seller does not return.
        await recoverPendingBulkOperations(db, "forger", { now: future() });
        await recoverPendingBulkOperations(db, "seller", { now: future() });
        await recoverPendingBulkOperations(db, "seller", { now: future() });
        const [seller, forger] = await Promise.all(["seller", "forger"].map(_id => db.collection("players").findOne({ _id })));
        assert.equal(seller!.profile.bank_balance, 110);
        assert.equal(forger!.profile.xp, reward?.xp ?? expectedXp(item));
        assert.equal(seller!.profile.bulk_operation_receipt, undefined);
        assert.equal(forger!.profile.forgery_exit_reward, undefined);
        assert.equal(await db.collection("items").countDocuments({ _id: item._id }), 0);
        assert.equal(await db.collection("items").countDocuments({ source: "returned forgery" }), 1);
        const delivered = await db.collection("items").findOne({ _id: returnId });
        assert.equal(delivered!.status, "unclaimed");
        assert.equal(delivered!.forgery_exit_operation, undefined);
        assert.equal(delivered!.bulk_sale_operation, undefined);
        assert.equal(await db.collection("player_notifications").countDocuments({ user_id: "forger" }), 2);
      });
    }
  }
});

test("uncredited disposals cancel staged forgery rewards, and consumed returns cannot be recreated on retry", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const credited of [false, true]) {
    await t.test(credited ? "consumed return" : "failed main credit", async t => {
      const db = client.db(`cancel-${credited}`);
      const item = await seed(db);
      const method = credited ? "updateOne" : "findOneAndUpdate";
      const original = Collection.prototype[method];
      const failure = t.mock.method(Collection.prototype, method, async function (...args) {
        const matches = credited
          ? args[1].$set?.["profile.bulk_operation_receipt.forgery_reward_completed"] === true
          : args[1].$set?.["profile.bulk_operation_receipt.state"] === "credited";
        if (matches) throw new Error("not completed");
        return original.apply(this, args);
      });
      t.mock.method(console, "error", () => {});
      await assert.rejects(creditItemDisposal(db, item, "sale", { status: "claimed" },
        { "profile.bank_balance": 10 }, { forgeryExit: context }), /not completed/);
      failure.mock.restore();
      if (credited) {
        const returned = await db.collection("items").findOne({ source: "returned forgery" });
        assert.equal(returned!.status, "unclaimed");
        await db.collection("items").deleteOne({ _id: returned!._id });
      }
      await recoverPendingBulkOperations(db, "seller", { now: future() });
      assert.equal(await db.collection("items").countDocuments({ source: "returned forgery" }), 0);
      const forger = await db.collection("players").findOne({ _id: "forger" });
      assert.equal(forger!.profile.xp, credited ? expectedXp(item) : 0);
      assert.equal(forger!.profile.forgery_exit_reward, undefined);
      assert.equal((await db.collection("players").findOne({ _id: "seller" }))!.profile.bank_balance, credited ? 110 : 100);
      if (!credited) assert.equal((await db.collection("items").findOne({ _id: item._id }))!.status, "claimed");
    });
  }
});

test("reward preparation failures and ambiguous main credits cannot lose payment or grant unpaid rewards", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  for (const stage of ["plan", "recipient", "staging", "main-credit"] as const) {
    await t.test(stage, async t => {
      const db = client.db(`preparation-${stage}`);
      const item = await seed(db);
      const update = Collection.prototype.updateOne;
      const insert = Collection.prototype.insertOne;
      const credit = Collection.prototype.findOneAndUpdate;
      let interrupted = false;
      const updateFailure = t.mock.method(Collection.prototype, "updateOne", async function (...args) {
        const change = args[1].$set;
        if (!interrupted && ((stage === "plan" && change?.["profile.bulk_operation_receipt.forgery_reward"]) ||
            (stage === "recipient" && change?.["profile.forgery_exit_reward"]))) {
          interrupted = true;
          await update.apply(this, args);
          throw new Error("preparation confirmation lost");
        }
        return update.apply(this, args);
      });
      const insertFailure = t.mock.method(Collection.prototype, "insertOne", async function (...args) {
        const result = await insert.apply(this, args);
        if (!interrupted && stage === "staging" && args[0].status === "forgery_reward_pending") {
          interrupted = true;
          throw new Error("preparation confirmation lost");
        }
        return result;
      });
      const creditFailure = t.mock.method(Collection.prototype, "findOneAndUpdate", async function (...args) {
        const result = await credit.apply(this, args);
        if (!interrupted && stage === "main-credit" && args[1].$set?.["profile.bulk_operation_receipt.state"] === "credited") {
          interrupted = true;
          throw new Error("preparation confirmation lost");
        }
        return result;
      });
      t.mock.method(console, "error", () => {});
      await assert.rejects(creditItemDisposal(db, item, "sale", { status: "claimed" },
        { "profile.bank_balance": 10 }, { forgeryExit: context }), /preparation confirmation lost/);
      assert.equal(interrupted, true);
      updateFailure.mock.restore();
      insertFailure.mock.restore();
      creditFailure.mock.restore();
      await recoverPendingBulkOperations(db, "seller", { now: future() });
      const paid = stage === "main-credit";
      assert.equal((await db.collection("players").findOne({ _id: "seller" }))!.profile.bank_balance, paid ? 110 : 100);
      assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.xp, paid ? expectedXp(item) : 0);
      assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.forgery_exit_reward, undefined);
      assert.equal(await db.collection("items").countDocuments({ status: "forgery_reward_pending" }), 0);
      assert.equal(await db.collection("items").countDocuments({ source: "returned forgery" }), paid ? 1 : 0);
      assert.equal((await db.collection("items").findOne({ _id: item._id }))?.status ?? null, paid ? null : "claimed");
    });
  }
});

test("forgery XP and Collector disposal XP retry concurrent changes instead of silently dropping rewards", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("concurrent-xp");
  const item = await seed(db, 0);
  const original = Collection.prototype.updateOne;
  let interrupted = false;
  t.mock.method(Collection.prototype, "updateOne", async function (...args) {
    if (!interrupted && args[1].$set?.["profile.forgery_exit_reward.state"] === "credited") {
      interrupted = true;
      await original.call(this, { _id: "forger" }, { $inc: { "profile.xp": 7 } });
    }
    return original.apply(this, args);
  });
  await creditItemDisposal(db, item, "sale", { status: "claimed" }, { "profile.bank_balance": 10 }, {
    xp: 15, forgeryExit: { ...context, method: "collector" },
  });
  assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.xp, expectedXp(item, "collector") + 7);
  assert.equal((await db.collection("players").findOne({ _id: "seller" }))!.profile.xp, 15);
  const before = (await db.collection("players").findOne({ _id: "forger" }))!.profile.xp;
  await Promise.all(Array.from({ length: 10 }, () => awardForgeryXpAmount(db, "forger", 1)));
  assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.xp, before + 10);
  assert.equal(await db.collection("items").countDocuments({ source: "returned forgery" }), 0);
});

test("recovery fences delayed reward credits even after another forgery disposal has completed", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("delayed-credit");
  const item = await seed(db, 0);
  let release!: () => void;
  let waiting!: () => void;
  const paused = new Promise<void>(resolve => { waiting = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  let delayed = false;
  const original = Collection.prototype.updateOne;
  t.mock.method(Collection.prototype, "updateOne", async function (...args) {
    if (!delayed && args[1].$set?.["profile.forgery_exit_reward.state"] === "credited") {
      delayed = true;
      waiting();
      await resume;
    }
    return original.apply(this, args);
  });

  const first = creditItemDisposal(db, item, "sale", { status: "claimed" }, { "profile.bank_balance": 10 }, { forgeryExit: context });
  await paused;
  try {
    await recoverPendingBulkOperations(db, "forger", { now: future() });
    const second = { ...item, _id: "second" };
    await db.collection("items").insertOne(second);
    await creditItemDisposal(db, second, "donation", { status: "claimed" }, { "profile.karma": 1 }, {
      forgeryExit: { ...context, method: "donation" },
    });
  } finally {
    release();
  }
  await first;
  const progress = applyXp(1, 0, expectedXp(item) + expectedXp(item, "donation"));
  const forger = await db.collection("players").findOne({ _id: "forger" });
  assert.equal(forger!.profile.xp, progress.xp);
  assert.equal(forger!.profile.level, progress.level);
  assert.equal(await db.collection("player_notifications").countDocuments({ user_id: "forger" }), 2);
  assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.forgery_exit_reward, undefined);
});

test("a busy forger cannot overwrite a pending reward, and later recovery releases the bounded slot", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("busy-forger");
  const item = await seed(db, 0);
  const original = Collection.prototype.insertOne;
  const failure = t.mock.method(Collection.prototype, "insertOne", function (...args) {
    if (this.collectionName === "player_notifications") throw new Error("messages unavailable");
    return original.apply(this, args);
  });
  t.mock.method(console, "error", () => {});
  await assert.rejects(creditItemDisposal(db, item, "sale", { status: "claimed" },
    { "profile.bank_balance": 10 }, { forgeryExit: context }), /messages unavailable/);
  const second = { ...item, _id: "second", owner: "other" };
  await db.collection("players").insertOne({ _id: "other", active: true, profile: { bank_balance: 0 } });
  await db.collection("items").insertOne(second);
  await assert.rejects(creditItemDisposal(db, second, "sale", { status: "claimed" },
    { "profile.bank_balance": 10 }, { forgeryExit: context }), /Another forgery reward/);
  assert.equal((await db.collection("items").findOne({ _id: second._id }))!.status, "claimed");
  assert.equal((await db.collection("players").findOne({ _id: "other" }))!.profile.bank_balance, 0);
  failure.mock.restore();
  await recoverPendingBulkOperations(db, "forger", { now: future() });
  await creditItemDisposal(db, second, "sale", { status: "claimed" }, { "profile.bank_balance": 10 }, { forgeryExit: context });
  assert.equal((await db.collection("players").findOne({ _id: "other" }))!.profile.bank_balance, 10);
  assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.forgery_exit_reward, undefined);
  assert.equal(await db.collection("player_notifications").countDocuments({ user_id: "forger" }), 2);
});

test("late staging after cancellation is cleaned without paying or leaking hidden items", async t => {
  const server = await MongoMemoryServer.create();
  const client = await new MongoClient(server.getUri()).connect();
  t.after(async () => { await client.close(); await server.stop(); });
  const db = client.db("late-staging");
  const item = await seed(db);
  let release!: () => void;
  let waiting!: () => void;
  const paused = new Promise<void>(resolve => { waiting = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const original = Collection.prototype.insertOne;
  t.mock.method(Collection.prototype, "insertOne", async function (...args) {
    if (args[0].status === "forgery_reward_pending") {
      waiting();
      await resume;
    }
    return original.apply(this, args);
  });
  const disposal = creditItemDisposal(db, item, "sale", { status: "claimed" },
    { "profile.bank_balance": 10 }, { forgeryExit: context });
  await paused;
  try {
    await recoverPendingBulkOperations(db, "seller", { now: future() });
  } finally {
    release();
  }
  await assert.rejects(disposal, /could not be credited/);
  assert.equal((await db.collection("players").findOne({ _id: "seller" }))!.profile.bank_balance, 100);
  assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.xp, 0);
  assert.equal(await db.collection("items").countDocuments({ status: "forgery_reward_pending" }), 0);
  await db.collection("items").insertOne({
    _id: "orphan", owner: "forger", status: "forgery_reward_pending",
    forgery_exit_operation: { id: "abandoned", source_player_id: "gone" },
  });
  await db.collection("players").updateOne({ _id: "forger" }, { $set: { "profile.forgery_exit_reward": {
    id: "abandoned", token: "stale", source_player_id: "gone", state: "credited",
  } } });
  await recoverPendingBulkOperations(db, "forger", { now: future() });
  assert.equal(await db.collection("items").countDocuments({ status: "forgery_reward_pending" }), 0);
  assert.equal((await db.collection("players").findOne({ _id: "forger" }))!.profile.forgery_exit_reward, undefined);
});
