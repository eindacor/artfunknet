"use client";

import { useEffect, useRef } from "react";

import ArtworkThumbnail from "./artwork-thumbnail";
import {
  ArchivedArtStyleBadges,
  ArchivedCategoryBadges,
} from "./item-cards/shared";
import { getArchivePropertyOptions } from "@/server/archive-gameplay";
import type { HydratedPlayerArtworkArchive } from "@/server/item-artwork";

export default function ArchiveEntryDialog({
  activeArtStyles,
  archive,
  onClose,
  onForge,
  forgeDisabledReason,
  seasonalEligible,
}: {
  activeArtStyles: string[];
  archive: HydratedPlayerArtworkArchive;
  onClose: () => void;
  onForge: () => void;
  forgeDisabledReason?: string;
  seasonalEligible: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const possibleProperties = getArchivePropertyOptions(archive, {
    activeArtStyles,
    seasonalEligible,
  });
  const discoveredModifiers = possibleProperties.modifiers.filter((modifier) =>
    archive.modifiers.includes(modifier),
  ).length;
  const discoveredArtStyles = possibleProperties.artStyles.filter((style) =>
    archive.artStyles.includes(style),
  ).length;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      aria-labelledby={`archive-entry-title-${archive._id}`}
      className="archive-entry-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      ref={dialogRef}
    >
      <div className="archive-entry-dialog-content">
        <button
          aria-label="Close archive entry"
          className="reroll-dialog-close"
          onClick={onClose}
          type="button"
        >
          <i aria-hidden="true" className="fa fa-times" />
        </button>
        <div className="archive-entry-dialog-visuals">
          <ArtworkThumbnail
            alt={`${archive.artwork.title} by ${archive.artwork.artist}`}
            artworkId={archive.artwork_id}
            image={archive.artwork.image}
            className="archive-entry-dialog-artwork"
            size={480}
          />
          <button
            aria-label="Create a forgery"
            className="item-action-button item-action-style"
            data-tooltip="Create a forgery"
            disabled={Boolean(forgeDisabledReason)}
            onClick={onForge}
            title={forgeDisabledReason}
            type="button"
          >
            <i aria-hidden="true" className="fa fa-user-secret" />
          </button>
        </div>
        <div className="archive-entry-dialog-details">
          <div className="archive-entry-dialog-heading">
            <p>Artwork archive</p>
            <h2 id={`archive-entry-title-${archive._id}`}>
              {archive.artwork.title}
            </h2>
            <span>{archive.artwork.artist}</span>
          </div>
          <section aria-label="Artwork information" className="archive-entry-dialog-info complete-item-record">
            <dl>
              <div>
                <dt>Date</dt>
                <dd>{archive.artwork.date}</dd>
              </div>
              <div>
                <dt>Medium</dt>
                <dd>{archive.artwork.medium}</dd>
              </div>
              <div>
                <dt>Genre</dt>
                <dd>{archive.artwork.genre}</dd>
              </div>
              <div>
                <dt>Dimensions</dt>
                <dd>{`${archive.artwork.height} \u00d7 ${archive.artwork.width} cm`}</dd>
              </div>
              <div>
                <dt>Rarity</dt>
                <dd><span className={`rarity-text ${archive.artwork.rarity}`}>{archive.artwork.rarity}</span></dd>
              </div>
            </dl>
          </section>
          <section>
            <h3>Modifier variants ({discoveredModifiers}/{possibleProperties.modifiers.length})</h3>
            <ArchivedCategoryBadges
              availableCategories={possibleProperties.modifiers}
              categories={archive.modifiers}
            />
          </section>
          {possibleProperties.artStyles.length > 0 ? (
            <section>
              <h3>Art style variants ({discoveredArtStyles}/{possibleProperties.artStyles.length})</h3>
              <ArchivedArtStyleBadges
                availableStyles={possibleProperties.artStyles}
                styles={archive.artStyles}
              />
            </section>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}
