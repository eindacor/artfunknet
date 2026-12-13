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
  let state: unknown = null;
  const modules = {
    react: {
      ...React,
      useState: () => [state, (next: unknown) => { state = next; }],
    },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/image": { default: () => null },
    "@/server/artwork-image-url": imageUrls,
    "./artwork-image-scope": { useArtworkImageScope: () => "public" },
    "./item-cards/artwork-image-adjustments": imageAdjustments,
  };
  const component = runInNewContext(`${source}\nexports.default`, {
    exports: {},
    require: (name: keyof typeof modules) => {
      assert.ok(name in modules, `Unexpected dependency: ${name}`);
      return modules[name];
    },
  }) as typeof ArtworkThumbnail;
  return (props: Parameters<typeof ArtworkThumbnail>[0]) => {
    const image = component(props);
    return (image.type as (props: unknown) => Thumbnail)(image.props);
  };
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
