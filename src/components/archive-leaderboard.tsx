"use client";

import { useEffect, useState } from "react";

import type { ArchiveLeaderboardPage } from "../server/archive-leaderboard.ts";
import DashboardPagination from "./dashboard-pagination";

export async function fetchArchiveLeaderboardPage(page: number, signal?: AbortSignal): Promise<ArchiveLeaderboardPage> {
  const response = await fetch(`/api/play/archive-leaderboard?page=${page}`, { cache: "no-store", signal });
  const body = await response.json().catch(() => null) as (ArchiveLeaderboardPage & { error?: string }) | null;
  if (!response.ok || !body || !Array.isArray(body.records)) {
    throw new Error(body?.error ?? "Unable to load archive rankings.");
  }
  return body;
}

export function useArchiveLeaderboard(playerId: string, refreshKey: string | null) {
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([playerId, refreshKey, page, attempt]);
  const [state, setState] = useState<{ key: string; snapshot: ArchiveLeaderboardPage | null; error: string }>({
    key: "", snapshot: null, error: "",
  });
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const snapshot = await fetchArchiveLeaderboardPage(page, controller.signal);
        if (!controller.signal.aborted) setState({ key, snapshot, error: "" });
      } catch (error) {
        if (!controller.signal.aborted) setState(current => ({
          key, snapshot: current.snapshot,
          error: error instanceof Error ? error.message : "Unable to load archive rankings.",
        }));
      }
    })();
    return () => controller.abort();
  }, [key, page]);
  return {
    snapshot: state.snapshot, loading: state.key !== key,
    error: state.key === key ? state.error : "", setPage,
    retry() { setAttempt(current => current + 1); },
  };
}

export default function ArchiveLeaderboard({ playerId, refreshKey }: { playerId: string; refreshKey: string | null }) {
  const { snapshot, loading, error, setPage, retry } = useArchiveLeaderboard(playerId, refreshKey);
  return (
    <aside aria-label="Archive rankings" aria-busy={loading || undefined} className="archive-leaderboard">
      <header><h3>Archive rankings</h3></header>
      <div className="archive-leaderboard-content">
        {loading ? <p role="status">Loading rankings...</p> : null}
        {error ? <p role="alert">{error} <button type="button" onClick={retry}>Retry</button></p> : null}
        {snapshot ? (
          <>
            {snapshot.records.length ? (
              <table>
                <thead><tr><th scope="col">Rank</th><th scope="col">Player</th><th scope="col">Variants</th></tr></thead>
                <tbody>{snapshot.records.map(record => (
                  <tr key={record.playerId} className={record.playerId === playerId ? "archive-ranking-self" : undefined}>
                    <td>{record.rank.toLocaleString()}</td>
                    <td>{record.screenName}{record.playerId === playerId ? " (you)" : ""}</td>
                    <td>{record.variantCount.toLocaleString()}</td>
                  </tr>
                ))}</tbody>
              </table>
            ) : <p>No players ranked yet.</p>}
            <DashboardPagination resource="rankings" page={snapshot.page} pageSize={snapshot.pageSize}
              total={snapshot.total} loading={loading} onPageChange={setPage} />
          </>
        ) : null}
      </div>
    </aside>
  );
}
