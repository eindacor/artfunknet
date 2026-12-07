import type { Metadata } from "next";

import ColorWheel from "./color-wheel";
import { normalizeHex } from "./color";

export const metadata: Metadata = {
  title: "Color wheel | artfunkel",
  description: "Find your next favorite color. Explore hue, saturation, and lightness, edit HSL, RGB, or hex values, and share a color with anyone.",
};

export default async function ColorWheelPage({ searchParams }: {
  searchParams: Promise<{ color?: string | string[] }>;
}) {
  const params = await searchParams;
  const initialHex = normalizeHex(Array.isArray(params.color) ? params.color[0] : params.color) ?? "FF33CC";
  return <ColorWheel key={initialHex} initialHex={initialHex} />;
}
