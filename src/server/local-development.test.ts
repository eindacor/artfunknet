import assert from "node:assert/strict";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { isLocalDevelopment } from "./local-development.ts";

test("test accounts are limited to non-production loopback environments", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    assert.equal(isLocalDevelopment({ NODE_ENV: "development", APP_BASE_URL: `http://${host}:3000` }), true);
    assert.equal(isLocalDevelopment({ NODE_ENV: "production", APP_BASE_URL: `http://${host}:3000` }), false);
  }
  assert.equal(isLocalDevelopment({}), true, "plain local Node seed commands have no NODE_ENV or base URL");
  for (const url of ["https://artfunkel.example", "not a URL", "file://localhost", "http://localhost.example"]) {
    assert.equal(isLocalDevelopment({ APP_BASE_URL: url }), false);
  }
});

test("seeding skips test accounts outside local development and does not copy the source player's archive credit", async () => {
  const source = ts.createSourceFile("seed.mjs", await readFile(new URL("../../scripts/seed.mjs", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const seed = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "seedTestPlayers")!;
  let local = false;
  let reads = 0;
  const counts: number[] = [];
  const database = { collection: () => ({
    findOne: async () => { reads++; return { profile: { archive_variant_count: 77 } }; },
    updateOne: async (_filter: unknown, update: { $setOnInsert: { profile: { archive_variant_count: number } } }) => {
      counts.push(update.$setOnInsert.profile.archive_variant_count);
    },
  }) };
  const run = runInNewContext(`${seed.getText(source)}\nseedTestPlayers`, {
    isLocalDevelopment: () => local, process: { env: { PLAYER_EMAIL: "source@example.test" } },
    randomBytes, scryptSync, createHash, structuredClone, Date,
  }) as (database: unknown) => Promise<number>;
  assert.equal(await run(database), 0);
  assert.equal(reads, 0);
  local = true;
  assert.equal(await run(database), 5);
  assert.deepEqual(counts, [0, 0, 0, 0, 0]);
});

test("test-account administration and previously issued player sessions are rejected outside local development", async () => {
  const [adminSource, sessionSource] = await Promise.all(["admin-api.ts", "session.ts"].map(async file =>
    ts.transpileModule(await readFile(new URL(`./${file}`, import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText,
  ));
  let local = false;
  let authenticated = true;
  let queries = 0;
  const dependencies: Record<string, unknown> = {
    "server-only": {},
    "next/server": { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    "@/server/session": { getAdminSession: async () => authenticated ? { email: "admin@example.test" } : null },
    "./local-development.ts": { isLocalDevelopment: () => local },
    "./authorization.ts": { getBearerToken: () => null },
    "./mongodb.ts": { getDatabase: async () => ({
      collection: () => ({
        findOne: async (filter: { test_account?: { $ne: boolean } }) => {
          queries++;
          return filter.test_account?.$ne ? null : { _id: "test-player" };
        },
      }),
    }) },
    "next/headers": { cookies: async () => ({ get: () => ({ value: "test-token" }) }), headers: async () => new Headers() },
    "next/navigation": {},
    jose: { jwtVerify: async () => ({ payload: {
      role: "player", sub: "test-player", email: "test@example.test", screenName: "Test player",
    } }) },
  };
  const load = (source: string) => runInNewContext(`${source}\nexports`, {
    exports: {}, TextEncoder, process: { env: { SESSION_SECRET: "test-only-signing-key-with-at-least-32-characters" } },
    require(id: string) {
      assert.ok(id in dependencies, `Unexpected dependency ${id}`);
      return dependencies[id];
    },
  });
  const admin = load(adminSource) as {
    requireLocalTestAccountApi: () => Promise<{ ok: boolean; response?: Response }>;
  };
  const session = load(sessionSource) as { getPlayerSession: () => Promise<{ playerId: string } | null> };
  assert.equal((await admin.requireLocalTestAccountApi()).response?.status, 403);
  assert.equal(await session.getPlayerSession(), null);
  authenticated = false;
  assert.equal((await admin.requireLocalTestAccountApi()).response?.status, 401);
  local = true;
  authenticated = true;
  assert.equal((await admin.requireLocalTestAccountApi()).ok, true);
  assert.equal((await session.getPlayerSession())?.playerId, "test-player");
  assert.equal(queries, 2);
});
