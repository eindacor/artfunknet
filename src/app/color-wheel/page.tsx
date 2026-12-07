import type { Metadata } from "next";

import ColorWheel from "./color-wheel";
import { getColorWheelHex } from "./color";
import { getColorWheelMetadata } from "./share-metadata";

type ColorWheelPageProps = {
  searchParams: Promise<{ color?: string | string[] }>;
};

export async function generateMetadata({ searchParams }: ColorWheelPageProps): Promise<Metadata> {
  const params = await searchParams;
  return getColorWheelMetadata(params.color);
}

export default async function ColorWheelPage({ searchParams }: ColorWheelPageProps) {
  const params = await searchParams;
  const initialHex = getColorWheelHex(params.color);
  return <ColorWheel key={initialHex} initialHex={initialHex} />;
}
