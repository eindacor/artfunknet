import { NextResponse } from "next/server";

import { requireAdminApi } from "@/server/admin-api";
import { refreshItemValuesAndDropChances } from "@/server/item-drop-chance";
import { getDatabase } from "@/server/mongodb";

export async function POST() {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  try {
    const result = await refreshItemValuesAndDropChances(await getDatabase());
    return NextResponse.json({ status: "ok", ...result });
  } catch (error) {
    console.error("Unable to refresh item values and drop chances", error);
    return NextResponse.json({
      error: "The item refresh did not finish. It is safe to run it again; original drop chances are unchanged.",
    }, { status: 500 });
  }
}
