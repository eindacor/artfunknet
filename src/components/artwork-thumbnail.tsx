"use client";

import Image from "next/image";
import { useState, type ReactNode } from "react";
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
}: Omit<ArtworkThumbnailProps, "artworkId" | "image" | "variant"> & { sourceUrl: string }) {
  const [imageState, setImageState] = useState<
    { status: "ready"; aspectRatio: number } | { status: "error" } | null
  >(null);
  const imageAspectRatio = imageState?.status === "ready" ? imageState.aspectRatio : null;
  const position = adjustment && getArtworkImageBackgroundPosition(adjustment);
  const translation = adjustment && getArtworkImageZoomTranslation(adjustment);

  return (
    <span
      aria-busy={!imageState || undefined}
      className={`artwork-thumbnail ${className}`.trim()}
      data-artwork-image-state={imageState?.status ?? "loading"}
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
        aria-hidden={imageState?.status === "error" || undefined}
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
      {imageState?.status === "ready" ? children : null}
      {imageState?.status === "error" ? (
        <span className="artwork-thumbnail-fallback" role="img" aria-label="Artwork image unavailable" title="Artwork image unavailable">
          <i aria-hidden="true" className="fa fa-picture-o" />
        </span>
      ) : null}
    </span>
  );
}
