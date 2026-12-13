import { NextResponse } from "next/server";

import { getAdminSession } from "@/server/session";
import { isLocalDevelopment } from "./local-development.ts";

export async function requireAdminApi() {
  const session = await getAdminSession();

  if (!session) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { error: "Administrator authentication is required." },
        { status: 401 },
      ),
    };
  }

  return { ok: true as const, session };
}

export async function requireLocalTestAccountApi() {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth;
  if (!isLocalDevelopment()) {
    return {
      ok: false as const,
      response: NextResponse.json({ error: "Test accounts are only available in local development." }, { status: 403 }),
    };
  }
  return auth;
}
