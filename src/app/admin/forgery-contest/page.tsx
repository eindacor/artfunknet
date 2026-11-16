import ForgeryContestAdmin from "./forgery-contest-admin";

import { getArtworkEffects } from "@/server/artwork-effects";
import { getForgeryContestAdminView } from "@/server/forgery-contest";
import type { Artwork } from "@/server/gameplay";
import { getDatabase } from "@/server/mongodb";
import { requireAdmin } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function ForgeryContestAdminPage() {
  await requireAdmin();
  const database = await getDatabase();
  const [contest, artworks, effects] = await Promise.all([
    getForgeryContestAdminView(database),
    database.collection<Artwork>("artworks").find({ active: true })
      .project<Artwork>({ market_data: 0 }).sort({ rarity: 1, artist: 1, title: 1 }).toArray(),
    getArtworkEffects(database),
  ]);

  return (
    <main className="admin-tools">
      <h1>Duper Tuesday</h1>
      <ForgeryContestAdmin
        artworks={JSON.parse(JSON.stringify(artworks))}
        bufferPrizes={JSON.parse(JSON.stringify(contest.bufferPrizes))}
        legendaryAttributes={effects.map((effect) => ({
          id: effect._id,
          title: effect.title,
          description: effect.description,
          flavorText: effect.flavor_text,
          code: effect.code,
          active: effect.active,
        }))}
        minimumBufferCount={contest.minimumBufferCount}
        nextSettlementAt={contest.nextSettlementAt}
        prizes={JSON.parse(JSON.stringify(contest.prizes))}
      />
    </main>
  );
}
