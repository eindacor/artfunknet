import assert from "node:assert/strict";
import test from "node:test";

import { getColorWheelHex } from "./color.ts";
import { getColorWheelMetadata } from "./share-metadata.ts";

test("shared-color text and theme-color resolve to the same normalized color as the page without images", () => {
  const cases: [string | string[] | undefined, string][] = [
    ["336699", "336699"],
    ["#fc3", "FFCC33"],
    [["000000", "FFFFFF"], "000000"],
    ["FFFFFF", "FFFFFF"],
    ["invalid", "FF33CC"],
    ["<script>", "FF33CC"],
    [undefined, "FF33CC"],
  ];
  for (const [colorParam, expected] of cases) {
    const metadata = getColorWheelMetadata(colorParam);
    assert.equal(getColorWheelHex(colorParam), expected);
    assert.equal(metadata.title, `#${expected} | artfunkel color wheel`);
    assert.equal(metadata.other?.["theme-color"], `#${expected}`);
    assert.equal(metadata.openGraph?.url, `/color-wheel?color=${expected}`);
    assert.equal(metadata.openGraph?.title, metadata.title);
    assert.equal(metadata.twitter?.title, metadata.title);
    assert.equal(metadata.openGraph?.images, undefined);
    assert.equal(metadata.twitter?.images, undefined);
  }
});
