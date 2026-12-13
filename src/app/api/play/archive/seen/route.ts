import { NextResponse } from "next/server";

import { parseSeenArchiveItems, registerSeenArchiveItems } from "@/server/archive-seen";
import { getDatabase } from "@/server/mongodb";
import { requirePlayerApi } from "@/server/player-api";

export async function POST(request: Request) {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;
  const ids = parseSeenArchiveItems(await request.json().catch(() => null));
  if (!ids) {
    return NextResponse.json({ error: "Provide between 1 and 100 valid item IDs." }, { status: 400 });
  }
  const seenItemIds = await registerSeenArchiveItems(await getDatabase(), auth.session.playerId, ids);
  return NextResponse.json({ seenItemIds });
}
