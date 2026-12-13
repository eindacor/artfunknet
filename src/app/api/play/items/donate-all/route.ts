import { disposeAllOffers } from "@/server/bulk-disposal";
import { removeExpiredTransientItems } from "@/server/item-expiration";
import { getDatabase } from "@/server/mongodb";
import { requirePlayerApi } from "@/server/player-api";

export async function POST(request: Request) {
  const auth = await requirePlayerApi();
  if (!auth.ok) return auth.response;
  const database = await getDatabase();
  await removeExpiredTransientItems(database);
  return disposeAllOffers(database, auth.session.playerId, request, "donate");
}
