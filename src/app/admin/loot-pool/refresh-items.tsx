"use client";

import { useRef, useState } from "react";

export default function RefreshItems() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function refresh() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const response = await fetch("/api/admin/loot-pool/refresh-items", { method: "POST" });
      const body = await response.json() as {
        error?: string;
        scanned: number;
        updated: number;
        skipped: number;
      };
      if (!response.ok) throw new Error(body.error ?? "The item refresh could not finish.");
      setMessage(
        `Checked ${body.scanned.toLocaleString()} items; updated ${body.updated.toLocaleString()}.` +
        (body.skipped > 0
          ? ` Skipped ${body.skipped.toLocaleString()} concurrently changed ${body.skipped === 1 ? "item" : "items"}. Run again to recheck them.`
          : ""),
      );
    } catch (error) {
      setError(error instanceof Error ? error.message : "The item refresh could not finish.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="admin-raffle-generation">
      <div>
        <h2>Refresh existing items</h2>
        <p>
          Recalculate every item&apos;s current values, reroll cost, and drop chance
          using the saved loot pool. Relevant catalog and configuration changes
          run this automatically. Original drop chances and item properties are never changed.
        </p>
      </div>
      <button disabled={busy} onClick={refresh} type="button">
        {busy ? "Refreshing items..." : "Refresh all items"}
      </button>
      {message ? <p role="status">{message}</p> : null}
      {error ? <p className="admin-error" role="alert">{error}</p> : null}
    </section>
  );
}
