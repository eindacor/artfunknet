import assert from "node:assert/strict";
import test from "node:test";

import { colorFromHex, colorFromHsl, colorFromRgb, colorTextColor, hueFromPoint, normalizeHex } from "./color.ts";

test("shared and pasted hex colors accept case, shorthand, and an optional hash without accepting malformed colors", () => {
  assert.equal(normalizeHex(" FFcc33 "), "FFCC33");
  assert.equal(normalizeHex("#fc3"), "FFCC33");
  assert.equal(normalizeHex("000000"), "000000");
  for (const value of [undefined, "", "#", "FFCC", "FFCC33AA", "GGCC33", "red", "FF CC33"]) {
    assert.equal(normalizeHex(value), null);
  }
  const color = colorFromHex("#fc3")!;
  assert.equal(color.hex, "FFCC33");
  assert.deepEqual(color.rgb, { r: 255, g: 204, b: 51 });
  assert.ok(Math.abs(color.hsl.h - 45) < 1e-10);
  assert.ok(Math.abs(color.hsl.s - 100) < 1e-10);
  assert.ok(Math.abs(color.hsl.l - 60) < 1e-10);
});

test("hue selections and independent saturation/lightness adjustments produce the expected RGB and hex values", () => {
  for (const [h, hex] of [[0, "FF0000"], [60, "FFFF00"], [120, "00FF00"], [180, "00FFFF"], [240, "0000FF"], [300, "FF00FF"], [360, "FF0000"], [-60, "FF00FF"]] as const) {
    assert.equal(colorFromHsl({ h, s: 100, l: 50 }).hex, hex);
  }
  assert.equal(colorFromHsl({ h: 0, s: 50, l: 50 }).hex, "BF4040");
  assert.equal(colorFromHsl({ h: 0, s: 100, l: 25 }).hex, "800000");
  assert.equal(colorFromHsl({ h: 0, s: 100, l: 75 }).hex, "FF8080");
  const black = colorFromHsl({ h: 215.5, s: 76.3, l: 0 });
  assert.equal(black.hex, "000000");
  assert.deepEqual(black.hsl, { h: 215.5, s: 76.3, l: 0 });
  assert.equal(colorFromHsl({ ...black.hsl, l: 50 }).hex, "1E6EE1");
});

test("RGB/hex edits round-trip exactly without losing precision in HSL conversions", () => {
  for (const r of [0, 1, 51, 127, 204, 254, 255]) {
    for (const g of [0, 1, 51, 127, 204, 254, 255]) {
      for (const b of [0, 1, 51, 127, 204, 254, 255]) {
        const rgb = { r, g, b };
        const color = colorFromRgb(rgb);
        assert.ok(color.hsl.s >= 0 && color.hsl.s <= 100);
        assert.ok(color.hsl.l >= 0 && color.hsl.l <= 100);
        assert.deepEqual(colorFromHsl(color.hsl).rgb, rgb);
        assert.deepEqual(colorFromHex(color.hex)!.rgb, rgb);
      }
    }
  }
});

test("achromatic RGB edits preserve the selected hue and never create invalid saturation values", () => {
  for (const channel of [0, 128, 255]) {
    const color = colorFromRgb({ r: channel, g: channel, b: channel }, 210);
    assert.equal(color.hsl.h, 210);
    assert.equal(color.hsl.s, 0);
    assert.ok(Number.isFinite(color.hsl.l));
  }
});

test("wheel coordinates match the gradient orientation, including the wraparound seam", () => {
  assert.equal(hueFromPoint(0, -100), 0);
  assert.equal(hueFromPoint(100, 0), 90);
  assert.equal(hueFromPoint(0, 100), 180);
  assert.equal(hueFromPoint(-100, 0), 270);
  assert.equal(hueFromPoint(0, 0), null);
  assert.ok(hueFromPoint(-1, -100)! > 359);
  assert.ok(hueFromPoint(1, -100)! < 1);
});

test("preview text stays readable for light and dark selected colors", () => {
  assert.equal(colorTextColor(colorFromHex("FFCC33")!.rgb), "#17151b");
  assert.equal(colorTextColor(colorFromHex("FFFFFF")!.rgb), "#17151b");
  assert.equal(colorTextColor(colorFromHex("000000")!.rgb), "#ffffff");
  assert.equal(colorTextColor(colorFromHex("0000FF")!.rgb), "#ffffff");
});
