"use client";

import { useEffect, useState } from "react";

import type { ArchivePage } from "../server/archive-browse.ts";
import { getDefaultArchiveBrowseFilters, type ArchiveBrowseFilters } from "../server/archive-gameplay.ts";

export async function fetchArchivePage(
  query: { archivePage?: number; archiveFilters?: Partial<ArchiveBrowseFilters>; archiveId?: string; artworkId?: string },
  signal?: AbortSignal,
): Promise<ArchivePage> {
  const response = await fetch(`/api/play/archives?query=${encodeURIComponent(JSON.stringify(query))}`, {
    cache: "no-store", signal,
  });
  const body = await response.json().catch(() => null) as (ArchivePage & { error?: string }) | null;
  if (!response.ok || !body || !Array.isArray(body.records)) {
    throw new Error(body?.error ?? "Unable to load your archive.");
  }
  return body;
}

export function useArchiveBrowse(
  playerId: string, initial: ArchivePage, filters: ArchiveBrowseFilters, active: boolean,
) {
  const filtersKey = JSON.stringify(filters);
  const initialKey = JSON.stringify(initial);
  const [selection, setSelection] = useState({ playerId, filtersKey, page: initial.page });
  const [attempt, setAttempt] = useState(0);
  const page = selection.playerId === playerId && selection.filtersKey === filtersKey ? selection.page : 1;
  const key = JSON.stringify([playerId, initialKey, filtersKey, page, attempt]);
  const fromInitial = page === initial.page && filtersKey === JSON.stringify(getDefaultArchiveBrowseFilters());
  const [state, setState] = useState({ playerId, key, snapshot: initial, loading: false, error: "" });
  const delay = selection.filtersKey === filtersKey ? 0 : 250;

  useEffect(() => {
    if (!active || fromInitial) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setState(current => ({ ...current, loading: true, error: "" }));
      void (async () => {
        try {
          const snapshot = await fetchArchivePage({
            archivePage: page, archiveFilters: JSON.parse(filtersKey),
          }, controller.signal);
          if (!controller.signal.aborted) setState({ playerId, key, snapshot, loading: false, error: "" });
        } catch (error) {
          if (!controller.signal.aborted) setState(current => ({
            playerId, key, snapshot: current.playerId === playerId ? current.snapshot : JSON.parse(initialKey),
            loading: false, error: error instanceof Error ? error.message : "Unable to load your archive.",
          }));
        }
      })();
    }, delay);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [active, delay, filtersKey, fromInitial, initialKey, key, page, playerId]);

  return {
    snapshot: fromInitial || state.playerId !== playerId ? initial : state.snapshot,
    loading: active && !fromInitial && (state.key !== key || state.loading),
    error: !fromInitial && state.playerId === playerId && state.key === key ? state.error : "",
    setPage(next: number) { setSelection({ playerId, filtersKey, page: next }); },
    retry() { setAttempt(current => current + 1); },
  };
}
