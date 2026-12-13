import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import type { ArchiveDiscoverySnapshot } from "../server/archive-discoveries.ts";
import { getArchivePropertyOptions } from "../server/archive-gameplay.ts";
import type { DailyEventCallToAction } from "../server/daily-event-attention.ts";
import type { HydratedPlayerArtworkArchive } from "../server/item-artwork.ts";
import { SOCIAL_BATTERY_MAX } from "../server/social-battery.ts";
import { TutorialElement } from "../shared/tutorial.ts";
import type ArchiveDiscoveriesComponent from "./archive-discoveries.tsx";
import type ArchiveEntryDialogComponent from "./archive-entry-dialog.tsx";
import type { useArchiveDiscoveries as UseArchiveDiscoveries } from "./archive-discoveries.tsx";
import { CARD_COSMETICS, getCardCosmetic } from "./item-cards/catalog.ts";
import type PlayerDashboardToolbarComponent from "./player-dashboard-toolbar.tsx";

const require = createRequire(import.meta.url);
const badgeSource = ts.createSourceFile("shared.tsx",
  await readFile(new URL("./item-cards/shared.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const badgeNames = new Set(["ArchivedCategoryBadges", "ArchivedArtStyleBadges", "getCardCosmeticFrom"]);
const badges = runInNewContext(`${ts.transpileModule(badgeSource.statements.filter(statement =>
  ts.isFunctionDeclaration(statement) && badgeNames.has(statement.name?.text ?? ""),
).map(statement => statement.getText(badgeSource)).join("\n"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText}\nexports`, {
  exports: {}, require, getCardCosmetic, useCardCosmetics: () => CARD_COSMETICS,
});
const source = ts.transpileModule(
  await readFile(new URL("./archive-discoveries.tsx", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
).outputText;

function load(react: unknown, globals: Record<string, unknown> = {}) {
  return runInNewContext(`${source}\nexports`, {
    exports: {},
    require: (id: string) => {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return require(id);
      if (id === "./artwork-thumbnail") {
        return { default: ({ artworkId, alt }: { artworkId: string; alt: string }) =>
          React.createElement("span", { className: "artwork-thumbnail", "data-artwork-id": artworkId, "aria-label": alt || undefined }) };
      }
      if (id === "./item-cards/shared") return badges;
      throw new Error(`Unexpected dependency: ${id}`);
    },
    ...globals,
  }) as { default: typeof ArchiveDiscoveriesComponent; useArchiveDiscoveries: typeof UseArchiveDiscoveries };
}

function snapshot(id = "one", unread = true): ArchiveDiscoverySnapshot {
  return {
    latestId: id,
    unread,
    unacknowledgedItemIds: unread ? ["source-item"] : [],
    recent: [{
      id, sourceItemId: "source-item", acknowledged: !unread,
      artworkId: "artwork", title: "A & B", rarity: "rare",
      modifiers: ["standard", "foil", "seasonal"], artStyle: "legacy",
      discoveredAt: "2026-12-12T12:00:00.000Z",
    }],
  };
}

async function loadArchiveEntryDialog() {
  const code = ts.transpileModule(
    await readFile(new URL("./archive-entry-dialog.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  return runInNewContext(`${code}\nexports.default`, {
    exports: {},
    require(id: string) {
      if (id === "react") return { useEffect() {}, useRef: () => ({ current: null }) };
      if (id === "react/jsx-runtime") return require(id);
      if (id === "./artwork-thumbnail") return {
        default: ({ className, alt }: { className: string; alt: string }) =>
          React.createElement("span", { className, "aria-label": alt }),
      };
      if (id === "./item-cards/shared") return badges;
      if (id === "@/server/archive-gameplay") return { getArchivePropertyOptions };
      throw new Error(`Unexpected dependency ${id}`);
    },
  }) as typeof ArchiveEntryDialogComponent;
}

function dialogArchive(): HydratedPlayerArtworkArchive {
  return {
    _id: "player:artwork", owner: "player", artwork_id: "artwork",
    modifiers: ["standard", "foil"], art_styles: ["terminal"], artStyles: ["terminal"],
    created_at: "2026-12-12T12:00:00.000Z", updated_at: "2026-12-12T12:00:00.000Z",
    artwork: {
      _id: "artwork", artist_id: "constable", artist: "John Constable",
      title: "Salisbury Cathedral from the Meadows", date: 1831, medium: "Oil on canvas",
      genre: "Landscape", height: 151.8, width: 189.9, rarity: "rare", active: true, value_scale: 0.5,
    },
  };
}

function harness(initial = snapshot(), active = false) {
  let player = "player";
  let index = 0;
  let rerender = false;
  const slots: unknown[] = [];
  let effect: (() => () => void) | undefined;
  let cleanup: (() => void) | undefined;
  let dependencies: unknown[] = [];
  const timers = new Map<number, () => void>();
  const intervals = new Map<number, () => void>();
  let nextTimer = 0;
  const window = Object.assign(new EventTarget(), {
    setTimeout: (callback: () => void) => {
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimeout: (id: number) => timers.delete(id),
    setInterval: (callback: () => void) => {
      intervals.set(++nextTimer, callback);
      return nextTimer;
    },
    clearInterval: (id: number) => intervals.delete(id),
  });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const requests: {
    options: RequestInit;
    resolve: (value: { ok: boolean; json: () => Promise<ArchiveDiscoverySnapshot> }) => void;
    reject: (error: Error) => void;
  }[] = [];
  const react = {
    useState(value: unknown) {
      const position = index++;
      if (!(position in slots)) slots[position] = value;
      return [slots[position], (next: unknown) => {
        slots[position] = next;
        rerender = true;
      }];
    },
    useRef(value: unknown) {
      const position = index++;
      if (!(position in slots)) slots[position] = { current: value };
      return slots[position];
    },
    useEffect(callback: () => () => void, next: unknown[]) {
      if (next.length !== dependencies.length || next.some((value, i) => value !== dependencies[i])) {
        dependencies = next;
        effect = callback;
      }
    },
  };
  const { useArchiveDiscoveries: runHook } = load(react, {
    window, document, AbortController,
    fetch: (url: string, options: RequestInit) => {
      assert.equal(url, "/api/play/archive/discoveries");
      return new Promise((resolve, reject) => {
        requests.push({ options, resolve, reject });
      });
    },
  });
  let result: ReturnType<typeof UseArchiveDiscoveries>;
  function render() {
    do {
      rerender = false;
      index = 0;
      result = runHook(player, initial, active);
    } while (rerender);
    if (effect) {
      cleanup?.();
      const callback = effect;
      effect = undefined;
      cleanup = callback();
    }
    return result.snapshot;
  }
  render();
  return {
    requests, window, document,
    render,
    update(nextInitial: ArchiveDiscoverySnapshot, nextActive = active, nextPlayer = player) {
      initial = nextInitial;
      active = nextActive;
      player = nextPlayer;
      return render();
    },
    start() {
      const pending = [...timers.values()];
      timers.clear();
      pending.forEach(callback => callback());
    },
    tick() { intervals.forEach(callback => callback()); },
    async respond(index: number, body: ArchiveDiscoverySnapshot, ok = true) {
      requests[index].resolve({ ok, json: async () => body });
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

test("a recent discovery provides an animated overlay and compact status icon without a text badge", async () => {
  const code = ts.transpileModule(
    await readFile(new URL("./item-thumbnail.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  const { default: Thumbnail } = runInNewContext(`${code}\nexports`, {
    exports: {},
    require: (id: string) => {
      if (id === "react/jsx-runtime") return require(id);
      if (id === "./artwork-thumbnail") return {
        default: ({ children }: { children: React.ReactNode }) => React.createElement("span", { className: "artwork-thumbnail" }, children),
      };
      if (id === "./item-expiration-display") return { ItemExpirationTint: () => null };
      if (id === "./item-cards/artwork-image-adjustments") return { getArtworkThumbnailAdjustment: () => ({}) };
      throw new Error(`Unexpected dependency: ${id}`);
    },
  }) as { default: typeof import("./item-thumbnail.tsx").default };
  for (const archiveDiscovery of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(Thumbnail, {
      archiveDiscovery,
      item: { artwork_id: "art", card_renderer: "museum", date_received: "", foil: false, repairing: false, status: "unclaimed", tags: [] },
    }));
    if (archiveDiscovery) {
      assert.match(html, /aria-label="New archive discovery" class="fa fa-archive thumbnail-archive-discovery" role="img"/);
      assert.match(html, /aria-label="New archive discovery" class="fa fa-archive thumbnail-archive-discovery-static" role="img"/);
      assert.doesNotMatch(html, /thumbnail-status-watermarks/, "the discovery icon has its own fixed slot, not a wrapping row");
    } else {
      assert.doesNotMatch(html, /thumbnail-archive-discovery/);
    }
    assert.doesNotMatch(html, /badge|>New discovery</);
  }
});

test("discovery entries link their thumbnail and title while retaining shared variant badges and timestamps", () => {
  const Component = load(React).default;
  const html = renderToStaticMarkup(React.createElement(Component, {
    discoveries: snapshot().recent, onOpenEntry: () => false,
  }));
  assert.match(html, /<aside class="archive-discoveries" aria-label="Recent archive discoveries"><header><h3>Recent discoveries<\/h3><\/header><ul aria-label="Recent discoveries" tabindex="0">/);
  assert.match(html, /class="artwork-thumbnail" data-artwork-id="artwork"/);
  assert.match(html, /<a [^>]+><span class="rarity-text rare">A &amp; B<\/span><\/a>/);
  assert.match(html, /<a [^>]+aria-label="Open archive entry for A &amp; B"><span class="artwork-thumbnail" data-artwork-id="artwork"><\/span><\/a>/);
  assert.equal(html.match(/<a /g)?.length, 2);
  assert.match(html, /class="item-property-badge property-foil">foil<\/span>/);
  assert.match(html, /class="item-property-badge property-seasonal">seasonal<\/span>/);
  assert.ok(html.includes(renderToStaticMarkup(React.createElement(badges.ArchivedArtStyleBadges, { styles: ["legacy"] }))));
  assert.match(html, /<time dateTime="2026-12-12T12:00:00.000Z">Dec 12, 2026, 12:00[^<]*UTC<\/time>/);
  assert.doesNotMatch(html, /New variant discovered/);
  assert.doesNotMatch(html, /property-standard/);
  const standard = snapshot().recent.map(discovery => ({
    ...discovery, modifiers: ["standard"] as const, artStyle: "museum",
  }));
  assert.match(renderToStaticMarkup(React.createElement(Component, {
    discoveries: standard.map(discovery => ({ ...discovery, modifiers: [...discovery.modifiers] })),
    onOpenEntry: () => false,
  })), /class="item-property-badge property-standard">standard<\/span>/);
  const emptyHtml = renderToStaticMarkup(React.createElement(Component, {
    discoveries: [], onOpenEntry: () => false,
  }));
  assert.match(emptyHtml, /<header><h3>Recent discoveries<\/h3><\/header><p>No variants discovered yet\.<\/p>/);
  assert.doesNotMatch(emptyHtml, /tabindex/);
});

test("discovery art-style badges match archive dialog numbering and catalog names without adding Museum Label", () => {
  const Component = load(React).default;
  for (const [artStyle, name] of [
    ["legacy", "OG"],
    ["terminal", "Vaporwave Archive"],
    ["custom-style", "custom-style"],
    ["museum", ""],
  ]) {
    const html = renderToStaticMarkup(React.createElement(Component, {
      discoveries: snapshot().recent.map(discovery => ({ ...discovery, artStyle })),
      onOpenEntry: () => false,
    }));
    if (name) {
      assert.ok(html.includes(`${name}</span>`), `${artStyle} must appear in a visible badge, not just a tooltip`);
      assert.ok(html.includes(renderToStaticMarkup(React.createElement(badges.ArchivedArtStyleBadges, { styles: [artStyle] }))));
    } else {
      assert.doesNotMatch(html, /archived-art-style-badges/);
    }
    assert.doesNotMatch(html, /Museum Label/);
  }
});

test("archive entry information precedes variants while the forge action stays directly under the artwork", async () => {
  const Component = await loadArchiveEntryDialog();
  const onForge = test.mock.fn();
  const tree = Component({
    archive: dialogArchive(), activeArtStyles: ["museum", "terminal", "legacy"],
    seasonalEligible: false, onClose() {}, onForge,
  });
  type Element = React.ReactElement<{ "aria-label"?: string; className?: string; children?: React.ReactNode }>;
  const content = React.Children.only(tree.props.children) as Element;
  const children = React.Children.toArray(content.props.children) as Element[];
  const visuals = children.find(child => child.props.className === "archive-entry-dialog-visuals");
  assert.ok(visuals);
  const [artwork, forge] = React.Children.toArray(visuals.props.children) as Element[];
  assert.equal(artwork.props.className, "archive-entry-dialog-artwork");
  assert.equal(forge.type, "button");
  assert.equal((forge.props as { onClick: unknown }).onClick, onForge);
  const details = children.find(child => child.props.className === "archive-entry-dialog-details");
  assert.ok(details, "identity, badges and information share the column beside the artwork");
  const groups = React.Children.toArray(details.props.children) as Element[];
  assert.equal(groups[0].props.className, "archive-entry-dialog-heading");
  const sections = groups.filter(child => child.type === "section");
  assert.deepEqual(sections.map(section =>
    section.props["aria-label"] ?? React.Children.toArray(
      (React.Children.toArray(section.props.children)[0] as Element).props.children,
    ).join(""),
  ), ["Artwork information", "Modifier variants (2/6)", "Art style variants (1/2)"]);
  assert.equal(sections[0].props.className, "archive-entry-dialog-info complete-item-record");
  const html = renderToStaticMarkup(tree);
  assert.match(html, /Salisbury Cathedral from the Meadows/);
  assert.match(html, /John Constable/);
  assert.match(html, /aria-label="foil, discovered"/);
  assert.match(html, /aria-label="mint, not discovered"/);
  assert.match(html, /<dt>Date<\/dt><dd>1831<\/dd>/);
  assert.match(html, /<dt>Medium<\/dt><dd>Oil on canvas<\/dd>/);
  assert.match(html, /<dt>Genre<\/dt><dd>Landscape<\/dd>/);
  assert.match(html, /<dt>Dimensions<\/dt><dd>151.8 \u00d7 189.9 cm<\/dd>/);
  assert.match(html, /<dt>Rarity<\/dt><dd><span class="rarity-text rare">rare<\/span><\/dd>/);
});

test("archive entry variant counts match unique displayed badges and seasonal eligibility", async () => {
  const Component = await loadArchiveEntryDialog();
  for (const [modifiers, artStyles, seasonalEligible, expected] of [
    [[], [], true, ["0/7", "0/2"]],
    [["standard", "foil", "foil", "seasonal"], ["museum", "terminal", "terminal", "retired-style"], false, ["3/7", "2/3"]],
  ] as const) {
    const html = renderToStaticMarkup(Component({
      archive: {
        ...dialogArchive(), modifiers: [...modifiers],
        art_styles: [...artStyles], artStyles: [...artStyles],
      },
      activeArtStyles: ["museum", "terminal", "terminal", "legacy"],
      seasonalEligible, onClose() {}, onForge() {},
    }));
    assert.deepEqual(
      [...html.matchAll(/<h3>(.*?)<\/h3>/g)].map(([, heading]) => heading),
      [`Modifier variants (${expected[0]})`, `Art style variants (${expected[1]})`],
    );
  }
});

test("archive entry information remains visible without an available art-style badge section", async () => {
  const Component = await loadArchiveEntryDialog();
  const html = renderToStaticMarkup(Component({
    archive: { ...dialogArchive(), art_styles: [], artStyles: [] }, activeArtStyles: ["museum"],
    seasonalEligible: false, onClose() {}, onForge() {},
  }));
  assert.doesNotMatch(html, /Art style variants|archived-art-style-badges/);
  assert.match(html, /Modifier variants/);
  assert.match(html, /Artwork information/);
  assert.match(html, /Oil on canvas/);
});

test("discovery thumbnail and title links open the same entry and preserve native navigation for modified clicks or stale data", () => {
  const Component = load(React).default;
  const artworkId = "art/with spaces&symbols";
  for (const [found, target] of [
    [true, "thumbnail"], [true, "title"], [false, "thumbnail"], [false, "title"],
  ] as const) {
    const onOpenEntry = test.mock.fn(() => found);
    const tree = Component({
      discoveries: snapshot().recent.map(discovery => ({ ...discovery, artworkId })),
      onOpenEntry,
    }) as React.ReactElement<{ children: React.ReactElement[] }>;
    const list = tree.props.children[1] as React.ReactElement<{ children: React.ReactElement[] }>;
    const entry = list.props.children[0];
    const link = (target === "thumbnail" ? entry.props.children[0] : entry.props.children[1].props.children[0]) as React.ReactElement<{
      href: string; onClick: (event: React.MouseEvent<HTMLAnchorElement>) => void;
    }>;
    assert.equal(link.props.href, "/play?section=archive&archiveArtwork=art%2Fwith%20spaces%26symbols");
    const preventDefault = test.mock.fn();
    const event = {
      button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, preventDefault,
    };
    for (const modifiers of [
      { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 },
    ]) {
      link.props.onClick({ ...event, ...modifiers } as unknown as React.MouseEvent<HTMLAnchorElement>);
    }
    assert.equal(onOpenEntry.mock.callCount(), 0);
    assert.equal(preventDefault.mock.callCount(), 0);
    link.props.onClick(event as unknown as React.MouseEvent<HTMLAnchorElement>);
    assert.equal(onOpenEntry.mock.callCount(), 1);
    assert.equal(onOpenEntry.mock.calls[0].arguments[0], artworkId);
    assert.equal(preventDefault.mock.callCount(), Number(found));
  }
});

test("style-only discoveries never invent a standard modifier and modifier-only discoveries omit known styles", () => {
  const Component = load(React).default;
  for (const [modifiers, artStyle, label] of [
    [[], "arcade", "Pixel Art"],
    [["seasonal"], null, "seasonal"],
    [["vintage"], null, "vintage"],
  ] as const) {
    const html = renderToStaticMarkup(React.createElement(Component, {
      discoveries: snapshot().recent.map(discovery => ({ ...discovery, modifiers: [...modifiers], artStyle })),
      onOpenEntry: () => false,
    }));
    const displayedLabel = artStyle ? getCardCosmetic(artStyle)?.name ?? artStyle : label;
    assert.ok(html.includes(`${displayedLabel}</span>`));
    assert.doesNotMatch(html, /property-standard|New variant discovered/);
    assert.equal(html.includes("archived-category-badges"), modifiers.length > 0);
    assert.equal(html.includes("archived-art-style-badges"), artStyle !== null);
  }
});

test("toolbar exposes archive attention separately and combines it with daily reminders in the mobile menu", async () => {
  async function loadComponent(relative: string, dependencies: Record<string, unknown> = {}) {
    const code = ts.transpileModule(
      await readFile(new URL(relative, import.meta.url), "utf8"),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
    ).outputText;
    return runInNewContext(`${code}\nexports`, {
      exports: {},
      require: (id: string) => {
        if (id === "react") return React;
        if (id === "react/jsx-runtime") return require(id);
        assert.ok(id in dependencies, `Unexpected component dependency: ${id}`);
        return dependencies[id];
      },
    });
  }
  const Toolbar = (await loadComponent("./player-dashboard-toolbar.tsx", {
    "./responsive-menu": await loadComponent("./responsive-menu.tsx"),
    "./progress-bar/progress-bar": { default: () => null },
    "@/server/social-battery": { SOCIAL_BATTERY_MAX },
    "@/shared/tutorial": { TutorialElement },
  })).default as typeof PlayerDashboardToolbarComponent;
  const daily: DailyEventCallToAction[] = [
    { day: 3, label: "Live", description: "Join the live auction", expiresAt: null },
    { day: 5, label: "Claim", description: "Claim your free Ultimate crate", expiresAt: null },
  ];
  for (const archiveDiscoveriesUnread of [true, false]) {
    for (const dailyEventCallsToAction of [daily, []]) {
      const html = renderToStaticMarkup(React.createElement(Toolbar, {
        archiveDiscoveriesUnread, dailyEventCallsToAction,
        level: 1, isMaxLevel: false, offerCount: 0, onSelect: () => {},
        questCount: 0, section: "collection", socialBattery: 100, xp: 0, xpGoal: 100,
      }));
      const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
      const archive = buttons.find(button => button.includes('data-tutorial-navigation="archive"'))!;
      const events = buttons.find(button => button.includes('data-tutorial-navigation="daily"'))!;
      const toggle = buttons.find(button => button.includes('class="responsive-menu-toggle"'))!;
      assert.ok(archive && events && toggle);
      assert.match(archive, /<span>Archive<\/span>/);
      assert.doesNotMatch(archive, /\(\d[\d,]*\)/, "The archive tab does not render a total");
      if (archiveDiscoveriesUnread) {
        assert.match(archive, /aria-label="Archive: new variants discovered"/);
        assert.match(archive, /class="navigation-attention-badge">!<\/span>/);
      } else {
        assert.doesNotMatch(archive, /new variants discovered|navigation-attention-badge/);
      }
      const descriptions = dailyEventCallsToAction.map(action => action.description);
      const labels = [
        ...(descriptions.length ? [`Daily Events: ${descriptions.join("; ")}`] : []),
        ...(archiveDiscoveriesUnread ? ["Archive: new variants discovered"] : []),
      ];
      const count = descriptions.length + Number(archiveDiscoveriesUnread);
      assert.ok(toggle.includes(`aria-label="Home menu${labels.length ? `. ${labels.join("; ")}` : ""}"`));
      if (count > 0) {
        assert.match(toggle, new RegExp(`class="navigation-attention-badge"[^>]*>${count}</span>`));
      } else {
        assert.doesNotMatch(toggle, /navigation-attention-badge/);
      }
      if (descriptions.length > 0) {
        assert.ok(events.includes(`aria-label="Daily Events: ${descriptions.join("; ")}"`));
        assert.match(events, /class="navigation-attention-badge">2<\/span>/);
      } else {
        assert.doesNotMatch(events, /navigation-attention-badge/);
      }
    }
  }
});

test("inactive polling retains attention; entering the archive acknowledges only the fetched latest ID", async () => {
  const initial = snapshot();
  const hook = harness(initial);
  hook.start();
  assert.equal((await hook.respond(0, initial)).unread, true);
  assert.equal(hook.requests.length, 1);
  hook.update(initial, true);
  hook.start();
  await hook.respond(1, snapshot("two"));
  assert.equal(hook.requests[2].options.method, "POST");
  assert.deepEqual(JSON.parse(hook.requests[2].options.body as string), { throughId: "two" });
  assert.equal((await hook.respond(2, snapshot("two", false))).unread, false);
  hook.dispose();
});

test("failed refresh and acknowledgement retain the snapshot and retry on the next poll", async () => {
  const hook = harness(snapshot(), true);
  hook.start();
  await hook.reject(0);
  assert.equal(hook.requests[1].options.method, "POST");
  assert.equal((await hook.respond(1, snapshot("one", false), false)).unread, true);
  hook.tick();
  await hook.respond(2, snapshot());
  assert.equal((await hook.respond(3, snapshot("one", false))).unread, false);
  hook.dispose();
});

test("slow successful requests publish and acknowledge discoveries even when polling ticks while they are pending", async () => {
  const hook = harness(snapshot(), true);
  hook.start();
  hook.tick();
  hook.tick();
  assert.equal((await hook.respond(0, snapshot("two"))).latestId, "two");
  assert.equal(hook.requests[1].options.method, "POST");
  hook.tick();
  assert.equal((await hook.respond(1, snapshot("two", false))).unread, false);
  assert.equal(hook.requests.length, 2);
  hook.tick();
  assert.equal(hook.requests.length, 3);
  hook.dispose();
});

test("an older acknowledgement cannot clear a newer discovery returned by the server", async () => {
  const hook = harness(snapshot(), true);
  hook.start();
  await hook.respond(0, snapshot());
  const result = await hook.respond(1, snapshot("two", false));
  assert.equal(result.latestId, "two");
  assert.equal(result.unread, true);
  await hook.respond(2, snapshot("two"));
  assert.equal(JSON.parse(hook.requests[3].options.body as string).throughId, "two");
  assert.equal((await hook.respond(3, snapshot("two", false))).unread, false);
  hook.dispose();
});

test("server refreshes preserve the current discovery state until revalidated, while player changes reset it", async () => {
  const hook = harness(snapshot(), true);
  hook.start();
  await hook.respond(0, snapshot());
  assert.equal(hook.update(snapshot("two")).latestId, "one");
  assert.equal(hook.requests[1].options.signal?.aborted, true);
  assert.equal((await hook.respond(1, snapshot("one", false))).latestId, "one");
  hook.start();
  hook.update(snapshot("other"), false, "other-player");
  assert.equal((await hook.respond(2, snapshot("two", false))).latestId, "other");
  hook.dispose();
});

test("late server props cannot restore older discovery icons or undo an acknowledgement", async () => {
  const initial = snapshot("old");
  const hook = harness(initial);
  hook.start();
  await hook.respond(0, snapshot("new"));
  const stale = snapshot("old", false);
  assert.equal(hook.update(stale).latestId, "new");
  assert.equal(hook.render().unread, true);
  hook.start();
  await hook.respond(1, snapshot("new", false));
  assert.equal(hook.update(snapshot("older")).unread, false);
  assert.equal(hook.render().latestId, "new");
  hook.dispose();
});

test("returning to a player cannot reuse discovery state from before the player switch", async () => {
  const hook = harness(snapshot("first"));
  hook.start();
  await hook.respond(0, snapshot("first-polled"));
  hook.update(snapshot("other"), false, "other-player");
  hook.update(snapshot("returned"), true, "player");
  hook.start();
  await hook.reject(1);
  assert.equal(JSON.parse(hook.requests[2].options.body as string).throughId, "returned");
  hook.dispose();
});

test("action events queue a fresh request and stale acknowledgements cannot clear attention", async () => {
  const hook = harness(snapshot(), true);
  hook.start();
  await hook.respond(0, snapshot());
  hook.window.dispatchEvent(new Event("artfunkel:archive-discoveries-change"));
  assert.equal((await hook.respond(1, snapshot("one", false))).unread, true);
  assert.equal(hook.requests[2].options.method, undefined);
  await hook.respond(2, snapshot("two"));
  assert.equal(JSON.parse(hook.requests[3].options.body as string).throughId, "two");
  await hook.respond(3, snapshot("two", false));
  hook.window.dispatchEvent(new Event("focus"));
  assert.equal(hook.requests.length, 5);
  hook.dispose();
});
