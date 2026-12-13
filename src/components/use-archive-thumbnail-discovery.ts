"use client";

import { useEffect, type RefObject } from "react";

import type { GameItem } from "@/server/gameplay";
import { getArchiveDiscoveryOwner } from "../server/archive-gameplay.ts";

export function getArchiveThumbnailDiscoveryId(
  item: Pick<GameItem, "_id" | "owner" | "transaction_history" | "archive_discovery_owner" | "archive_seen_at">,
  playerId: string,
  unrevealed: boolean,
  transitioning = false,
): string | undefined {
  const discoveryOwner = getArchiveDiscoveryOwner(item);
  const seen = item.archive_discovery_owner === discoveryOwner && item.archive_seen_at;
  return !unrevealed && !transitioning && !seen && discoveryOwner === playerId ? item._id : undefined;
}

export function observeArchiveThumbnails(root: HTMLElement): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  const completed = new Set<string>();
  const targets = new Map<Element, { id: string; visible: boolean }>();
  const discoveries = new Map<Element, boolean>();
  const controller = new AbortController();
  let disposed = false;
  let running = false;
  let timer: number | undefined;

  function updateDiscoveryAnimations() {
    const visible = [...discoveries.values()].filter(Boolean).length;
    root.toggleAttribute("data-archive-discovery-animate", visible > 0 && visible < 10);
  }

  function visibleIds() {
    return [...new Set([...targets.values()]
      .filter((target) => target.visible && !completed.has(target.id))
      .map((target) => target.id))];
  }

  function schedule(delay = 100) {
    if (!disposed && timer === undefined && !running && document.visibilityState === "visible") {
      timer = window.setTimeout(() => { timer = undefined; void flush(); }, delay);
    }
  }

  async function flush() {
    if (disposed || running || document.visibilityState !== "visible") return;
    const itemIds = visibleIds().slice(0, 100);
    if (!itemIds.length) return;
    running = true;
    let retryDelay = 5_000;
    try {
      const response = await fetch("/api/play/archive/seen", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemIds }),
        signal: controller.signal,
      });
      if (response.ok) {
        const body = await response.json() as { seenItemIds?: unknown };
        if (disposed) return;
        const accepted = Array.isArray(body.seenItemIds)
          ? body.seenItemIds.filter((id): id is string => typeof id === "string" && itemIds.includes(id))
          : [];
        for (const id of accepted) completed.add(id);
        if (accepted.length) {
          window.dispatchEvent(new Event("artfunkel:archive-discoveries-change"));
          syncTargets();
        }
        if (accepted.length === itemIds.length) retryDelay = 100;
      }
    } catch {
      // Only acknowledge successful writes; visible thumbnails retry after transient failures.
    } finally {
      running = false;
      if (visibleIds().length) schedule(retryDelay);
    }
  }

  const observer = new IntersectionObserver((entries) => {
    if (disposed) return;
    for (const entry of entries) {
      const visible = entry.isIntersecting && entry.intersectionRatio >= 0.5;
      const target = targets.get(entry.target);
      if (target) target.visible = visible;
      if (discoveries.has(entry.target)) {
        discoveries.set(entry.target, visible);
        entry.target.toggleAttribute("data-archive-discovery-visible", visible);
      }
    }
    updateDiscoveryAnimations();
    if (visibleIds().length) schedule();
  }, { threshold: 0.5 });

  function syncTargets() {
    if (disposed) return;
    const current = new Map([...root.querySelectorAll("[data-archive-discovery-item]")]
      .filter((element) => element.querySelector('.artwork-thumbnail[data-artwork-image-state="ready"]'))
      .map((element) => [element, element.getAttribute("data-archive-discovery-item")!] as const)
      .filter(([, id]) => id && !completed.has(id)));
    for (const [element, target] of targets) {
      if (current.get(element) !== target.id) {
        targets.delete(element);
        if (!discoveries.has(element)) observer.unobserve(element);
      }
    }
    for (const [element, id] of current) {
      if (targets.has(element)) continue;
      targets.set(element, { id, visible: false });
      if (!discoveries.has(element)) observer.observe(element);
    }
    const currentDiscoveries = new Set(
      [...root.querySelectorAll(".thumbnail-archive-discovery")]
        .map((icon) => icon.closest(".artwork-thumbnail"))
        .filter((thumbnail): thumbnail is Element => thumbnail !== null),
    );
    for (const element of discoveries.keys()) {
      if (currentDiscoveries.has(element)) continue;
      discoveries.delete(element);
      element.removeAttribute("data-archive-discovery-visible");
      if (!targets.has(element)) observer.unobserve(element);
    }
    for (const element of currentDiscoveries) {
      if (discoveries.has(element)) continue;
      discoveries.set(element, false);
      if (!targets.has(element)) observer.observe(element);
    }
    updateDiscoveryAnimations();
  }

  function resume() {
    if (document.visibilityState === "visible" && visibleIds().length) schedule();
  }
  const mutations = new MutationObserver(syncTargets);
  mutations.observe(root, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ["data-archive-discovery-item", "data-artwork-image-state"],
  });
  document.addEventListener("visibilitychange", resume);
  syncTargets();
  return () => {
    disposed = true;
    controller.abort();
    window.clearTimeout(timer);
    observer.disconnect();
    mutations.disconnect();
    document.removeEventListener("visibilitychange", resume);
    root.removeAttribute("data-archive-discovery-animate");
    for (const element of discoveries.keys()) element.removeAttribute("data-archive-discovery-visible");
  };
}

export function useArchiveThumbnailDiscovery(playerId: string, root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (root.current) return observeArchiveThumbnails(root.current);
  }, [playerId, root]);
}
