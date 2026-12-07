export type Hsl = { h: number; s: number; l: number };
export type Rgb = { r: number; g: number; b: number };
export type Color = { hsl: Hsl; rgb: Rgb; hex: string };

export function normalizeHex(value: string | undefined): string | null {
  const hex = value?.trim().replace(/^#/, "");
  if (!hex || !/^(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(hex)) return null;
  return (hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex).toUpperCase();
}

export function getColorWheelHex(value: string | string[] | undefined): string {
  return normalizeHex(Array.isArray(value) ? value[0] : value) ?? "FF33CC";
}

function clamp(value: number, max: number): number {
  return Math.min(max, Math.max(0, value));
}

function rgbHex(rgb: Rgb): string {
  return [rgb.r, rgb.g, rgb.b].map((channel) => channel.toString(16).padStart(2, "0")).join("").toUpperCase();
}

export function colorFromHsl(value: Hsl): Color {
  const hsl = {
    h: ((value.h % 360) + 360) % 360,
    s: clamp(value.s, 100),
    l: clamp(value.l, 100),
  };
  const s = hsl.s / 100;
  const l = hsl.l / 100;
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const hue = hsl.h / 60;
  const x = chroma * (1 - Math.abs(hue % 2 - 1));
  const offset = l - chroma / 2;
  const channels = hue < 1 ? [chroma, x, 0]
    : hue < 2 ? [x, chroma, 0]
    : hue < 3 ? [0, chroma, x]
    : hue < 4 ? [0, x, chroma]
    : hue < 5 ? [x, 0, chroma]
    : [chroma, 0, x];
  const [r, g, b] = channels.map((channel) => Math.round((channel + offset) * 255));
  const rgb = { r, g, b };
  return { hsl, rgb, hex: rgbHex(rgb) };
}

export function colorFromRgb(value: Rgb, previousHue = 0): Color {
  const rgb = {
    r: Math.round(clamp(value.r, 255)),
    g: Math.round(clamp(value.g, 255)),
    b: Math.round(clamp(value.b, 255)),
  };
  const [r, g, b] = [rgb.r, rgb.g, rgb.b].map((channel) => channel / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const l = (max + min) / 2;
  let h = previousHue;
  if (delta !== 0) {
    h = max === r ? ((g - b) / delta) % 6
      : max === g ? (b - r) / delta + 2
      : (r - g) / delta + 4;
    h = ((h * 60) + 360) % 360;
  }
  const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));
  return { hsl: { h, s: clamp(s * 100, 100), l: clamp(l * 100, 100) }, rgb, hex: rgbHex(rgb) };
}

export function colorFromHex(value: string, previousHue = 0): Color | null {
  const hex = normalizeHex(value);
  if (!hex) return null;
  return colorFromRgb({
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  }, previousHue);
}

export function hueFromPoint(x: number, y: number): number | null {
  if (x === 0 && y === 0) return null;
  return (Math.atan2(x, -y) * 180 / Math.PI + 360) % 360;
}

export function colorTextColor(rgb: Rgb): string {
  const [r, g, b] = [rgb.r, rgb.g, rgb.b].map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "#17151b" : "#ffffff";
}
