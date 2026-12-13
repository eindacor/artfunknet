import { NextResponse } from "next/server";

import { acknowledgeArchiveDiscoveries, getArchiveDiscoveries } from "@/server/archive-discoveries";
import { getDatabase } from "@/server/mongodb";
import { requirePlayerApi } from "@/server/player-api";

export async function GET() {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;
  return NextResponse.json(await getArchiveDiscoveries(await getDatabase(), auth.session.playerId));
}

export async function POST(request: Request) {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;
  const body = await request.json().catch(() => null);
  if (typeof body?.throughId !== "string" || body.throughId.length > 128) {
    return NextResponse.json({ error: "A discovery receipt is required." }, { status: 400 });
  }
  return NextResponse.json(await acknowledgeArchiveDiscoveries(
    await getDatabase(), auth.session.playerId, body.throughId,
  ));
}
