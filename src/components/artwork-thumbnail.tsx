"use client";

import Image from "next/image";
import { useEffect, useState, type ReactNode } from "react";
import type { ArtworkArtStyleAdjustment } from "@/server/gameplay";
import { getArtworkImageUrl, type ArtworkImageMetadata } from "@/server/artwork-image-url";
import { useArtworkImageScope } from "./artwork-image-scope";
import {
  getArtworkImageBackgroundPosition,
  getArtworkImageZoomTranslation,
  getArtworkFeatureCardImageStyle,
  DEFAULT_ARTWORK_IMAGE_ADJUSTMENT,
} from "./item-cards/artwork-image-adjustments";

type ArtworkThumbnailProps = {
  artworkId: string;
  image?: ArtworkImageMetadata;
  alt: string;
  className?: string;
  children?: ReactNode;
  size?: number;
  variant?: "full" | "card" | "thumb";
  adjustment?: ArtworkArtStyleAdjustment;
  fixedFocalPoint?: boolean;
  sourceUrl?: string;
  waitForIcons?: boolean;
};

export default function ArtworkThumbnail({
  artworkId,
  image,
  size = 72,
  variant,
  sourceUrl,
  ...props
}: ArtworkThumbnailProps) {
  const scope = useArtworkImageScope();
  const imageVariant = variant ?? (size > 240 ? "card" : "thumb");
  const src = sourceUrl ?? getArtworkImageUrl(artworkId, imageVariant, image, false, scope);

  return <LoadedArtworkThumbnail {...props} key={src} size={size} sourceUrl={src} />;
}

function LoadedArtworkThumbnail({
  alt,
  className = "",
  children,
  size = 72,
  adjustment,
  fixedFocalPoint = false,
  sourceUrl,
  waitForIcons = false,
}: Omit<ArtworkThumbnailProps, "artworkId" | "image" | "variant"> & { sourceUrl: string }) {
  const [imageState, setImageState] = useState<
    { status: "ready"; aspectRatio: number } | { status: "error" } | null
  >(null);
  const [fontState, setFontState] = useState<"ready" | "error" | null>(null);
  useEffect(() => {
    if (!waitForIcons) return;
    let active = true;
    const loading = document.fonts?.load('900 12px "Font Awesome 7 Free"') ?? Promise.resolve();
    void loading.then(
      () => { if (active) setFontState("ready"); },
      () => { if (active) setFontState("error"); },
    );
    return () => { active = false; };
  }, [waitForIcons]);
  const status = imageState?.status === "error" || (waitForIcons && fontState === "error")
    ? "error"
    : imageState?.status === "ready" && (!waitForIcons || fontState === "ready")
      ? "ready" : "loading";
  const imageAspectRatio = imageState?.status === "ready" ? imageState.aspectRatio : null;
  const position = adjustment && getArtworkImageBackgroundPosition(adjustment);
  const translation = adjustment && getArtworkImageZoomTranslation(adjustment);

  return (
    <span
      aria-busy={status === "loading" || undefined}
      className={`artwork-thumbnail ${className}`.trim()}
      data-artwork-image-state={status}
      style={{ width: size, height: size, containerType: fixedFocalPoint ? "size" : undefined }}
    >
      <Image
        alt={alt}
        draggable={false}
        fill={!fixedFocalPoint || !imageAspectRatio}
        width={fixedFocalPoint && imageAspectRatio ? size : undefined}
        height={fixedFocalPoint && imageAspectRatio ? Math.max(1, Math.round(size / imageAspectRatio)) : undefined}
        sizes={`${size}px`}
        src={sourceUrl}
        aria-hidden={status === "error" || undefined}
        onLoad={event => {
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (naturalWidth && naturalHeight) {
            setImageState({ status: "ready", aspectRatio: naturalWidth / naturalHeight });
          }
        }}
        onError={() => setImageState({ status: "error" })}
        style={fixedFocalPoint && imageAspectRatio
          ? getArtworkFeatureCardImageStyle(adjustment ?? DEFAULT_ARTWORK_IMAGE_ADJUSTMENT, imageAspectRatio)
          : adjustment && position && translation ? {
          objectPosition: `${position.x} ${position.y}`,
          transform: `translate(${translation.x}, ${translation.y}) scale(${adjustment.scale})`,
        } : undefined}
        unoptimized
      />
      {status === "ready" ? children : null}
      {status === "error" ? (
        <span className="artwork-thumbnail-fallback" role="img"
          aria-label={imageState?.status === "error" ? "Artwork image unavailable" : "Artwork preview unavailable"}
          title={imageState?.status === "error" ? "Artwork image unavailable" : "Artwork preview unavailable"}>
          <span aria-hidden="true">?</span>
        </span>
      ) : null}
    </span>
  );
}
