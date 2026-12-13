import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as React from "react";
import ts from "typescript";

import * as imageUrls from "../server/artwork-image-url.ts";
import * as imageAdjustments from "./item-cards/artwork-image-adjustments.ts";
import type ArtworkThumbnail from "./artwork-thumbnail.tsx";

const require = createRequire(import.meta.url);
const source = ts.transpileModule(
  await readFile(new URL("./artwork-thumbnail.tsx", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
).outputText;

type ImageProps = {
  "aria-hidden"?: boolean;
  fill: boolean;
  onLoad: (event: { currentTarget: { naturalWidth: number; naturalHeight: number } }) => void;
  onError: () => void;
};
type Thumbnail = React.ReactElement<{
  "aria-busy"?: boolean;
  "data-artwork-image-state": string;
  children: [React.ReactElement<ImageProps>, React.ReactNode, React.ReactElement | null];
}>;

function harness() {
  const states: unknown[] = [];
  let index = 0;
  let key: string | null | undefined;
  let dependencies: unknown[] | undefined;
  let pendingEffect: (() => (() => void) | undefined) | undefined;
  let cleanup: (() => void) | undefined;
  const fontLoads: { resolve: () => void; reject: () => void }[] = [];
  const modules = {
    react: {
      ...React,
      useState(initial: unknown) {
        const position = index++;
        if (!(position in states)) states[position] = initial;
        return [states[position], (next: unknown) => { states[position] = next; }];
      },
      useEffect(effect: () => (() => void) | undefined, next: unknown[]) {
        if (!dependencies || next.some((value, i) => value !== dependencies![i])) {
          dependencies = next;
          pendingEffect = effect;
        }
      },
    },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/image": { default: () => null },
    "@/server/artwork-image-url": imageUrls,
    "./artwork-image-scope": { useArtworkImageScope: () => "public" },
    "./item-cards/artwork-image-adjustments": imageAdjustments,
  };
  const component = runInNewContext(`${source}\nexports.default`, {
    exports: {},
    document: { fonts: { load(font: string) {
      assert.equal(font, '900 12px "Font Awesome 7 Free"');
      return new Promise<void>((resolve, reject) => {
        fontLoads.push({ resolve, reject: () => reject(new Error("Font unavailable")) });
      });
    } } },
    require: (name: keyof typeof modules) => {
      assert.ok(name in modules, `Unexpected dependency: ${name}`);
      return modules[name];
    },
  }) as typeof ArtworkThumbnail;
  const render = (props: Parameters<typeof ArtworkThumbnail>[0]) => {
    const image = component(props);
    if (key !== image.key) {
      cleanup?.();
      cleanup = undefined;
      dependencies = undefined;
      states.length = 0;
      key = image.key;
    }
    index = 0;
    const tree = (image.type as (props: unknown) => Thumbnail)(image.props);
    if (pendingEffect) {
      cleanup?.();
      const effect = pendingEffect;
      pendingEffect = undefined;
      cleanup = effect();
    }
    return tree;
  };
  return Object.assign(render, { fontLoads, dispose: () => cleanup?.() });
}

test("thumbnail artwork and discovery overlays wait for the loaded image, including fixed focal-point crops", () => {
  for (const fixedFocalPoint of [false, true]) {
    const render = harness();
    const overlay = React.createElement("i", { className: "thumbnail-archive-discovery" });
    const props = { artworkId: "work", alt: "Work", children: overlay, fixedFocalPoint };
    let tree = render(props);
    assert.equal(tree.props["data-artwork-image-state"], "loading");
    assert.equal(tree.props["aria-busy"], true);
    assert.equal(tree.props.children[1], null, "overlays cannot animate over an unloaded image");
    tree.props.children[0].props.onLoad({ currentTarget: { naturalWidth: 100, naturalHeight: 200 } });
    tree = render(props);
    assert.equal(tree.props["data-artwork-image-state"], "ready");
    assert.equal(tree.props["aria-busy"], undefined);
    assert.equal(tree.props.children[1], overlay);
    assert.equal(tree.props.children[0].props.fill, !fixedFocalPoint);
  }
});

test("failed thumbnail images show an accessible fallback without discovery overlays or an indefinite loading state", () => {
  const render = harness();
  const props = { artworkId: "missing", alt: "", children: React.createElement("i") };
  let tree = render(props);
  tree.props.children[0].props.onError();
  tree = render(props);
  assert.equal(tree.props["data-artwork-image-state"], "error");
  assert.equal(tree.props["aria-busy"], undefined);
  assert.equal(tree.props.children[0].props["aria-hidden"], true);
  assert.equal(tree.props.children[1], null);
  const fallback = tree.props.children[2] as React.ReactElement<{ role: string; "aria-label": string }>;
  assert.equal(fallback.props.role, "img");
  assert.equal(fallback.props["aria-label"], "Artwork image unavailable");
});

test("item thumbnails wait for both the decoded artwork and icon font, regardless of load order", async () => {
  for (const fontFirst of [false, true]) {
    const render = harness();
    const overlay = React.createElement("i", { className: "thumbnail-archive-discovery" });
    const props = { artworkId: "work", alt: "", children: overlay, waitForIcons: true };
    let tree = render(props);
    assert.equal(render.fontLoads.length, 1, "font loading starts before the artwork completes");
    if (fontFirst) render.fontLoads[0].resolve();
    else tree.props.children[0].props.onLoad({ currentTarget: { naturalWidth: 100, naturalHeight: 200 } });
    await new Promise<void>(resolve => setImmediate(resolve));
    tree = render(props);
    assert.equal(tree.props["data-artwork-image-state"], "loading");
    assert.equal(tree.props.children[1], null);
    if (fontFirst) tree.props.children[0].props.onLoad({ currentTarget: { naturalWidth: 100, naturalHeight: 200 } });
    else render.fontLoads[0].resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    tree = render(props);
    assert.equal(tree.props["data-artwork-image-state"], "ready");
    assert.equal(tree.props.children[1], overlay);
    render.dispose();
  }
});

test("font failures show a font-independent fallback and source changes cannot reuse old readiness", async () => {
  const render = harness();
  const props = { artworkId: "first", alt: "", waitForIcons: true };
  let tree = render(props);
  tree.props.children[0].props.onLoad({ currentTarget: { naturalWidth: 100, naturalHeight: 200 } });
  render.fontLoads[0].reject();
  await new Promise<void>(resolve => setImmediate(resolve));
  tree = render(props);
  assert.equal(tree.props["data-artwork-image-state"], "error");
  assert.equal(tree.props["aria-busy"], undefined);
  const fallback = tree.props.children[2] as React.ReactElement<{ "aria-label": string; children: React.ReactElement }>;
  assert.equal(fallback.props["aria-label"], "Artwork preview unavailable");
  assert.equal(fallback.props.children.type, "span", "fallback never depends on the failed font");
  tree = render({ ...props, artworkId: "second" });
  assert.equal(tree.props["data-artwork-image-state"], "loading");
  render.fontLoads[1].resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(render({ ...props, artworkId: "second" }).props["data-artwork-image-state"], "loading");
  render.dispose();
});
