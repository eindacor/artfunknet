import { NextResponse } from "next/server";

import { getBulkDisposalPermission } from "@/server/bulk-sale";
import { deleteCommunityReactions } from "@/server/community-reaction-cleanup";
import type { GameItem } from "@/server/gameplay";
import { transferIfHallOfFameItem } from "@/server/hall-of-fame";
import { getDatabase } from "@/server/mongodb";
import { requirePlayerApi } from "@/server/player-api";
import { acknowledgeItemDiscoveries } from "@/server/archive-discoveries";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const database = await getDatabase();
  const item = await database.collection<GameItem>("items").findOne({
    _id: id,
    owner: auth.session.playerId,
    status: "for_sale",
  });
  if (!item) {
    return NextResponse.json(
      { error: "This item can no longer be declined." },
      { status: 409 },
    );
  }
  const bulkPermission = await getBulkDisposalPermission(database, auth.session.playerId, item, request);
  if (!bulkPermission.allowed) {
    return NextResponse.json({ error: bulkPermission.reason }, { status: 409 });
  }
  const preserved = await transferIfHallOfFameItem(database, item);
  if (!preserved) {
    const result = await database.collection<GameItem>("items").deleteOne({
      _id: item._id,
      owner: item.owner,
      status: item.status,
    });
    if (result.deletedCount !== 1) {
      return NextResponse.json(
        { error: "This item can no longer be declined." },
        { status: 409 },
      );
    }
  }
  await acknowledgeItemDiscoveries(database, auth.session.playerId, [id]);
  if (!preserved) {
    await deleteCommunityReactions(database, "item", [id]);
  }

  return NextResponse.json({ status: "ok" });
}
