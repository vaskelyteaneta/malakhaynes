"use client";

import React, { useEffect, useRef, useState } from "react";
import { Content, isFilled, type RichTextField, type ImageField } from "@prismicio/client";
import { SliceComponentProps, PrismicRichText } from "@prismicio/react";
import { PrismicNextImage, PrismicNextLink } from "@prismicio/next";
import VimeoPlayer from "@/app/components/VimeoPlayer";
import { snapAspectRatio } from "@/app/lib/aspect-ratio";
import { captionRichText, plainRichText } from "@/app/components/richText";
import { claimAudio, releaseAudio } from "@/app/lib/audio-owner";
import { useSiteSettings } from "@/app/components/SiteSettings";
// Type-only import: erased at build time, so hls.js is never pulled into the
// server bundle or loaded during SSR. The runtime library is imported lazily
// inside CustomVideoPlayer, on the client, only when an HLS source is played.
import type Hls from "hls.js";

export type MediaGridProps = SliceComponentProps<Content.MediaGridSlice>;

type Item = Content.MediaGridSliceDefaultPrimaryItemsItem;

const SPAN: Record<string, number> = { small: 1, medium: 1, large: 2, "full-screen": 1 };

// Shared with the <section> wrapper so the slider's image track lines up with
// every other (non-slider) slice's content width.
const CONTAINER_MAX_WIDTH = "1200px";
const CONTAINER_PADDING = "2rem";

// The width every non-full-bleed slice actually renders at. The content inside
// (once CONTAINER_PADDING is subtracted) lands on two thirds of the viewport,
// which is what malakhaynes.com does: one column width for every item, with
// each item's height left to follow its own shape.
//
// Defined in globals.css so it can vary by breakpoint: two thirds of the
// viewport on tablet and up (uncapped, scaling all the way to large monitors
// the way malakhaynes.com does), but the full width on a phone — where two
// thirds of 375px is only 250px and leaves the page looking like a narrow
// ribbon. The old site makes the same distinction: 1267 at 1900px wide, but
// 338 of 375 on a phone. Full-bleed slices ignore this entirely.
const CONTAINER_WIDTH = "var(--media-column)";

// Pixel equivalents of the layout constants above, used for the responsive
// image size hints and the slider's track maths.
const REM_PX = 16;
const MAX_WIDTH_PX = parseFloat(CONTAINER_MAX_WIDTH);
const CONTAINER_PADDING_PX = parseFloat(CONTAINER_PADDING) * REM_PX;

// Spacing and type controls, all defaulting to what the site rendered before
// they existed. Published documents don't carry a value for a newly added
// field, so an unset choice has to resolve to the old hardcoded value or every
// existing page would shift the moment these shipped.
//
// "normal" was renamed to "medium" in the schema. Published documents still
// hold the literal string "normal", so both keys stay here — drop "normal" and
// every slice chosen before the rename would silently fall back to the default.
// "large" is deliberately well clear of medium rather than merely double it:
// at 4rem it never felt like a real choice.
const ITEM_GAP_REM: Record<string, number> = { none: 0, small: 0.75, normal: 1.5, medium: 1.5, large: 4 };
const SLICE_SPACING: Record<string, string> = { none: "0rem", small: "1rem", normal: "2rem", medium: "2rem", large: "6rem" };
const TEXT_SCALE: Record<string, number> = { small: 0.85, normal: 1, medium: 1, large: 1.25 };
const DEFAULT_ITEM_GAP_REM = 1.5;
const DEFAULT_TEXT_SCALE = 1;
const DEFAULT_TEXT_ALIGN = "center";

type TextAlign = "left" | "center" | "right";

// One place for caption/text styling, so an alignment or size choice can't end
// up applying to five of the six places captions are rendered.
//
// The values are read from CSS variables set on the slice's <section> rather
// than passed in: captions are rendered four components deep (section →
// GridLayout → MediaItem → renderByType), and threading two props through all
// of that is noise for something every caption wants anyway.
function captionStyle(opts?: { base?: string; bold?: boolean }): React.CSSProperties {
  return {
    textAlign: "var(--media-text-align, center)" as React.CSSProperties["textAlign"],
    fontSize: `calc(${opts?.base ?? CAPTION_FONT_SIZE} * var(--media-text-scale, 1))`,
    lineHeight: "1.8",
    padding: "0.75rem 1rem",
    color: "var(--foreground)",
    ...(opts?.bold ? { fontWeight: "bold" as const } : {}),
  };
}

const CAPTION_FONT_SIZE = "clamp(0.85rem, 0.55rem + 0.9vw, 1.1rem)";

// The hover label is a film title lying across an image, not body copy, so it
// gets its own scale rather than the caption one. On the caption scale the
// three steps spanned 15px to 22px, which nobody could tell apart, and the
// control felt broken.
//
// "small" is a flat 1rem so it matches the nav and the footer exactly — the
// site's body-text size. The two larger steps clamp with the viewport so a
// 40px title on a desktop comes down to a readable ~26px on a phone instead
// of swamping it.
const HOVER_LABEL_SIZE: Record<string, string> = {
  small: "1rem",
  medium: "clamp(1.25rem, 0.9rem + 1.4vw, 1.625rem)",
  large: "clamp(1.6rem, 1rem + 2.6vw, 2.5rem)",
};
const TEXT_FONT_SIZE = "clamp(0.8rem, 0.6rem + 0.5vw, 0.95rem)";

// Below this width, the slider shows one item per screen (more, shorter
// slides) instead of the configured items-per-row.
const MOBILE_BREAKPOINT = 768;

function useIsMobile(breakpoint = MOBILE_BREAKPOINT): boolean {
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${breakpoint}px)`);
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, [breakpoint]);
  return isMobile;
}

const MediaGrid = ({ slice }: MediaGridProps): React.JSX.Element => {
  const mode = slice.primary.display_mode || "Grid";
  const configuredPerView = Number(slice.primary.items_per_row || "1");
  const isMobile = useIsMobile();
  const sliderPerView = isMobile ? 1 : configuredPerView;
  const items = slice.primary.items;
  const fullScreen = slice.primary.gaps === "full-screen";
  const gap = fullScreen ? 0 : (ITEM_GAP_REM[slice.primary.item_gap ?? ""] ?? DEFAULT_ITEM_GAP_REM);
  const textAlign = (slice.primary.text_align as TextAlign) || DEFAULT_TEXT_ALIGN;
  const textScale = TEXT_SCALE[slice.primary.text_size ?? ""] ?? DEFAULT_TEXT_SCALE;

  // Only the vertical padding follows the spacing choice: the horizontal half
  // also sets the slider's track width (CONTAINER_PADDING_PX), so varying it
  // would knock sliders out of alignment with every other slice. An unset
  // choice keeps the old values exactly — 2rem contained, 0 full-bleed.
  const chosenSpacing = SLICE_SPACING[slice.primary.slice_spacing ?? ""];
  const verticalPadding = chosenSpacing ?? (fullScreen ? "0rem" : CONTAINER_PADDING);

  return (
    <section
      data-slice-type={slice.slice_type}
      data-slice-variation={slice.variation}
      // Edge-to-edge media skips the rounded corners (see globals.css) —
      // rounding only reads as intentional when there's a gutter beside it.
      data-full-bleed={fullScreen ? "true" : undefined}
      style={{
        // Read by captionStyle() and by the mobile caption rule in globals.css,
        // so the chosen size scales on phones instead of being overridden by a
        // flat value.
        "--media-text-scale": textScale,
        "--media-text-align": textAlign,
        ...(fullScreen
          ? { maxWidth: "100%", margin: 0, padding: `${verticalPadding} 0` }
          : { maxWidth: CONTAINER_WIDTH, margin: "0 auto", padding: `${verticalPadding} ${CONTAINER_PADDING}` }),
      } as unknown as React.CSSProperties}
    >
      {mode === "Slider" ? (
        <SliderLayout items={items} perView={sliderPerView} gap={gap} fullScreen={fullScreen} sharedCaption={slice.primary.shared_caption} />
      ) : (
        <GridLayout items={items} columns={configuredPerView} gap={gap} sharedCaption={slice.primary.shared_caption} />
      )}

      {Array.isArray(slice.primary.section_title) && isFilled.richText(slice.primary.section_title) && (
        <div className="media-grid-caption" style={captionStyle({ bold: true })}>
          <PrismicRichText field={slice.primary.section_title} components={captionRichText} />
        </div>
      )}
    </section>
  );
};

export default MediaGrid;

function GridLayout({ items, columns, gap, sharedCaption }: { items: Item[]; columns: number; gap: number; sharedCaption: RichTextField }) {
  // Consecutive full-screen items share one full-bleed row, split evenly between them,
  // instead of each item breaking out to 100vw on its own (which causes overlap).
  const groups: { fullScreen: boolean; items: Item[] }[] = [];
  for (const item of items) {
    const isFull = item.size === "full-screen";
    const last = groups[groups.length - 1];
    if (last && last.fullScreen === isFull) last.items.push(item);
    else groups.push({ fullScreen: isFull, items: [item] });
  }

  const availableWidthPx = MAX_WIDTH_PX - 2 * CONTAINER_PADDING_PX;
  const columnWidthPx = (availableWidthPx - (columns - 1) * gap * REM_PX) / columns;

  const hasSharedCaption = Array.isArray(sharedCaption) && isFilled.richText(sharedCaption);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: `${gap}rem` }}>
      {groups.map((group, gi) =>
        group.fullScreen ? (
          <div
            key={gi}
            className="media-grid-fullrow"
            style={{
              width: "100vw",
              position: "relative",
              left: "50%",
              transform: "translateX(-50%)",
              display: "grid",
              gridTemplateColumns: `repeat(${group.items.length}, minmax(0, 1fr))`,
              gap: 0,
            }}
          >
            {group.items.map((item, i) => (
              <MediaItem key={i} item={item} referenceWidthPx={MAX_WIDTH_PX / group.items.length} />
            ))}
          </div>
        ) : (
          <div
            key={gi}
            className="media-grid-row"
            style={{
              display: "grid",
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              gap: `${gap}rem`,
            }}
          >
            {group.items.map((item, i) => {
              const span = Math.min(SPAN[item.size || "medium"] ?? 1, columns);
              const referenceWidthPx = columnWidthPx * span + (span - 1) * gap * REM_PX;
              return (
                <MediaItem key={i} item={item} style={{ gridColumn: `span ${span}` }} referenceWidthPx={referenceWidthPx} />
              );
            })}
          </div>
        )
      )}

      {/* Shared caption: one caption for the whole grid, not one per item.
          Rendered once after the rows and centered — on desktop it reads as
          sitting under the middle image; on mobile the rows collapse to a
          single stacked column, so it naturally lands under the last image.
          Items with their own caption still show that caption individually
          (see MediaItem); this shared one is always present when filled. */}
      {hasSharedCaption && (
        <div className="media-grid-caption" style={captionStyle()}>
          <PrismicRichText field={sharedCaption} components={captionRichText} />
        </div>
      )}
    </div>
  );
}

function SliderLayout({ items, perView, gap, fullScreen, sharedCaption }: { items: Item[]; perView: number; gap: number; fullScreen: boolean; sharedCaption: RichTextField }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  // The track lays out every slide in one continuous flex row (so the scroll-snap
  // drag works), which means the row's natural height is driven by the *tallest*
  // slide, not the one currently in view — leaving the visible slide vertically
  // off-center against that shared height. Measure just the visible slide instead
  // and clip the row to it.
  const [activeHeight, setActiveHeight] = useState<number | undefined>(undefined);
  const totalSlides = Math.ceil(items.length / perView);
  const canPrev = index > 0;
  const canNext = index < totalSlides - 1;

  const availableWidthPx = fullScreen ? MAX_WIDTH_PX : MAX_WIDTH_PX - 2 * CONTAINER_PADDING_PX;
  const referenceWidthPx = (availableWidthPx - (perView - 1) * gap * REM_PX) / perView;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const visible = Array.from(el.children).slice(index * perView, index * perView + perView) as HTMLElement[];
    const measure = () => {
      const tallest = Math.max(0, ...visible.map((c) => c.offsetHeight));
      if (tallest > 0) setActiveHeight(tallest);
    };

    measure();
    const observer = new ResizeObserver(measure);
    visible.forEach((c) => observer.observe(c));
    return () => observer.disconnect();
  }, [index, perView, items]);

  const go = (dir: "prev" | "next") => {
    const el = scrollRef.current;
    if (!el) return;
    const newIndex = dir === "next"
      ? Math.min(index + 1, totalSlides - 1)
      : Math.max(index - 1, 0);
    el.scrollTo({ left: newIndex * el.offsetWidth, behavior: "smooth" });
    setIndex(newIndex);
  };

  // A bare glyph with no background sat straight on the photo and was easy to
  // miss, so people did not realise a row could be slid. Give it a circular
  // backdrop in the page colour: it reads on any image, adapts to the light
  // and dark sites on its own, and is a 44px target, which is the minimum
  // comfortable tap size on a phone.
  const arrowStyle: React.CSSProperties = {
    position: "absolute",
    top: "50%",
    transform: "translateY(-50%)",
    width: "44px",
    height: "44px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: "color-mix(in srgb, var(--background) 78%, transparent)",
    backdropFilter: "blur(6px)",
    WebkitBackdropFilter: "blur(6px)",
    border: "1px solid color-mix(in srgb, var(--foreground) 20%, transparent)",
    borderRadius: "50%",
    boxShadow: "0 2px 12px rgba(0, 0, 0, 0.18)",
    fontSize: "1.75rem",
    cursor: "pointer",
    color: "var(--foreground)",
    lineHeight: 1,
    // The ‹ › glyphs sit slightly low in their line box; nudge them back up
    // so they look centred in the circle rather than measured to be.
    paddingBottom: "0.22em",
    zIndex: 10,
  };

  const track = (
    <div
      ref={scrollRef}
      style={{ display: "flex", gap: `${gap}rem`, overflowX: "hidden", scrollSnapType: "x mandatory" }}
    >
      {items.map((item, i) => (
        <div
          key={i}
          style={{
            flex: `0 0 calc(${100 / perView}% - ${((perView - 1) * gap) / perView}rem)`,
            scrollSnapAlign: "start",
          }}
        >
          <ItemMedia item={item} referenceWidthPx={referenceWidthPx} />
        </div>
      ))}
    </div>
  );

  const arrows = (
    <>
      {canPrev && (
        <button aria-label="Previous" className="media-grid__arrow" style={{ ...arrowStyle, left: "8px" }} onClick={() => go("prev")}>‹</button>
      )}
      {canNext && (
        <button aria-label="Next" className="media-grid__arrow" style={{ ...arrowStyle, right: "8px" }} onClick={() => go("next")}>›</button>
      )}
    </>
  );

  return (
    <div>
      {/* Arrows sit just inside the actual image track's edge — nested in the same
          width-constrained wrapper as the track — so their distance from the image
          stays consistent whether the track is full-bleed or contained. */}
      <div
        style={
          fullScreen
            ? { position: "relative" }
            : { position: "relative", width: "100vw", left: "50%", transform: "translateX(-50%)" }
        }
      >
        {/* overflow:hidden belongs on the track alone, not on the box that also
            holds the arrows: an arrow is a circle with a drop shadow, and
            clipping its container sliced the shadow off against the track's
            edge, leaving a hard-edged dark rectangle beside the button. The
            arrows are siblings of the clipped track, positioned against the
            same relative box, so their shadows fall outside it freely. */}
        {fullScreen ? (
          <div style={{ position: "relative", height: activeHeight }}>
            <div style={{ height: "100%", overflow: "hidden" }}>{track}</div>
            {arrows}
          </div>
        ) : (
          <div style={{ maxWidth: CONTAINER_WIDTH, margin: "0 auto", padding: `0 ${CONTAINER_PADDING}`, position: "relative", height: activeHeight }}>
            <div style={{ height: "100%", overflow: "hidden" }}>{track}</div>
            {arrows}
          </div>
        )}
      </div>

      {/* Captions shown below, for currently visible items. Items with their own
          caption each get their own block; the shared caption renders once
          (not once per item) when one or more visible items fall back to it. */}
      {(() => {
        const visibleItems = items.slice(index * perView, index * perView + perView);
        const ownCaptionItems = visibleItems.filter((item) => Array.isArray(item.caption) && isFilled.richText(item.caption));
        const anyFallsBackToShared = visibleItems.length > ownCaptionItems.length;

        return (
          <>
            {ownCaptionItems.map((item, i) => (
              <div key={i} className="media-grid-caption" style={captionStyle()}>
                <PrismicRichText field={item.caption} components={captionRichText} />
              </div>
            ))}
            {anyFallsBackToShared && Array.isArray(sharedCaption) && isFilled.richText(sharedCaption) && (
              <div className="media-grid-caption" style={captionStyle()}>
                <PrismicRichText field={sharedCaption} components={captionRichText} />
              </div>
            )}
          </>
        );
      })()}
    </div>
  );
}

function MediaItem({ item, style, referenceWidthPx }: { item: Item; style?: React.CSSProperties; referenceWidthPx: number }): React.JSX.Element {
  const caption = item.caption;
  return (
    <figure style={{ margin: 0, ...style }}>
      <ItemMedia item={item} referenceWidthPx={referenceWidthPx} />
      {Array.isArray(caption) && isFilled.richText(caption) && (
        <div className="media-grid-caption" style={captionStyle()}>
          <PrismicRichText field={caption} components={captionRichText} />
        </div>
      )}
    </figure>
  );
}

function ItemMedia({ item, referenceWidthPx }: { item: Item; referenceWidthPx: number }): React.JSX.Element | null {
  const media = renderByType(item, referenceWidthPx);
  if (!media || !isFilled.link(item.link)) return media;

  // Internal (document) links stay in the same tab so navigation stays inside
  // the site; only external web links open in a new tab.
  const external = item.link.link_type === "Web";
  const label = hoverLabel(item);
  return (
    <PrismicNextLink
      field={item.link}
      className="media-grid__link"
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      {media}
      {label && (
        <span
          className="media-grid__hover-label"
          // Falls back to medium, matching the default the dropdown shows.
          // Prismic does not save a Select's default until the editor actively
          // picks it, so an untouched item arrives empty — and treating empty
          // as "no size" rendered a fourth size nobody could choose, which is
          // why the two sites disagreed while both read "medium" in the editor.
          style={{ fontSize: HOVER_LABEL_SIZE[item.hover_label_size || "medium"] }}
        >
          {label}
        </span>
      )}
    </PrismicNextLink>
  );
}

// Label shown over a linked item while it greys out on hover. Falls back to
// the linked page's uid so the common case needs no data entry at all — a tile
// linking to /aquarelle reads "Aquarelle" on its own. The explicit field is
// there for when the uid isn't what you'd want on screen (it may be
// abbreviated, or carry a typo, as "tranference-unveiled" currently does).
function hoverLabel(item: Item): string | null {
  const explicit = isFilled.keyText(item.hover_label) ? item.hover_label.trim() : "";
  if (explicit) return explicit;
  const uid = item.link.link_type === "Document" ? item.link.uid : null;
  if (!uid) return null;
  return uid.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function renderByType(item: Item, referenceWidthPx: number): React.JSX.Element | null {
  // Poster mode (Video or Embed): when a still is provided, show it instead of
  // playing inline. ItemMedia wraps it in the item's Link, so clicking the
  // still navigates to the page (e.g. the movie page) where the video lives.
  // A poster image normally replaces the player with a static still plus a
  // play badge. An autoplaying video must never be intercepted that way —
  // it would show a picture that never moves — so it goes to the player,
  // which uses the same image as its own poster frame until playback starts.
  if (isFilled.image(item.poster) && item.autoplay !== true && (item.content_type === "Video" || item.content_type === "Embed")) {
    return <VideoPoster item={item} referenceWidthPx={referenceWidthPx} />;
  }

  // Default to Image, matching what the dropdown shows. Prismic does not save
  // a Select's default until the editor actively picks it, so an untouched item
  // arrives with no content_type — and without this it would fall to the
  // default branch below and render nothing at all, silently dropping an
  // uploaded image from the page.
  switch (item.content_type || "Image") {
    case "Video": {
      // No poster → play inline. A pasted external URL (.m3u8 HLS or .mp4)
      // takes precedence over an uploaded .mp4 media file.
      const src = isFilled.keyText(item.video_url)
        ? item.video_url.trim()
        : isFilled.linkToMedia(item.video)
          ? item.video.url
          : null;
      return src ? (
        <CustomVideoPlayer
          src={src}
          autoplay={item.autoplay === true}
          poster={isFilled.image(item.poster) ? item.poster.url : null}
        />
      ) : null;
    }

    case "Image":
      return renderSizedImage(item.image, item, referenceWidthPx);

    case "Embed": {
      if (!isFilled.embed(item.embed) || !item.embed.html) return null;
      // oEmbed reports the video's real dimensions; shape the box to them so
      // anything that isn't 16:9 (a square 1:1 clip, a 2:1 film) doesn't get
      // black bars down the sides or across the top.
      // oEmbed extras are loosely typed, so check before trusting them.
      const embedWidth = typeof item.embed.width === "number" ? item.embed.width : null;
      const embedHeight = typeof item.embed.height === "number" ? item.embed.height : null;
      if (item.embed.html.includes("vimeo.com/video/")) {
        // Vimeo ships a still with the embed, but only at 200x150 and always
        // cropped to 4:3 — the wrong shape for most films. The size is encoded
        // in the filename and Vimeo honours whatever is asked for, so request
        // one shaped like this video. Matching the box exactly is what stops
        // the still being either zoomed (filling a taller box) or letterboxed
        // with black (fitting inside one).
        const thumbRatio = embedWidth && embedHeight && embedWidth > 0
          ? snapAspectRatio(embedWidth, embedHeight)
          : 0.5625;
        const thumb = typeof item.embed.thumbnail_url === "string"
          ? item.embed.thumbnail_url.replace(/-d_\d+x\d+/, `-d_1280x${Math.round(1280 * thumbRatio)}`)
          : null;
        return <VimeoPlayer html={item.embed.html} width={embedWidth} height={embedHeight} autoplay={item.autoplay === true} poster={thumb} />;
      }
      const ratio = embedWidth && embedHeight && embedWidth > 0 ? snapAspectRatio(embedWidth, embedHeight) : 0.5625;
      return <div className="media-grid-video-wrap" style={{ position: "relative", paddingBottom: `${ratio * 100}%`, height: 0, overflow: "hidden" }}>
        <div style={{ position: "absolute", inset: 0 }} dangerouslySetInnerHTML={{ __html: item.embed.html.replace("<iframe", '<iframe style="width:100%;height:100%;position:absolute;top:0;left:0"') }} />
      </div>;
    }

    case "Text":
      return isFilled.richText(item.text) ? (
        <div className="media-grid-caption" style={captionStyle({ base: TEXT_FONT_SIZE })}>
          <PrismicRichText field={item.text} components={plainRichText} />
        </div>
      ) : null;

    default:
      return null;
  }
}

// Renders an image sized by the item's object_fit control.
// Shared by the Image content type and the Video poster still so both honour
// the same sizing. A literal pixel height is treated as a design-time value at
// roughly referenceWidthPx wide and converted to an aspect-ratio, so the box
// scales proportionally with its actual rendered width instead of staying a
// fixed height (which is what turns a landscape image square, then portrait,
// as the viewport narrows).
function renderSizedImage(image: ImageField, item: Item, referenceWidthPx: number): React.JSX.Element | null {
  if (!isFilled.image(image)) return null;
  const fit = (item.object_fit || "contain") as React.CSSProperties["objectFit"];
  // Always reserve the image's space up-front so the layout never collapses to a
  // blank gap while the image is still loading — on a slow connection an
  // unreserved (aspectRatio:undefined) box has zero height and the page looks
  // like it "didn't load". The box takes its shape from the image itself, so
  // the image always fills the column's full width.
  const dims = image.dimensions;
  const aspectRatio = dims?.width && dims?.height ? `${dims.width} / ${dims.height}` : undefined;
  return (
    <div className="media-grid-image-wrap" style={{ width: "100%", aspectRatio, overflow: "hidden", display: "flex", justifyContent: "center", alignItems: "center" }}>
      <PrismicNextImage
        field={image}
        fallbackAlt=""
        className="media-grid-image"
        style={{ width: "100%", height: "auto", objectFit: fit, display: "block" }}
      />
    </div>
  );
}

// A video's still image with a centred play badge, signalling it's a video.
// The badge is pointer-events:none so clicks fall through to ItemMedia's Link.
function VideoPoster({ item, referenceWidthPx }: { item: Item; referenceWidthPx: number }): React.JSX.Element | null {
  const poster = renderSizedImage(item.poster, item, referenceWidthPx);
  if (!poster) return null;
  return (
    <div style={{ position: "relative" }}>
      {poster}
      <span aria-hidden style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
        <span style={{ display: "flex", alignItems: "center", justifyContent: "center", width: "4rem", height: "4rem", borderRadius: "50%", background: "rgba(0,0,0,0.45)" }}>
          <span style={{ width: 0, height: 0, borderTop: "12px solid transparent", borderBottom: "12px solid transparent", borderLeft: "20px solid #fff", marginLeft: 5 }} />
        </span>
      </span>
    </div>
  );
}

const isHlsSource = (src: string): boolean => /\.m3u8(\?|#|$)/i.test(src);

export function CustomVideoPlayer({
  src,
  autoplay = false,
  poster = null,
}: {
  src: string;
  autoplay?: boolean;
  poster?: string | null;
}): React.JSX.Element {
  const { playIconUrl } = useSiteSettings();
  const containerRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [progress, setProgress] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  // Autoplay is only permitted muted — every browser blocks a video that
  // starts with sound. So an autoplaying video begins silent and the viewer
  // turns the sound on themselves. Mirrors VimeoPlayer exactly.
  const [muted, setMuted] = useState(autoplay);

  // How this player gives up the audio when another one takes it: an
  // autoplaying video drops back to silent and keeps running, a click-to-play
  // one pauses. Held in a ref so its identity is stable, because the
  // coordinator compares by reference to know who the current owner is.
  const yieldAudioRef = useRef<() => void>(() => {});
  yieldAudioRef.current = () => {
    const v = ref.current;
    if (!v) return;
    if (autoplay) {
      setMuted(true);
      v.muted = true;
    } else {
      v.pause();
    }
  };
  const yieldAudio = useRef(() => yieldAudioRef.current()).current;

  useEffect(() => () => releaseAudio(yieldAudio), [yieldAudio]);

  // Keep the element's real muted property in step with React state. The
  // `muted` JSX attribute is not reliably applied by React, and an unmuted
  // element is exactly what makes a browser refuse to autoplay at all.
  useEffect(() => {
    if (ref.current) ref.current.muted = muted;
  }, [muted]);

  // Don't touch the network until the video is nearly on screen. Every player
  // used to wire up its source the moment the page mounted, so a page with
  // twenty films opened twenty HLS streams at once — three round trips each to
  // Vimeo — and they all fought for the same bandwidth. The one you were
  // actually looking at was starved by the nineteen you weren't.
  //
  // 600px of margin means the stream is already loading by the time the video
  // scrolls into view, so this costs nothing in responsiveness.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setArmed(true);
          observer.disconnect();
        }
      },
      { rootMargin: "600px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Wire the source up here rather than via the <video src> attribute so HLS
  // (.m3u8) streams can be routed through hls.js on browsers that lack native
  // HLS. Plain .mp4 (and Safari, which plays HLS natively) just get the src set
  // directly.
  useEffect(() => {
    const video = ref.current;
    if (!video || !armed) return;

    // Set before the source loads: a browser decides whether to allow
    // autoplay at load time, and an element that is not yet muted then is
    // refused even if it is muted a moment later.
    video.muted = autoplay ? true : muted;

    if (!isHlsSource(src) || video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = src;
      return;
    }

    let hls: Hls | null = null;
    let cancelled = false;
    import("hls.js").then(({ default: HlsLib }) => {
      if (cancelled || !ref.current) return;
      if (HlsLib.isSupported()) {
        hls = new HlsLib();
        hls.loadSource(src);
        hls.attachMedia(ref.current);
      } else {
        // No native HLS and hls.js unsupported — let the browser try anyway.
        ref.current.src = src;
      }
    });

    return () => {
      cancelled = true;
      hls?.destroy();
    };
    // `muted` is deliberately not a dependency: it is only read to seed the
    // element, and re-running this would reload the video on every mute.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, autoplay, armed]);

  // Play only while on screen. Without this every autoplaying video on the
  // page downloads and decodes at once, which is what makes a phone stutter.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        const v = ref.current;
        if (!v) return;
        if (entry.isIntersecting) {
          // An autoplaying video is meant to be running whenever it is on
          // screen, so pick it back up after it was paused on the way past.
          if (autoplay) v.play().catch(() => {});
        } else {
          v.pause();
        }
      },
      { threshold: 0 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [autoplay]);

  const toggleMuted = (e: React.MouseEvent) => {
    e.stopPropagation();
    const next = !muted;
    setMuted(next);
    if (ref.current) ref.current.muted = next;
    // Unmuting is this player claiming the page's sound; muting hands it back.
    if (next) releaseAudio(yieldAudio);
    else claimAudio(yieldAudio);
  };

  const toggle = () => {
    const v = ref.current;
    if (!v) return;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  };

  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    const v = ref.current;
    if (!v || !v.duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = (e.clientX - rect.left) / rect.width;
    v.currentTime = v.duration * pct;
  };

  const fmt = (s: number) => {
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${sec.toString().padStart(2, "0")}`;
  };

  return (
    <div
      ref={containerRef}
      className="media-grid-video-box"
      style={{ position: "relative", width: "100%", margin: "0 auto" }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div className="media-grid-video-wrap" style={{ position: "relative" }}>
        <video
          ref={ref}
          playsInline
          loop={autoplay}
          autoPlay={autoplay}
          preload={autoplay ? "auto" : "metadata"}
          poster={poster ?? undefined}
          onPlay={() => {
            setPlaying(true);
            // An autoplaying video starts muted, so it is not taking the
            // audio by starting — it claims it only on unmute.
            if (!autoplay) claimAudio(yieldAudio);
          }}
          onPause={() => {
            setPlaying(false);
            if (!autoplay) releaseAudio(yieldAudio);
          }}
          onEnded={() => {
            setPlaying(false);
            setProgress(0);
            setCurrentTime(0);
            if (!autoplay) releaseAudio(yieldAudio);
          }}
          onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            setCurrentTime(v.currentTime);
            if (v.duration) setProgress((v.currentTime / v.duration) * 100);
          }}
          style={{ width: "100%", display: "block" }}
        />
      </div>

      {/* Play/pause overlay. Shown whenever the video is not actually
          playing — not merely whenever autoplay is off — because autoplay can
          be refused (iOS Low Power Mode blocks it even muted) and keying off
          the setting would leave those viewers with no visible way to start. */}
      <div
        onClick={toggle}
        style={{ position: "absolute", inset: 0, zIndex: 4, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
      >
        {!playing &&
          (playIconUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={playIconUrl}
              alt=""
              className="media-grid__play"
              style={{ width: "clamp(34px, 4.5%, 64px)", height: "auto", filter: "drop-shadow(0 1px 6px rgba(0, 0, 0, 0.55))" }}
            />
          ) : (
            <svg
              className="media-grid__play"
              viewBox="0 0 29 28"
              aria-hidden="true"
              focusable="false"
              style={{ width: "clamp(34px, 4.5%, 64px)", height: "auto", filter: "drop-shadow(0 1px 6px rgba(0, 0, 0, 0.55))" }}
            >
              <path d="M2 2 L27 14 L2 26 Z" fill="none" stroke="#fff" vectorEffect="non-scaling-stroke" strokeWidth="1.5" />
            </svg>
          ))}
      </div>

      {/* Mute control, shown only on autoplaying videos — they have no play
          button, so without this there is no way into the sound at all. */}
      {autoplay && (
        <button
          onClick={toggleMuted}
          className="media-grid__mute"
          style={{
            position: "absolute",
            top: "12px",
            left: "16px",
            zIndex: 6,
            background: "none",
            border: "none",
            padding: "0.25rem 0.5rem",
            cursor: "pointer",
            font: "inherit",
            fontSize: "1rem",
            lineHeight: 1,
            color: "#fff",
            textShadow: "0 1px 3px rgba(0, 0, 0, 0.9), 0 1px 12px rgba(0, 0, 0, 0.7)",
          }}
        >
          {muted ? "unmute" : "mute"}
        </button>
      )}

      {/* Controls bar — inside the video, above the play overlay, on hover only. */}
      <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, zIndex: 5, opacity: hovered ? 1 : 0, transition: "opacity 0.2s", padding: "0 34px 12px" }}>
        <div style={{ color: "#fff", fontSize: "0.75rem", fontFamily: "monospace", textShadow: "0 1px 4px rgba(0,0,0,0.8)", marginBottom: 6 }}>
          {fmt(currentTime)} / {fmt(duration)}
        </div>
        <div onClick={seek} style={{ height: 3, background: "rgba(255,255,255,0.4)", cursor: "pointer", borderRadius: 2 }}>
          <div style={{ height: "100%", width: `${progress}%`, background: "#fff", borderRadius: 2, transition: "width 0.1s linear" }} />
        </div>
      </div>
    </div>
  );
}
