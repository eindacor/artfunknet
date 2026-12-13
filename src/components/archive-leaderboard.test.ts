import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import type { ArchiveLeaderboardPage } from "../server/archive-leaderboard.ts";
import type ArchiveLeaderboardComponent from "./archive-leaderboard.tsx";
import type { fetchArchiveLeaderboardPage, useArchiveLeaderboard } from "./archive-leaderboard.tsx";

const require = createRequire(import.meta.url);
const source = ts.transpileModule(await readFile(new URL("./archive-leaderboard.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const pagination = runInNewContext(`${ts.transpileModule(
  await readFile(new URL("./dashboard-pagination.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  },
).outputText}\nexports`, { exports: {}, require });

function load(react: unknown = React, globals: Record<string, unknown> = {}) {
  return runInNewContext(`${source}\nexports`, {
    exports: {}, AbortController, Error,
    require(id: string) {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return require(id);
      if (id === "./dashboard-pagination") return pagination;
      throw new Error(`Unexpected dependency ${id}`);
    },
    ...globals,
  }) as {
    default: typeof ArchiveLeaderboardComponent;
    useArchiveLeaderboard: typeof useArchiveLeaderboard;
    fetchArchiveLeaderboardPage: typeof fetchArchiveLeaderboardPage;
  };
}

function snapshot(page = 1): ArchiveLeaderboardPage {
  return {
    page, pageSize: 10, total: 21,
    records: [{ playerId: "player", screenName: "A & B", variantCount: 1234, rank: (page - 1) * 10 + 1 }],
  };
}

function harness() {
  const slots: unknown[] = [];
  let index = 0;
  let dependencies: unknown[] | undefined;
  let effect: (() => () => void) | undefined;
  let cleanup: (() => void) | undefined;
  let refreshKey: string | null = null;
  const requests: {
    url: string; options: RequestInit;
    resolve: (value: { ok: boolean; json: () => Promise<ArchiveLeaderboardPage> }) => void;
    reject: (error: Error) => void;
  }[] = [];
  const react = {
    useState(value: unknown) {
      const position = index++;
      if (!(position in slots)) slots[position] = value;
      return [slots[position], (next: unknown) => {
        slots[position] = typeof next === "function" ? next(slots[position]) : next;
      }];
    },
    useEffect(callback: () => () => void, next: unknown[]) {
      if (!dependencies || next.some((value, i) => value !== dependencies![i])) {
        dependencies = next; effect = callback;
      }
    },
  };
  const { useArchiveLeaderboard: runHook } = load(react, {
    fetch: (url: string, options: RequestInit) => new Promise((resolve, reject) => {
      requests.push({ url, options, resolve, reject });
    }),
  });
  function render() {
    index = 0;
    const result = runHook("player", refreshKey);
    if (effect) {
      cleanup?.();
      const next = effect; effect = undefined; cleanup = next();
    }
    return result;
  }
  return {
    requests, render,
    refresh(key: string) { refreshKey = key; return render(); },
    async respond(index: number, body: ArchiveLeaderboardPage) {
      requests[index].resolve({ ok: true, json: async () => body });
      await new Promise<void>(resolve => setImmediate(resolve));
      return render();
    },
    async reject(index: number) {
      requests[index].reject(new Error("offline"));
      await new Promise<void>(resolve => setImmediate(resolve));
      return render();
    },
    dispose() { cleanup?.(); },
  };
}

test("archive rankings show loading, public totals, current-player indication and shared pagination, including an empty board", () => {
  const initial = load().default;
  const loadingHtml = renderToStaticMarkup(React.createElement(initial, { playerId: "player", refreshKey: null }));
  assert.match(loadingHtml, /<header><h3>Archive rankings<\/h3><\/header><div class="archive-leaderboard-content"><p role="status">Loading rankings/);
  for (const board of [snapshot(), { ...snapshot(), records: [], total: 0 }]) {
    const Component = load({
      ...React,
      useState(value: unknown) {
        return React.useState(value && typeof value === "object" && "snapshot" in value
          ? { key: JSON.stringify(["player", null, 1, 0]), snapshot: board, error: "" } : value);
      },
    }).default;
    const html = renderToStaticMarkup(React.createElement(Component, { playerId: "player", refreshKey: null }));
    assert.match(html, /aria-label="Archive rankings"/);
    assert.match(html, /<header><h3>Archive rankings<\/h3><\/header><div class="archive-leaderboard-content">/);
    assert.doesNotMatch(html, /Ranked by discovered variants/);
    assert.match(html, /aria-label="rankings pages"/);
    assert.doesNotMatch(html, /Loading rankings|aria-busy/);
    if (board.total) {
      assert.match(html, /archive-ranking-self/);
      assert.match(html, /A &amp; B \(you\)/);
      assert.match(html, /1,234/);
      assert.match(html, /Page 1 of 3 \(21 players\)/);
    } else {
      assert.match(html, /No players ranked yet/);
      assert.match(html, /Page 1 of 1 \(0 players\)/);
    }
  }
});

test("ranking page changes and new discoveries refresh cancellably; late responses cannot overwrite newer pages and failures can retry", async () => {
  const ui = harness();
  assert.equal(ui.render().loading, true);
  assert.equal(ui.requests[0].url, "/api/play/archive-leaderboard?page=1");
  assert.equal(ui.requests[0].options.cache, "no-store");
  let current = await ui.respond(0, snapshot());
  assert.equal(current.loading, false);
  current.setPage(2); ui.render();
  current.setPage(3); ui.render();
  assert.equal(ui.requests[1].options.signal?.aborted, true);
  current = await ui.respond(2, snapshot(3));
  assert.equal(current.snapshot?.page, 3);
  current = await ui.respond(1, snapshot(2));
  assert.equal(current.snapshot?.page, 3);
  assert.equal(ui.refresh("new-discovery").loading, true);
  current = await ui.reject(3);
  assert.equal(current.error, "offline");
  assert.equal(current.snapshot?.page, 3);
  assert.equal(current.loading, false);
  current.retry(); ui.render();
  current = await ui.respond(4, snapshot(2));
  assert.equal(current.snapshot?.page, 2, "server-clamped pagination is displayed");
  assert.equal(current.error, "");
  current.setPage(1); ui.render();
  ui.dispose();
  assert.equal(ui.requests[5].options.signal?.aborted, true);
});

test("ranking fetches surface server errors and safely handle non-JSON failures", async () => {
  for (const body of [{ error: "Please retry later." }, null]) {
    const { fetchArchiveLeaderboardPage: fetchPage } = load(React, {
      fetch: async () => ({ ok: false, json: async () => { if (!body) throw new Error("HTML error"); return body; } }),
    });
    await assert.rejects(fetchPage(1), body ? /Please retry later/ : /Unable to load archive rankings/);
  }
});
