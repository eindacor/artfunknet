import { NextResponse } from "next/server";

import { resetPlayerArchive } from "@/server/archive-reset";
import { getDatabase } from "@/server/mongodb";
import { requirePlayerApi } from "@/server/player-api";

export async function POST() {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;

  const result = await resetPlayerArchive(await getDatabase(), auth.session.playerId);
  return NextResponse.json({
    status: "ok",
    message: "Archive reset. Reload the page to discover visible items again.",
    ...result,
  });
}
