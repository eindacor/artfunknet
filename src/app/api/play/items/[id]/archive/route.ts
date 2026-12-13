import { NextResponse } from "next/server";

export async function POST() {
  return NextResponse.json(
    { error: "Identified, genuine artwork is discovered in your archive when you view its revealed thumbnail. Items are no longer consumed." },
    { status: 410 },
  );
}
