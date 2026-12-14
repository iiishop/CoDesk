import { menuLayer, dismissOnEscape } from "../components/overlay";
import { useState, type CSSProperties } from "react";
import { hexToHsl, hslToHex } from "./geometry";

export interface HighlighterPenSlot {
  id: string;
  label: string;
  defaultColor: string;
}

export const HIGHLIGHTER_DEFAULT_PENS: readonly HighlighterPenSlot[] = [
  { id: "yellow", label: "柔光黄", defaultColor: "#FFE066" },
  { id: "pink", label: "浅桃粉", defaultColor: "#FFA8C5" },
  { id: "green", label: "清荷绿", defaultColor: "#8CE9B8" },
  { id: "blue", label: "天空蓝", defaultColor: "#91C8FF" },
];

export const HIGHLIGHTER_WIDTHS = [
  { value: 14, dotPx: 6, label: "细荧光笔" },
  { value: 22, dotPx: 9, label: "中荧光笔" },
  { value: 32, dotPx: 13, label: "宽荧光笔" },
] as const;

interface HighlighterTrayProps {
  activePenId: string;
  penColors: Record<string, string>;
  width: number;
  onSelectPen: (penId: string) => void;
  onChangePenColor: (penId: string, hex: string) => void;
  onResetPenColor: (penId: string) => void;
  onChangeWidth: (width: number) => void;
}

function ChiselMarkerSvg({ id, color }: { id: string; color: string }) {
  const gradId = `cd-hl-barrel-${id}`;
  return (
    <svg
      width="26"
      height="60"
      viewBox="0 0 26 60"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="4" y1="0" x2="22" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E8EDF8" />
          <stop offset="42%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#DFE6F5" />
        </linearGradient>
      </defs>
      {/* Chisel felt tip */}
      <path
        d="M8.5 10.5 L17.5 3.5 L17.5 13.5 L8.5 13.5 Z"
        fill={color}
        stroke="rgba(40,51,84,0.16)"
        strokeWidth="0.9"
        strokeLinejoin="round"
      />
      {/* Neck collar */}
      <rect
        x="6.5"
        y="13.5"
        width="13"
        height="5.5"
        rx="2"
        fill="#E3E9F7"
        stroke="rgba(40,51,84,0.14)"
        strokeWidth="0.9"
      />
      {/* Color ring band */}
      <rect
        x="5"
        y="19"
        width="16"
        height="4.5"
        rx="1.5"
        fill={color}
        stroke="rgba(40,51,84,0.14)"
        strokeWidth="0.8"
      />
      {/* Frosted cylindrical barrel extending firmly to tray bottom */}
      <rect
        x="4"
        y="23.5"
        width="18"
        height="36.5"
        rx="4"
        fill={`url(#${gradId})`}
        stroke="rgba(40,51,84,0.18)"
        strokeWidth="1.1"
      />
      <rect x="7" y="27" width="3.5" height="30" rx="1.75" fill="#FFFFFF" opacity="0.88" />
    </svg>
  );
}

export function HighlighterTray({
  activePenId,
  penColors,
  width,
  onSelectPen,
  onChangePenColor,
  onResetPenColor,
  onChangeWidth,
}: HighlighterTrayProps) {
  const [hslOpen, setHslOpen] = useState(false);
  const currentHex = penColors[activePenId] ?? "#FFE066";
  const hsl = hexToHsl(currentHex);
  const clampedS = Math.min(100, Math.max(35, hsl.s));
  const clampedL = Math.min(88, Math.max(58, hsl.l));

  return (
    <div className="cd-canvas-subbar-anchor">
      {hslOpen && (
        <div
          ref={menuLayer} onKeyDown={dismissOnEscape(() => setHslOpen(false))}
          className="cd-hl-hsl-popover"
          role="dialog"
          aria-label="自定义荧光笔颜色"
        >
          <div className="cd-hl-hsl-head">
            <span>自定义荧光笔颜色</span>
            <button
              type="button"
              className="cd-hl-reset-btn"
              onClick={() => onResetPenColor(activePenId)}
            >
              恢复默认色
            </button>
          </div>

          <label className="cd-hl-slider-row">
            <span className="cd-hl-slider-label">
              <span>色相</span>
              <span>{hsl.h}°</span>
            </span>
            <input
              type="range"
              min={0}
              max={360}
              value={hsl.h}
              aria-label="荧光笔色相"
              className="cd-hl-slider"
              style={{
                background:
                  "linear-gradient(to right, #FF8080, #FFE066, #8CE9B8, #91C8FF, #C5A3FF, #FFA8C5, #FF8080)",
              }}
              onChange={(e) =>
                onChangePenColor(
                  activePenId,
                  hslToHex(Number(e.target.value), clampedS, clampedL),
                )
              }
            />
          </label>

          <label className="cd-hl-slider-row">
            <span className="cd-hl-slider-label">
              <span>饱和度</span>
              <span>{clampedS}%</span>
            </span>
            <input
              type="range"
              min={35}
              max={100}
              value={clampedS}
              aria-label="荧光笔饱和度"
              className="cd-hl-slider"
              style={{
                background: `linear-gradient(to right, ${hslToHex(hsl.h, 35, clampedL)}, ${hslToHex(hsl.h, 100, clampedL)})`,
              }}
              onChange={(e) =>
                onChangePenColor(
                  activePenId,
                  hslToHex(hsl.h, Number(e.target.value), clampedL),
                )
              }
            />
          </label>

          <label className="cd-hl-slider-row">
            <span className="cd-hl-slider-label">
              <span>亮度</span>
              <span>{clampedL}%</span>
            </span>
            <input
              type="range"
              min={58}
              max={88}
              value={clampedL}
              aria-label="荧光笔亮度"
              className="cd-hl-slider"
              style={{
                background: `linear-gradient(to right, ${hslToHex(hsl.h, clampedS, 58)}, ${hslToHex(hsl.h, clampedS, 88)})`,
              }}
              onChange={(e) =>
                onChangePenColor(
                  activePenId,
                  hslToHex(hsl.h, clampedS, Number(e.target.value)),
                )
              }
            />
          </label>
        </div>
      )}

      <div className="cd-hl-tray" role="toolbar" aria-label="荧光笔笔托">
        <div className="cd-hl-pens">
          {HIGHLIGHTER_DEFAULT_PENS.map((pen) => {
            const color = penColors[pen.id] ?? pen.defaultColor;
            const active = activePenId === pen.id;
            return (
              <button
                key={pen.id}
                type="button"
                className="cd-hl-pen-btn"
                aria-label={`${pen.label}荧光笔`}
                aria-pressed={active}
                title={pen.label}
                style={{ "--pen-color": color } as CSSProperties}
                onClick={() => onSelectPen(pen.id)}
              >
                <ChiselMarkerSvg id={pen.id} color={color} />
              </button>
            );
          })}
        </div>

        <div className="cd-hl-controls">
          {HIGHLIGHTER_WIDTHS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className="cd-hl-width-btn"
              aria-label={opt.label}
              aria-pressed={width === opt.value}
              title={opt.label}
              onClick={() => onChangeWidth(opt.value)}
            >
              <span
                style={{
                  width: opt.dotPx,
                  height: opt.dotPx,
                  borderRadius: "50%",
                  background: "var(--cd-text)",
                }}
              />
            </button>
          ))}

          <button
            type="button"
            className="cd-hl-custom-btn"
            aria-label="自定义荧光笔颜色"
            aria-expanded={hslOpen}
            title="自定义荧光笔颜色"
            onClick={() => setHslOpen((v) => !v)}
          >
            <span className="cd-hl-custom-ring">
              <span
                className="cd-hl-custom-core"
                style={{ background: currentHex }}
              />
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
