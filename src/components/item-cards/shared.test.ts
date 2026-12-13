import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import {
  getArchiveArtStyle,
  getArchiveCategories,
} from "../../server/archive-gameplay.ts";
import type { ItemCardRendererProps } from "./types.ts";

const source = ts.createSourceFile(
  "shared.tsx",
  await readFile(new URL("./shared.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const component = source.statements.find(
  (statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "ItemVariantBadges",
)!;
const compiled = ts.transpileModule(component.getText(source), {
  compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX,
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const ItemVariantBadges = runInNewContext(`${compiled}\nexports.ItemVariantBadges`, {
  exports: {},
  require: createRequire(import.meta.url),
  getArchiveArtStyle,
  getArchiveCategories,
  useCardCosmetics: () => [],
  getCardCosmeticFrom: () => undefined,
}) as (props: Pick<ItemCardRendererProps, "item">) => ReactElement;

const item = {
  original: true,
  mint: false,
  foil: true,
  unlocked: false,
  seasonal: false,
  vintage: false,
  lottery: 0,
  card_renderer: "museum",
  archivedCategories: ["standard", "foil"],
  archivedArtStyles: [],
} as ItemCardRendererProps["item"];

test("item details show Original independently of archived variant badges", () => {
  const html = renderToStaticMarkup(createElement(ItemVariantBadges, { item }));
  assert.match(html, /aria-label="original" class="item-property-badge property-original">original<\/span>/);
  assert.match(html, /aria-label="foil, discovered" class="item-property-badge property-foil variant-archived"/);
  assert.deepEqual(getArchiveCategories(item), ["standard", "foil"]);
});

test("item details omit Original for ordinary works", () => {
  const html = renderToStaticMarkup(createElement(ItemVariantBadges, {
    item: { ...item, original: false },
  }));
  assert.doesNotMatch(html, /property-original|aria-label="original"/);
  assert.match(html, /property-foil variant-archived/);
});

test("changed or unverified premium styles do not appear as archive variants", () => {
  for (const original_style of [false, undefined, true]) {
    const html = renderToStaticMarkup(createElement(ItemVariantBadges, {
      item: { ...item, original: false, card_renderer: "zine", original_style },
    }));
    assert.equal(html.includes("property-art-style"), original_style === true);
  }
});

const recordFunction = source.statements.find(
  (statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "CompleteItemRecord",
)!;
const recordCompiled = ts.transpileModule(recordFunction.getText(source), {
  compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX,
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const CompleteItemRecord = runInNewContext(`${recordCompiled}\nexports.CompleteItemRecord`, {
  exports: {},
  require: createRequire(import.meta.url),
  getActiveLegendaryAttribute: () => undefined,
  formatItemDropChance: () => "",
  formatItemSerialNumber: () => "",
  Fact: ({ label, value }: { label: string; value: React.ReactNode }) =>
    createElement("div", null, createElement("dt", null, label), createElement("dd", null, value)),
}) as (props: Pick<ItemCardRendererProps, "item" | "legendaryAttributes"> & {
  showAttributeDetails: boolean;
}) => ReactElement;

test("complete records show original style provenance without mechanic explanations and retain rarity color", () => {
  for (const [original_style, mint, originalStyle] of [
    [true, false, "Yes"], [false, true, "No (changed or unverified)"],
    [undefined, true, "Yes"], [undefined, false, "No (changed or unverified)"],
  ] as const) {
    const html = renderToStaticMarkup(createElement(CompleteItemRecord, {
      item: {
        ...item, original_style, mint, artwork: { rarity: "legendary" },
        condition: 1, values: { actual: 100, auction_min: 80 }, reroll_spent: 0,
        status: "claimed", authenticity: { identified: false }, tags: [],
      } as ItemCardRendererProps["item"],
      legendaryAttributes: [],
      showAttributeDetails: false,
    }));
    assert.match(html, /<dt>Original style<\/dt>/);
    assert.ok(html.includes(`>${originalStyle}</span>`));
    assert.doesNotMatch(html, /Only a verified original style|No means the style was changed/);
    assert.match(html, /class="card-rarity-label" data-rarity="legendary">legendary/);
    assert.doesNotMatch(html, /<dt>[^<]*<i/);
  }
});
