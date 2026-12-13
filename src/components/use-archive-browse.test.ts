import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import type { ArchivePage } from "../server/archive-browse.ts";
import { getDefaultArchiveBrowseFilters, type ArchiveBrowseFilters } from "../server/archive-gameplay.ts";
import type { useArchiveBrowse as UseArchiveBrowse } from "./use-archive-browse.ts";

const require = createRequire(import.meta.url);
const source = ts.transpileModule(
  await readFile(new URL("./use-archive-browse.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } },
).outputText;

function snapshot(page = 1, total = 31): ArchivePage {
  return {
    page, total, filtered: total, pageSize: 24, artStyleIds: ["retired", "terminal"],
    records: [{ _id: `page-${page}` }] as ArchivePage["records"],
  };
}

function harness(initial = snapshot()) {
  let player = "player";
  let filters = getDefaultArchiveBrowseFilters();
  let active = true;
  let index = 0;
  let rerender = false;
  const slots: unknown[] = [];
  let effect: (() => (() => void) | undefined) | undefined;
  let cleanup: (() => void) | undefined;
  let dependencies: unknown[] = [];
  let nextTimer = 0;
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const requests: {
    query: Record<string, unknown>; signal: AbortSignal;
    resolve: (value: { ok: boolean; json: () => Promise<unknown> }) => void;
    reject: (error: Error) => void;
  }[] = [];
  const react = {
    useState(value: unknown) {
      const position = index++;
      if (!(position in slots)) slots[position] = typeof value === "function" ? value() : value;
      return [slots[position], (next: unknown) => {
        slots[position] = typeof next === "function" ? next(slots[position]) : next;
        rerender = true;
      }];
    },
    useEffect(callback: () => (() => void) | undefined, next: unknown[]) {
      if (next.length !== dependencies.length || next.some((value, i) => value !== dependencies[i])) {
        dependencies = next;
        effect = callback;
      }
    },
  };
  const { useArchiveBrowse: runHook } = runInNewContext(`${source}\nexports`, {
    exports: {}, AbortController,
    require(id: string) {
      if (id === "react") return react;
      if (id === "../server/archive-gameplay.ts") return { getDefaultArchiveBrowseFilters };
      throw new Error(`Unexpected dependency ${id}`);
    },
    window: {
      setTimeout(callback: () => void, delay: number) {
        timers.set(++nextTimer, { callback, delay });
        return nextTimer;
      },
      clearTimeout(id: number) { timers.delete(id); },
    },
    fetch(url: string, options: { signal: AbortSignal; cache: string }) {
      assert.equal(options.cache, "no-store");
      const query = JSON.parse(new URL(url, "https://example.test").searchParams.get("query")!);
      return new Promise((resolve, reject) => requests.push({ query, signal: options.signal, resolve, reject }));
    },
  }) as { useArchiveBrowse: typeof UseArchiveBrowse };
  let result: ReturnType<typeof UseArchiveBrowse>;
  function render() {
    do {
      rerender = false;
      index = 0;
      result = runHook(player, initial, filters, active);
      if (effect) {
        cleanup?.();
        const run = effect;
        effect = undefined;
        cleanup = run();
      }
    } while (rerender);
    return result;
  }
  render();
  return {
    requests, timers,
    get result() { return result; },
    render,
    update(next: { initial?: ArchivePage; filters?: ArchiveBrowseFilters; active?: boolean; player?: string }) {
      initial = next.initial ?? initial;
      filters = next.filters ?? filters;
      active = next.active ?? active;
      player = next.player ?? player;
      return render();
    },
    start() {
      const pending = [...timers.values()];
      timers.clear();
      pending.forEach(timer => timer.callback());
      return render();
    },
    async respond(index: number, body: unknown, ok = true) {
      requests[index].resolve({ ok, json: async () => body });
      await new Promise<void>(resolve => setImmediate(resolve));
      return render();
    },
    dispose() { cleanup?.(); },
  };
}

test("archive pagination uses the server's first page, fetches subsequent pages and resets filters across the entire archive", async () => {
  const h = harness();
  assert.equal(h.result.snapshot.page, 1);
  assert.equal(h.timers.size, 0);
  h.result.setPage(2);
  assert.equal(h.render().loading, true);
  h.start();
  assert.equal(h.requests[0].query.archivePage, 2);
  assert.deepEqual((await h.respond(0, snapshot(2))).snapshot, snapshot(2));
  const filters = { ...getDefaultArchiveBrowseFilters(), search: "elsewhere", artStyle: "retired" };
  h.update({ filters });
  assert.equal([...h.timers.values()][0].delay, 250);
  h.start();
  assert.equal(h.requests[1].query.archivePage, 1);
  assert.deepEqual(h.requests[1].query.archiveFilters, filters);
  const filtered = { ...snapshot(), filtered: 1, records: [{ _id: "off-page-work" }] as ArchivePage["records"] };
  assert.deepEqual((await h.respond(1, filtered)).snapshot, filtered);
  assert.deepEqual(h.result.snapshot.artStyleIds, ["retired", "terminal"]);
  h.dispose();
});

test("new filters, navigation, owner changes and unmounting cancel archive requests and ignore stale results", async () => {
  const h = harness();
  h.result.setPage(2);
  h.render();
  h.start();
  h.update({ filters: { ...getDefaultArchiveBrowseFilters(), search: "new" } });
  assert.equal(h.requests[0].signal.aborted, true);
  await h.respond(0, snapshot(2));
  assert.equal(h.result.snapshot.page, 1);
  h.start();
  h.update({ active: false });
  assert.equal(h.requests[1].signal.aborted, true);
  h.update({ active: true });
  h.start();
  const other = { ...snapshot(), records: [{ _id: "other-player-only" }] as ArchivePage["records"] };
  h.update({ player: "other", initial: other });
  await h.respond(2, snapshot(2));
  assert.deepEqual(h.result.snapshot, other);
  h.start();
  h.dispose();
  assert.equal(h.requests[3].signal.aborted, true);
});

test("archive refreshes retain page and filters, and failed page requests preserve results and can retry", async () => {
  const h = harness();
  h.result.setPage(2);
  h.render();
  h.start();
  await h.respond(0, snapshot(2));
  h.update({ initial: snapshot(1, 32) });
  h.start();
  assert.equal(h.requests[1].query.archivePage, 2);
  const refreshed = snapshot(2, 32);
  await h.respond(1, refreshed);
  h.result.setPage(3);
  h.render();
  h.start();
  const failed = await h.respond(2, null, false);
  assert.equal(failed.loading, false);
  assert.equal(failed.error, "Unable to load your archive.");
  assert.deepEqual(failed.snapshot, refreshed);
  h.result.retry();
  h.render();
  h.start();
  assert.equal(h.requests[3].query.archivePage, 3);
  const clamped = snapshot(2, 32);
  assert.deepEqual((await h.respond(3, clamped)).snapshot, clamped);
  h.dispose();
});

test("the scaling-compatible pager uses whole-result totals and disables boundaries and in-flight navigation", async () => {
  const code = ts.transpileModule(
    await readFile(new URL("./dashboard-pagination.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  const Pagination = runInNewContext(`${code}\nexports.default`, { exports: {}, require }) as
    typeof import("./dashboard-pagination.tsx").default;
  for (const [page, total, loading, previousDisabled, nextDisabled] of [
    [1, 31, false, true, false], [2, 31, false, false, true],
    [1, 31, true, true, true], [1, 0, false, true, true],
  ] as const) {
    const change = test.mock.fn();
    const props = { resource: "archives" as const, page, total, loading, pageSize: 24, onPageChange: change };
    const html = renderToStaticMarkup(React.createElement(Pagination, props));
    assert.ok(html.includes(`Page ${page} of ${total ? 2 : 1} (${total} entries)`));
    const children = Pagination(props)!.props.children;
    assert.equal(children[0].props.disabled, previousDisabled);
    assert.equal(children[2].props.disabled, nextDisabled);
    if (!previousDisabled) {
      children[0].props.onClick();
      assert.equal(change.mock.calls.at(-1)?.arguments[0], page - 1);
    }
    if (!nextDisabled) {
      children[2].props.onClick();
      assert.equal(change.mock.calls.at(-1)?.arguments[0], page + 1);
    }
  }
});

test("forgery search and initial selection find off-page archive entries without publishing stale searches", async () => {
  const parsed = ts.createSourceFile("forgery-dialog.tsx",
    await readFile(new URL("./forgery-dialog.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const component = parsed.statements.find(statement =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "ForgeryDialog",
  )!;
  const code = ts.transpileModule(component.getText(parsed), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React },
  }).outputText;
  const work = (id: string) => ({
    _id: id, artwork: { title: id, artist: "Artist", rarity: "common" },
  });
  let index = 0;
  let rerender = false;
  const slots: unknown[] = [];
  const dependencies = new Map<number, unknown[]>();
  const effects = new Map<number, () => (() => void) | undefined>();
  const cleanups = new Map<number, (() => void) | undefined>();
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const requests: {
    query: { archiveId?: string; archiveFilters?: Partial<ArchiveBrowseFilters> };
    signal: AbortSignal; resolve: (value: unknown) => void;
  }[] = [];
  const run = runInNewContext(`${code}\nForgeryDialog`, {
    React, exports: {}, AbortController,
    ArtworkThumbnail: "artwork-thumbnail", ForgeryEditor: "forgery-editor",
    getArtworkThumbnailAdjustment: () => ({}),
    useRef(value: unknown) {
      const position = index++;
      if (!(position in slots)) slots[position] = { current: value };
      return slots[position];
    },
    useState(value: unknown) {
      const position = index++;
      if (!(position in slots)) slots[position] = value;
      return [slots[position], (next: unknown) => {
        slots[position] = typeof next === "function" ? next(slots[position]) : next;
        rerender = true;
      }];
    },
    useEffect(callback: () => (() => void) | undefined, next: unknown[]) {
      const position = index++;
      const previous = dependencies.get(position);
      if (!previous || next.some((value, i) => value !== previous[i])) {
        dependencies.set(position, next);
        effects.set(position, callback);
      }
    },
    window: {
      setTimeout(callback: () => void) { timers.set(++nextTimer, callback); return nextTimer; },
      clearTimeout(id: number) { timers.delete(id); },
    },
    fetchArchivePage(query: typeof requests[number]["query"], signal: AbortSignal) {
      return new Promise(resolve => requests.push({ query, signal, resolve }));
    },
  });
  const props = {
    archives: [], archiveTotal: 31, initialArchiveId: "off-page",
    inventoryFull: false, legendaryAttributes: [], onClose() {}, onForged() {}, pricing: {},
  };
  type Node = React.ReactElement<Record<string, unknown> & { children?: React.ReactNode }>;
  let tree: Node;
  function render() {
    do {
      rerender = false;
      index = 0;
      tree = run(props);
      for (const [position, effect] of effects) {
        cleanups.get(position)?.();
        cleanups.set(position, effect());
      }
      effects.clear();
    } while (rerender);
  }
  function nodes(node: React.ReactNode = tree): Node[] {
    return React.Children.toArray(node).flatMap(child =>
      React.isValidElement(child) ? [child as Node, ...nodes((child as Node).props.children ?? null)] : [],
    );
  }
  function start() {
    const pending = [...timers.values()];
    timers.clear();
    pending.forEach(callback => callback());
    render();
  }
  async function respond(index: number, records: unknown[]) {
    requests[index].resolve({ ...snapshot(), records });
    await new Promise<void>(resolve => setImmediate(resolve));
    render();
  }
  function search(value: string) {
    const input = nodes().find(node => node.type === "input")!;
    (input.props.onChange as (event: unknown) => void)({ target: { value } });
    render();
  }
  render();
  start();
  assert.equal(requests[0].query.archiveId, "off-page");
  await respond(0, [work("off-page")]);
  assert.equal((nodes().find(node => node.type as string === "forgery-editor")!.props.archive as { _id: string })._id, "off-page");
  search("older query");
  start();
  search("new query");
  start();
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(requests[2].query.archiveFilters?.search, "new query");
  await respond(1, [work("stale")]);
  assert.equal(nodes().some(node => "aria-pressed" in node.props), false);
  await respond(2, [work("off-page-match")]);
  const result = nodes().find(node => "aria-pressed" in node.props)!;
  (result.props.onClick as () => void)();
  render();
  assert.equal((nodes().find(node => node.type as string === "forgery-editor")!.props.archive as { _id: string })._id, "off-page-match");
  assert.equal(requests.length, 3);
  cleanups.forEach(cleanup => cleanup?.());
});
