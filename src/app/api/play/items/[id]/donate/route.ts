import { NextResponse } from "next/server";

import { getBulkDisposalPermission } from "@/server/bulk-sale";
import type { GameItem } from "@/server/gameplay";
import { donateItem } from "@/server/item-donation";
import { removeExpiredTransientItems } from "@/server/item-expiration";
import { getDatabase } from "@/server/mongodb";
import { requirePlayerApi } from "@/server/player-api";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;
  const database = await getDatabase();
  await removeExpiredTransientItems(database);
  const { id } = await params;
  const item = await database.collection<GameItem>("items").findOne({ _id: id, owner: auth.session.playerId });
  if (!item) return NextResponse.json({ error: "This item cannot currently be donated." }, { status: 409 });
  const permission = await getBulkDisposalPermission(database, auth.session.playerId, item, request);
  if (!permission.allowed) return NextResponse.json({ error: permission.reason }, { status: 409 });
  return donateItem(database, auth.session.playerId, item);
}
