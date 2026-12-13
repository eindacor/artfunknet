import { NextResponse } from "next/server";
import type { Db } from "mongodb";

import {
  getFilteredBulkLootCandidates,
  parseBulkSaleProtections,
  recoverPendingBulkOperations,
} from "./bulk-sale.ts";
import type { GameItem } from "./gameplay.ts";
import { getItemDisposalPermission } from "./item-permissions.ts";
import { sellItem } from "./item-sale.ts";
import { donateItem } from "./item-donation.ts";

export async function disposeAllOffers(database: Db, playerId: string, request: Request, kind: "sell" | "donate") {
  const rawBody = await request.text().catch(() => "");
  const parsed = parseBulkSaleProtections(rawBody);
  if (!parsed.ok) return NextResponse.json({ error: "The bulk offer request is invalid." }, { status: 400 });
  const body = rawBody ? JSON.parse(rawBody) as { status?: unknown } : {};
  if (body.status !== undefined && body.status !== "unclaimed" && body.status !== "for_sale") {
    return NextResponse.json({ error: "The offer status must be unclaimed or for_sale." }, { status: 400 });
  }
  const status: GameItem["status"] = body.status === "for_sale" ? "for_sale" : "unclaimed";
  await recoverPendingBulkOperations(database, playerId);
  const { items: candidates } = await getFilteredBulkLootCandidates(database, playerId, parsed.protections, [status]);
  const items = candidates.filter((item) => getItemDisposalPermission(item, kind).allowed);
  if (items.length === 0) return NextResponse.json({ error: "No offers match the selected bulk-action options." }, { status: 409 });

  let processed = 0;
  let disposed = 0;
  let amount = 0;
  let purchaseAmount = 0;
  let karma = 0;
  let stoppedReason: string | undefined;
  const outcomes: string[] = [];
  for (const item of items) {
    let response: Response;
    try {
      response = await (kind === "sell" ? sellItem : donateItem)(database, playerId, item);
    } catch {
      stoppedReason = "An offer could not be completed. Reload before retrying; any pending disposal will be recovered.";
      break;
    }
    const result = await response.json() as {
      error?: string; amount?: number; purchaseAmount?: number; karma?: number; donated?: boolean;
      actionDialog?: { message: string };
    };
    if (!response.ok) {
      stoppedReason = result.error ?? "An offer could not be processed.";
      break;
    }
    processed += 1;
    if (!result.actionDialog) disposed += 1;
    amount += result.amount ?? 0;
    purchaseAmount += result.purchaseAmount ?? 0;
    karma += result.karma ?? 0;
    if (result.actionDialog) outcomes.push(result.actionDialog.message);
  }
  if (processed === 0) return NextResponse.json({ error: stoppedReason }, { status: 409 });
  const message = `${kind === "sell" ? "Sold" : "Donated"} ${disposed} ${disposed === 1 ? "artwork" : "artworks"}${
    kind === "sell" ? ` for $${amount.toLocaleString()}${purchaseAmount > 0 ? ` after $${purchaseAmount.toLocaleString()} in purchases (net $${(amount - purchaseAmount).toLocaleString()})` : ""}`
      : ` for ${karma.toLocaleString()} Karma`
  }.${stoppedReason ? ` Stopped: ${stoppedReason}` : ""}`;
  return NextResponse.json({
    status: "ok", amount, purchaseAmount, netAmount: amount - purchaseAmount, karma,
    processed, skipped: items.length - processed, message,
    ...(stoppedReason || outcomes.length > 0 ? { notificationKind: "error" } : {}),
    ...(outcomes.length > 0 ? { actionDialog: { variant: "mixed", title: "Bulk action outcomes", message: outcomes.join(" ") } } : {}),
  });
}
