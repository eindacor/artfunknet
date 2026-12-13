"use client";

import { type MouseEvent, useEffect, useRef, useState } from "react";

import ArtworkThumbnail from "./artwork-thumbnail";
import { ArchivedArtStyleBadges, ArchivedCategoryBadges } from "./item-cards/shared";
import type {
  ArchiveDiscoverySnapshot,
  ArchiveDiscoveryView,
} from "@/server/archive-discoveries";

type DiscoveryState = {
  playerId: string;
  snapshot: ArchiveDiscoverySnapshot;
};

const discoveryTimeFormatter = new Intl.DateTimeFormat("en-US", {
  year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
});

export function useArchiveDiscoveries(
  playerId: string,
  initial: ArchiveDiscoverySnapshot,
  active: boolean,
) {
  const initialKey = JSON.stringify(initial);
  const [state, setState] = useState<DiscoveryState>({
    playerId, snapshot: initial,
  });
  const latest = useRef(state);
  // Same-player server props may predate a discovery poll; revalidate without restoring them.
  if (state.playerId !== playerId) {
    setState({ playerId, snapshot: initial });
  }

  useEffect(() => {
    let disposed = false;
    let running = false;
    let queued = false;
    let current = latest.current.playerId === playerId
      ? latest.current.snapshot
      : JSON.parse(initialKey) as ArchiveDiscoverySnapshot;
    latest.current = { playerId, snapshot: current };
    const controller = new AbortController();

    function publish(snapshot: ArchiveDiscoverySnapshot) {
      if (disposed) return;
      current = snapshot;
      const next = { playerId, snapshot };
      latest.current = next;
      setState(next);
    }

    async function refresh() {
      if (disposed) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      try {
        try {
          const response = await fetch("/api/play/archive/discoveries", {
            cache: "no-store",
            signal: controller.signal,
          });
          if (response.ok) {
            const snapshot = await response.json() as ArchiveDiscoverySnapshot;
            if (!disposed && !queued) publish(snapshot);
          }
        } catch {
          // Keep the last snapshot and retry on the next refresh.
        }
        if (disposed || queued || !active || !current.unread ||
            !current.latestId || document.visibilityState !== "visible") return;
        const throughId = current.latestId;
        const response = await fetch("/api/play/archive/discoveries", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ throughId }),
          signal: controller.signal,
        });
        if (!response.ok) return;
        const snapshot = await response.json() as ArchiveDiscoverySnapshot;
        if (disposed || queued) return;
        // An acknowledgement of one discovery cannot clear a newer one.
        if (snapshot.latestId && snapshot.latestId !== throughId) {
          publish({ ...snapshot, unread: true });
          queued = true;
        } else {
          publish(snapshot);
        }
      } catch {
        // Failed acknowledgements leave the reminder intact for a later retry.
      } finally {
        running = false;
        if (queued && !disposed) {
          queued = false;
          void refresh();
        }
      }
    }

    function refreshWhenVisible() {
      if (document.visibilityState === "visible") void refresh();
    }
    const start = window.setTimeout(() => void refresh(), 0);
    const interval = window.setInterval(() => {
      if (!running) refreshWhenVisible();
    }, 15_000);
    window.addEventListener("focus", refreshWhenVisible);
    window.addEventListener("pageshow", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("artfunkel:archive-discoveries-change", refreshWhenVisible);
    return () => {
      disposed = true;
      controller.abort();
      window.clearTimeout(start);
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshWhenVisible);
      window.removeEventListener("pageshow", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("artfunkel:archive-discoveries-change", refreshWhenVisible);
    };
  }, [playerId, initialKey, active]);

  return {
    snapshot: state.playerId === playerId
      ? state.snapshot : initial,
  };
}

export default function ArchiveDiscoveries({
  discoveries,
  onOpenEntry,
}: {
  discoveries: ArchiveDiscoveryView[];
  onOpenEntry: (artworkId: string) => boolean;
}) {
  return (
    <aside className="archive-discoveries" aria-label="Recent archive discoveries">
      <header><h3>Recent discoveries</h3></header>
      {discoveries.length === 0 ? (
        <p>No variants discovered yet.</p>
      ) : (
        <ul aria-label="Recent discoveries" tabIndex={0}>
          {discoveries.map((discovery) => {
            const modifiers = discovery.modifiers.filter((modifier) =>
              modifier !== "standard" || discovery.modifiers.length === 1);
            const styles = discovery.artStyle && discovery.artStyle !== "museum"
              ? [discovery.artStyle] : [];
            const entryLink = {
              href: `/play?section=archive&archiveArtwork=${encodeURIComponent(discovery.artworkId)}`,
              onClick(event: MouseEvent<HTMLAnchorElement>) {
                if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                if (onOpenEntry(discovery.artworkId)) event.preventDefault();
              },
            };
            return (
              <li key={discovery.id}>
                <a {...entryLink} aria-label={`Open archive entry for ${discovery.title}`}>
                  <ArtworkThumbnail alt="" artworkId={discovery.artworkId} size={64} />
                </a>
                <div className="archive-discovery-details">
                  <a {...entryLink}>
                    <span className={`rarity-text ${discovery.rarity}`}>{discovery.title}</span>
                  </a>
                  <div className="archive-discovery-variants">
                    {modifiers.length > 0 ? <ArchivedCategoryBadges categories={modifiers} /> : null}
                    {styles.length > 0 ? <ArchivedArtStyleBadges styles={styles} /> : null}
                  </div>
                  <time dateTime={discovery.discoveredAt}>
                    {discoveryTimeFormatter.format(new Date(discovery.discoveredAt))}
                  </time>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
