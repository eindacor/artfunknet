import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { getArchiveThumbnailDiscoveryId } from "./use-archive-thumbnail-discovery.ts";
import type { observeArchiveThumbnails } from "./use-archive-thumbnail-discovery.ts";
import { getArchiveDiscoveryOwner } from "../server/archive-gameplay.ts";

const source = ts.transpileModule(
  await readFile(new URL("./use-archive-thumbnail-discovery.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

function attributes() {
  const values = new Set<string>();
  return {
    toggleAttribute(name: string, force: boolean) {
      if (force) values.add(name);
      else values.delete(name);
      return force;
    },
    removeAttribute(name: string) { values.delete(name); },
    hasAttribute(name: string) { return values.has(name); },
  };
}

function harness(ids: string[], discoveryCount = 0) {
  const elements = ids.map((id) => ({
    id,
    ready: true,
    getAttribute: () => id,
    querySelector(selector: string) {
      assert.equal(selector, '.artwork-thumbnail[data-artwork-image-state="ready"]');
      return this.ready ? {} : null;
    },
  }));
  let current = [...elements];
  const discoveries = Array.from({ length: discoveryCount }, attributes);
  const icons = discoveries.map((thumbnail) => ({
    closest(selector: string) {
      assert.equal(selector, ".artwork-thumbnail");
      return thumbnail;
    },
  }));
  let currentIcons = [...icons];
  let onIntersections: (entries: { target: object; isIntersecting: boolean; intersectionRatio: number }[]) => void;
  let onMutation: () => void;
  const observed = new Set<object>();
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let nextTimer = 0;
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const window = Object.assign(new EventTarget(), {
    setTimeout(callback: () => void, delay: number) {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout(id: number) { timers.delete(id); },
  });
  let changes = 0;
  window.addEventListener("artfunkel:archive-discoveries-change", () => { changes += 1; });
  const requests: {
    ids: string[];
    signal: AbortSignal;
    resolve: (response: { ok: boolean; json: () => Promise<{ seenItemIds: string[] }> }) => void;
  }[] = [];
  const loaded = runInNewContext(`${source}\nexports`, {
    exports: {}, AbortController, Event, window, document,
    require(id: string) {
      if (id === "react") return { useEffect() {} };
      if (id === "../server/archive-gameplay.ts") return { getArchiveDiscoveryOwner };
      assert.fail(`Unexpected dependency: ${id}`);
    },
    IntersectionObserver: class {
      constructor(callback: typeof onIntersections) { onIntersections = callback; }
      observe(element: object) { observed.add(element); }
      unobserve(element: object) { observed.delete(element); }
      disconnect() { observed.clear(); }
    },
    MutationObserver: class {
      constructor(callback: () => void) { onMutation = callback; }
      observe() {}
      disconnect() {}
    },
    fetch: (url: string, options: { body: string; signal: AbortSignal }) => {
      assert.equal(url, "/api/play/archive/seen");
      return new Promise((resolve) => requests.push({
        ids: JSON.parse(options.body).itemIds, signal: options.signal, resolve,
      }));
    },
  }) as { observeArchiveThumbnails: typeof observeArchiveThumbnails };
  const root = {
    ...attributes(),
    querySelectorAll(selector: string) {
      if (selector === "[data-archive-discovery-item]") return current;
      assert.equal(selector, ".thumbnail-archive-discovery");
      return currentIcons;
    },
  };
  const dispose = loaded.observeArchiveThumbnails(root as unknown as HTMLElement);
  return {
    elements, discoveries, document, observed, requests, timers, dispose,
    get changes() { return changes; },
    get animating() { return root.hasAttribute("data-archive-discovery-animate"); },
    intersect(index: number, ratio: number) {
      onIntersections([{ target: elements[index], isIntersecting: ratio > 0, intersectionRatio: ratio }]);
    },
    remove(index: number) {
      current = current.filter((element) => element !== elements[index]);
      onMutation();
    },
    setReady(index: number, ready: boolean) {
      elements[index].ready = ready;
      onMutation();
    },
    intersectDiscoveries(indices: number[], ratio: number) {
      onIntersections(indices.map((index) => ({
        target: discoveries[index], isIntersecting: ratio > 0, intersectionRatio: ratio,
      })));
    },
    removeDiscovery(index: number) {
      currentIcons = currentIcons.filter((icon) => icon !== icons[index]);
      onMutation();
    },
    removeAllDiscoveries() {
      currentIcons = [];
      onMutation();
    },
    runTimers() {
      const callbacks = [...timers.values()];
      timers.clear();
      for (const { callback } of callbacks) callback();
    },
    async respond(index: number, accepted = requests[index].ids, ok = true) {
      requests[index].resolve({ ok, json: async () => ({ seenItemIds: accepted }) });
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

test("only the recipient's revealed, settled thumbnails are eligible for observation", () => {
  const item = { _id: "item", owner: "player", transaction_history: [], archive_discovery_owner: "player" };
  assert.equal(getArchiveThumbnailDiscoveryId(item, "player", false), "item");
  assert.equal(getArchiveThumbnailDiscoveryId(item, "player", true), undefined);
  assert.equal(getArchiveThumbnailDiscoveryId(item, "player", false, true), undefined);
  assert.equal(getArchiveThumbnailDiscoveryId(item, "other", false), undefined);
  assert.equal(getArchiveThumbnailDiscoveryId({ ...item, archive_seen_at: "seen" }, "player", false), undefined);
});

test("auction winners can discover seen-by-seller and public lots, but historical wins do not authorize later transfers", () => {
  const transaction = {
    type: "auction" as const, from_owner: "seller", to_owner: "winner",
    occurred_at: "2026-12-12T12:00:00.000Z", source: "auction house",
  };
  const item = {
    _id: "won", owner: "winner", transaction_history: [transaction],
    archive_discovery_owner: "seller", archive_seen_at: "seller-seen",
  };
  assert.equal(getArchiveThumbnailDiscoveryId(item, "winner", false), "won");
  assert.equal(getArchiveThumbnailDiscoveryId(item, "seller", false), undefined);
  assert.equal(getArchiveThumbnailDiscoveryId({ ...item, archive_discovery_owner: null }, "winner", false), "won");
  assert.equal(getArchiveThumbnailDiscoveryId({ ...item, archive_discovery_owner: "winner" }, "winner", false), undefined);
  assert.equal(getArchiveThumbnailDiscoveryId({
    ...item, transaction_history: [transaction, { ...transaction, type: "transfer" }],
  }, "winner", false), undefined);
});

test("mounting or scrolling past offscreen thumbnails does not register them", () => {
  const browser = harness(["visible", "offscreen", "scrolled-past"]);
  browser.runTimers();
  assert.equal(browser.requests.length, 0);
  browser.intersect(0, 0.6);
  browser.intersect(1, 0.1);
  browser.intersect(2, 1);
  browser.intersect(2, 0);
  browser.runTimers();
  assert.deepEqual(browser.requests[0].ids, ["visible"]);
  assert.equal(browser.changes, 0, "the CTA waits for the server to register a discovery");
  browser.dispose();
});

test("background tabs and thumbnails removed by category changes do not count as viewed", () => {
  const browser = harness(["hidden-tab", "old-category"]);
  browser.document.visibilityState = "hidden";
  browser.intersect(0, 1);
  browser.runTimers();
  assert.equal(browser.requests.length, 0);
  browser.document.visibilityState = "visible";
  browser.document.dispatchEvent(new Event("visibilitychange"));
  browser.intersect(1, 1);
  browser.remove(1);
  browser.runTimers();
  assert.deepEqual(browser.requests[0].ids, ["hidden-tab"]);
  browser.dispose();
});

test("loading and failed artwork cannot register, and loaded thumbnails become eligible independently", async () => {
  const browser = harness(["slow", "cached", "failed"]);
  for (let index = 0; index < 3; index += 1) browser.setReady(index, false);
  browser.intersect(0, 1);
  browser.intersect(1, 1);
  browser.intersect(2, 1);
  browser.runTimers();
  assert.equal(browser.requests.length, 0);
  assert.equal(browser.observed.size, 0);
  browser.setReady(1, true);
  assert.ok(browser.observed.has(browser.elements[1]));
  browser.intersect(1, 1);
  browser.runTimers();
  assert.deepEqual(browser.requests[0].ids, ["cached"]);
  await browser.respond(0);
  browser.setReady(0, true);
  browser.intersect(0, 1);
  browser.runTimers();
  assert.deepEqual(browser.requests[1].ids, ["slow"]);
  await browser.respond(1);
  assert.equal(browser.observed.size, 0, "failed images never count as seen");
  browser.dispose();
});

test("changing a thumbnail image withdraws a pending observation until the new image loads", () => {
  const browser = harness(["changing"]);
  browser.intersect(0, 1);
  browser.setReady(0, false);
  browser.runTimers();
  assert.equal(browser.requests.length, 0);
  browser.setReady(0, true);
  browser.intersect(0, 1);
  browser.runTimers();
  assert.deepEqual(browser.requests[0].ids, ["changing"]);
  browser.dispose();
});

test("successful observations notify the archive once, deduplicate thumbnails, and retry failed writes", async () => {
  const browser = harness(["item", "item"]);
  browser.intersect(0, 1);
  browser.intersect(1, 1);
  browser.runTimers();
  assert.deepEqual(browser.requests[0].ids, ["item"]);
  await browser.respond(0, [], false);
  assert.equal(browser.changes, 0);
  assert.equal([...browser.timers.values()][0].delay, 5_000);
  browser.runTimers();
  await browser.respond(1);
  assert.equal(browser.changes, 1);
  assert.equal(browser.observed.size, 0);
  browser.runTimers();
  assert.equal(browser.requests.length, 2);
  browser.dispose();
});

test("observations are bounded and cancel cleanly when the player leaves", async () => {
  const browser = harness(Array.from({ length: 101 }, (_, index) => `item-${index}`));
  browser.elements.forEach((_, index) => browser.intersect(index, 1));
  browser.runTimers();
  assert.equal(browser.requests[0].ids.length, 100);
  await browser.respond(0);
  browser.runTimers();
  assert.deepEqual(browser.requests[1].ids, ["item-100"]);
  browser.dispose();
  assert.equal(browser.requests[1].signal.aborted, true);
  await browser.respond(1);
  assert.equal(browser.changes, 1, "late responses cannot publish discoveries for a disposed observer");
});

test("fewer than ten visible discoveries animate, while ten or more use static icons", () => {
  const browser = harness([], 12);
  assert.equal(browser.animating, false, "unknown visibility starts with inexpensive static icons");
  browser.intersectDiscoveries(Array.from({ length: 9 }, (_, i) => i), 1);
  assert.equal(browser.animating, true, "offscreen discoveries do not count toward the threshold");
  assert.ok(browser.discoveries[0].hasAttribute("data-archive-discovery-visible"));
  assert.equal(browser.discoveries[11].hasAttribute("data-archive-discovery-visible"), false);
  browser.intersectDiscoveries([9], 0.49);
  assert.equal(browser.animating, true);
  browser.intersectDiscoveries([9], 0.5);
  assert.equal(browser.animating, false, "exactly ten visible discoveries must be static");
  browser.intersectDiscoveries([10], 1);
  assert.equal(browser.animating, false);
  browser.intersectDiscoveries([9], 0);
  assert.equal(browser.animating, false, "ten remaining visible discoveries are still static");
  browser.intersectDiscoveries([10], 0);
  assert.equal(browser.animating, true, "scrolling back below ten restores the one-shot animation");
  assert.equal(browser.requests.length, 0, "indicator visibility does not issue discovery writes");
  browser.dispose();
});

test("acknowledged or removed discovery icons stop counting immediately", () => {
  const browser = harness([], 10);
  browser.intersectDiscoveries(Array.from({ length: 10 }, (_, i) => i), 1);
  assert.equal(browser.animating, false);
  browser.removeDiscovery(0);
  assert.equal(browser.animating, true);
  assert.equal(browser.discoveries[0].hasAttribute("data-archive-discovery-visible"), false);
  assert.equal(browser.observed.size, 9);
  browser.removeAllDiscoveries();
  assert.equal(browser.animating, false);
  assert.equal(browser.observed.size, 0);
  browser.dispose();
});

test("discovery icons remain observed after seen registration and clean up without stale animation state", async () => {
  const browser = harness(["new-item"], 1);
  browser.intersect(0, 1);
  browser.intersectDiscoveries([0], 1);
  browser.runTimers();
  await browser.respond(0);
  assert.equal(browser.animating, true);
  assert.equal(browser.observed.size, 1);
  assert.ok(browser.observed.has(browser.discoveries[0]));
  browser.dispose();
  assert.equal(browser.animating, false);
  assert.equal(browser.discoveries[0].hasAttribute("data-archive-discovery-visible"), false);
  browser.intersectDiscoveries([0], 1);
  assert.equal(browser.animating, false, "late observer callbacks cannot restore a disposed animation mode");
});
