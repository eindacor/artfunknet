import { NextResponse } from "next/server";

import { getArchivePage } from "@/server/archive-browse";
import { ensureArchiveStorage } from "@/server/archive-storage";
import { getCardRendererSettings } from "@/server/card-renderer-settings";
import type { LootData } from "@/server/gameplay";
import { getDatabase } from "@/server/mongodb";
import { requirePlayerApi } from "@/server/player-api";
import { getSeasonalArtworkSelections } from "@/server/seasonal-artwork";

export async function GET(request: Request) {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;
  let query: Record<string, unknown>;
  try {
    const raw = new URL(request.url).searchParams.get("query") ?? "{}";
    if (raw.length > 5000) throw new Error("Query too long");
    query = JSON.parse(raw);
    if (!query || typeof query !== "object" || Array.isArray(query)) throw new Error("Invalid query");
  } catch {
    return NextResponse.json({ error: "Invalid archive query." }, { status: 400 });
  }
  const database = await getDatabase();
  await ensureArchiveStorage(database);
  const [renderers, metadata] = await Promise.all([
    getCardRendererSettings(database),
    database.collection<{ _id: string; loot_data: LootData }>("metadata").findOne({ _id: "loot-data" }),
  ]);
  if (!metadata) {
    return NextResponse.json({ error: "Loot metadata is unavailable." }, { status: 503 });
  }
  return NextResponse.json(await getArchivePage(database, auth.session.playerId, {
    page: typeof query.archivePage === "number" ? query.archivePage : 1,
    filters: query.archiveFilters,
    archiveId: typeof query.archiveId === "string" ? query.archiveId : undefined,
    artworkId: typeof query.artworkId === "string" ? query.artworkId : undefined,
    activeArtStyles: renderers.activeRendererIds,
    seasonalArtworkIds: Object.values(getSeasonalArtworkSelections(metadata.loot_data))
      .filter((id): id is string => Boolean(id)),
  }));
}
