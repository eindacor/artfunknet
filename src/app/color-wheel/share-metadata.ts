import type { Metadata } from "next";

import { getColorWheelHex } from "./color.ts";

export function getColorWheelMetadata(value: string | string[] | undefined): Metadata {
  const hex = getColorWheelHex(value);
  const title = `#${hex} | artfunkel color wheel`;
  const description = `#${hex} on the artfunkel color wheel.`;

  return {
    title,
    description,
    other: { "theme-color": `#${hex}` },
    openGraph: {
      type: "website",
      title,
      description,
      siteName: "artfunkel",
      url: `/color-wheel?color=${hex}`,
    },
    twitter: {
      card: "summary",
      title,
      description,
    },
  };
}
