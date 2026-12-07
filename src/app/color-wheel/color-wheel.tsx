"use client";

import Link from "next/link";
import { useRef, useState, type CSSProperties, type PointerEvent } from "react";

import { colorFromHex, colorFromHsl, colorFromRgb, colorTextColor, hueFromPoint, type Color, type Hsl, type Rgb } from "./color";
import styles from "./color-wheel.module.css";

function formatNumber(value: number, precision = 1): string {
  const factor = 10 ** precision;
  return String(Math.round(value * factor) / factor);
}

function NumberControl({ label, ariaLabel = label, value, max, unit, integer = false, precision = 1, onChange }: {
  label: string;
  ariaLabel?: string;
  value: number;
  max: number;
  unit?: string;
  integer?: boolean;
  precision?: number;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && draft !== "" && (
    !Number.isFinite(Number(draft)) || Number(draft) < 0 || Number(draft) > max || (integer && !Number.isInteger(Number(draft)))
  );
  return (
    <label className={styles.numberControl}>
      <span>{label}</span>
      <span className={styles.numberBox}>
        <input
          aria-label={ariaLabel}
          aria-invalid={invalid || undefined}
          autoComplete="off"
          type="number"
          min={0}
          max={max}
          step={integer ? 1 : "any"}
          value={draft ?? formatNumber(value, precision)}
          onChange={(event) => {
            const text = event.target.value;
            setDraft(text);
            const number = Number(text);
            if (text !== "" && Number.isFinite(number) && number >= 0 && number <= max && (!integer || Number.isInteger(number))) {
              onChange(number);
            }
          }}
          onBlur={() => setDraft(null)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === "Escape") event.currentTarget.blur();
          }}
        />
        {unit ? <span className={styles.unit} aria-hidden="true">{unit}</span> : null}
      </span>
    </label>
  );
}

export default function ColorWheel({ initialHex }: { initialHex: string }) {
  const [color, setColor] = useState<Color>(() => colorFromHex(initialHex)!);
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const [normalizedRgb, setNormalizedRgb] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [copying, setCopying] = useState(false);
  const [feedback, setFeedback] = useState<{ hex: string; message: string; fallback?: { value: string; label: string } } | null>(null);
  const dragPointer = useRef<number | null>(null);
  const { hsl, rgb, hex } = color;
  const selectedColor = `#${hex}`;
  const ink = colorTextColor(rgb);
  const hueRadians = hsl.h * Math.PI / 180;
  const invalidHex = hexDraft !== null && colorFromHex(hexDraft) === null;
  const currentFeedback = feedback?.hex === hex ? feedback : null;
  const rgbScale = normalizedRgb ? 255 : 1;

  function updateHsl(update: Partial<Hsl>) {
    setColor((current) => colorFromHsl({ ...current.hsl, ...update }));
  }

  function updateRgb(update: Partial<Rgb>) {
    setColor((current) => colorFromRgb({ ...current.rgb, ...update }, current.hsl.h));
  }

  function selectHue(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const hue = hueFromPoint(event.clientX - bounds.left - bounds.width / 2, event.clientY - bounds.top - bounds.height / 2);
    if (hue !== null) updateHsl({ h: hue });
  }

  async function copyHex() {
    setCopying(true);
    setFeedback(null);
    try {
      await navigator.clipboard.writeText(selectedColor);
      setFeedback({ hex, message: "Hex copied!" });
    } catch {
      setFeedback({
        hex,
        message: "Copy the hex code below.",
        fallback: { value: selectedColor, label: "Hex color to copy" },
      });
    } finally {
      setCopying(false);
    }
  }

  async function shareColor() {
    const url = new URL("/color-wheel", window.location.origin);
    url.searchParams.set("color", hex);
    const shareUrl = url.href;
    setSharing(true);
    setFeedback(null);
    try {
      if (navigator.share) {
        try {
          await navigator.share({ title: `#${hex} | artfunkel`, text: `Explore this color: #${hex}`, url: shareUrl });
          setFeedback({ hex, message: "Color shared." });
          return;
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") return;
        }
      }
      try {
        await navigator.clipboard.writeText(shareUrl);
        setFeedback({ hex, message: "Color link copied!" });
      } catch {
        setFeedback({
          hex,
          message: "Copy the link below to share this color.",
          fallback: { value: shareUrl, label: "Shareable color link" },
        });
      }
    } finally {
      setSharing(false);
    }
  }

  return (
    <main className={styles.page} style={{
      "--selected-color": selectedColor,
      "--selected-ink": ink,
      "--wheel-saturation": `${hsl.s}%`,
      "--wheel-lightness": `${hsl.l}%`,
    } as CSSProperties}>
      <header className={styles.header}>
        <Link className={`game-title ${styles.logo}`} href="/" aria-label="artfunkel home">artfunkel</Link>
        <Link className={`player-signup ${styles.signup}`} href="/play/login?mode=register">Sign up for free</Link>
      </header>

      <div className={styles.workspace}>
        <section className={styles.wheelSection} aria-labelledby="color-wheel-title">
          <h1 className="sr-only" id="color-wheel-title">Color wheel</h1>
          <div className={styles.wheel}>
            <div
              className={styles.hueRing}
              role="slider"
              tabIndex={0}
              aria-label="Hue wheel"
              aria-valuemin={0}
              aria-valuemax={360}
              aria-valuenow={Number(formatNumber(hsl.h))}
              aria-valuetext={`${formatNumber(hsl.h)} degrees`}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                dragPointer.current = event.pointerId;
                event.currentTarget.setPointerCapture(event.pointerId);
                event.currentTarget.focus();
                selectHue(event);
              }}
              onPointerMove={(event) => {
                if (dragPointer.current === event.pointerId) selectHue(event);
              }}
              onPointerUp={(event) => {
                dragPointer.current = null;
                if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
              }}
              onPointerCancel={() => { dragPointer.current = null; }}
              onLostPointerCapture={() => { dragPointer.current = null; }}
              onKeyDown={(event) => {
                const step = event.shiftKey ? 10 : 1;
                let hue: number;
                switch (event.key) {
                  case "ArrowRight":
                  case "ArrowUp": hue = hsl.h + step; break;
                  case "ArrowLeft":
                  case "ArrowDown": hue = hsl.h - step; break;
                  case "Home": hue = 0; break;
                  case "End": hue = 359; break;
                  default: return;
                }
                event.preventDefault();
                updateHsl({ h: hue });
              }}
            >
              <span
                className={styles.marker}
                aria-hidden="true"
                style={{
                  left: `calc(50% + var(--marker-radius) * ${Math.sin(hueRadians)})`,
                  top: `calc(50% - var(--marker-radius) * ${Math.cos(hueRadians)})`,
                  background: selectedColor,
                }}
              />
            </div>

            <div className={styles.wheelCenter}>
              <section className={styles.controls} aria-label="Color controls">
                <div className={styles.sliders}>
                  <label className={styles.rangeControl}>
                    <span className={styles.rangeLabel}><span>Saturation</span><span>{formatNumber(hsl.s)}%</span></span>
                    <input
                      aria-label="Saturation"
                      autoComplete="off"
                      type="range"
                      min={0}
                      max={100}
                      step={0.1}
                      value={hsl.s}
                      style={{ background: `linear-gradient(to right, hsl(${hsl.h} 0% ${hsl.l}%), hsl(${hsl.h} 100% ${hsl.l}%))` }}
                      onChange={(event) => updateHsl({ s: Number(event.target.value) })}
                    />
                  </label>
                  <label className={styles.rangeControl}>
                    <span className={styles.rangeLabel}><span>Lightness</span><span>{formatNumber(hsl.l)}%</span></span>
                    <input
                      aria-label="Lightness"
                      autoComplete="off"
                      type="range"
                      min={0}
                      max={100}
                      step={0.1}
                      value={hsl.l}
                      style={{ background: `linear-gradient(to right, #000, hsl(${hsl.h} ${hsl.s}% 50%), #fff)` }}
                      onChange={(event) => updateHsl({ l: Number(event.target.value) })}
                    />
                  </label>
                </div>

                <fieldset className={styles.fieldset}>
                  <legend>HSL</legend>
                  <div className={styles.numberGrid}>
                    <NumberControl label="Hue" value={hsl.h} max={360} unit="deg" onChange={(h) => updateHsl({ h })} />
                    <NumberControl label="Saturation" ariaLabel="HSL saturation" value={hsl.s} max={100} unit="%" onChange={(s) => updateHsl({ s })} />
                    <NumberControl label="Lightness" ariaLabel="HSL lightness" value={hsl.l} max={100} unit="%" onChange={(l) => updateHsl({ l })} />
                  </div>
                </fieldset>
                <fieldset className={styles.fieldset}>
                  <legend className={styles.rgbLegend}>
                    <span>RGB</span>
                    <label className={styles.rgbMode}>
                      <input
                        aria-label="Use RGB values from 0 to 1"
                        type="checkbox"
                        autoComplete="off"
                        checked={normalizedRgb}
                        onChange={(event) => setNormalizedRgb(event.target.checked)}
                      />
                      0-1
                    </label>
                  </legend>
                  <div className={styles.numberGrid} key={normalizedRgb ? "normalized" : "integer"}>
                    {([["Red", "r"], ["Green", "g"], ["Blue", "b"]] as const).map(([label, channel]) => (
                      <NumberControl
                        key={channel}
                        label={label}
                        value={rgb[channel] / rgbScale}
                        max={normalizedRgb ? 1 : 255}
                        integer={!normalizedRgb}
                        precision={normalizedRgb ? 4 : 1}
                        onChange={(value) => updateRgb({ [channel]: value * rgbScale })}
                      />
                    ))}
                  </div>
                </fieldset>
                <label className={styles.hexControl}>
                  <span>HEX {invalidHex ? <span id="hex-error" className={styles.hexError}>Invalid hex color.</span> : null}</span>
                  <span className={styles.hexBox}>
                    <span aria-hidden="true">#</span>
                    <input
                      aria-label="Hex color"
                      aria-invalid={invalidHex || undefined}
                      aria-describedby={invalidHex ? "hex-error" : undefined}
                      type="text"
                      autoCapitalize="characters"
                      autoComplete="off"
                      spellCheck={false}
                      value={hexDraft ?? hex}
                      onChange={(event) => {
                        const text = event.target.value;
                        setHexDraft(text);
                        const next = colorFromHex(text, hsl.h);
                        if (next) setColor(next);
                      }}
                      onBlur={() => setHexDraft(null)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === "Escape") event.currentTarget.blur();
                      }}
                    />
                    <span className={styles.hexSwatch} aria-hidden="true" />
                  </span>
                </label>
              </section>
            </div>
          </div>
        </section>

        <section className={styles.previewSection} aria-label="Selected color preview">
          <div className={styles.preview}>
            <div className={styles.previewActions}>
              <span className={styles.previewHex}>#{hex}</span>
              <button
                className={styles.share}
                type="button"
                aria-label={copying ? "Copying hex color" : "Copy hex color"}
                title="Copy hex color"
                disabled={copying || sharing}
                onClick={() => void copyHex()}
              >
                <i aria-hidden="true" className="fa fa-copy" />
              </button>
              <button
                className={styles.share}
                type="button"
                aria-label={sharing ? "Sharing color" : "Share this color"}
                title="Share this color"
                disabled={sharing || copying}
                onClick={() => void shareColor()}
              >
                <i aria-hidden="true" className="fa fa-link" />
              </button>
            </div>
            <div className={currentFeedback ? styles.shareFeedback : undefined}>
              <p role="status" aria-live="polite">{currentFeedback?.message ?? ""}</p>
              {currentFeedback?.fallback ? (
                <input
                  aria-label={currentFeedback.fallback.label}
                  className={styles.shareUrl}
                  value={currentFeedback.fallback.value}
                  readOnly
                  onFocus={(event) => event.currentTarget.select()}
                  onClick={(event) => event.currentTarget.select()}
                />
              ) : null}
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
