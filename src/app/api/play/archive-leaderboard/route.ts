import { NextResponse } from "next/server";

import { getArchiveLeaderboardPage } from "@/server/archive-leaderboard";
import { ensureArchiveStorage } from "@/server/archive-storage";
import { getDatabase } from "@/server/mongodb";
import { requirePlayerApi } from "@/server/player-api";

export async function GET(request: Request) {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;
  const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) {
    return NextResponse.json({ error: "Invalid ranking page." }, { status: 400 });
  }
  const database = await getDatabase();
  await ensureArchiveStorage(database);
  return NextResponse.json(await getArchiveLeaderboardPage(database, page), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
