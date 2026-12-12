import { useEffect, useRef } from "react";
import { StopIcon } from "./Icons";

interface ThinkingPixelPillProps {
  label: string;
  onAbort?: () => void;
}

/**
 * KitesMotion #20: 5x5 pixel grid Thinking indicator (19x19px canvas, #FFB340 glow, 0.85 trail decay).
 * Degrades to static lit center pixels under prefers-reduced-motion: reduce.
 */
export function ThinkingPixelPill({ label, onAbort }: ThinkingPixelPillProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return;

    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const grid = 5;
    const cell = 3;
    const gap = 1;
    const intensity = Array.from({ length: grid * grid }, () => 0);

    const drawGrid = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (let r = 0; r < grid; r++) {
        for (let c = 0; c < grid; c++) {
          const val = intensity[r * grid + c];
          const x = c * (cell + gap);
          const y = r * (cell + gap);
          ctx.fillStyle =
            val > 0.08
              ? `rgba(255, 179, 64, ${Math.min(1, val)})`
              : "rgba(242, 245, 255, 0.16)";
          ctx.fillRect(x, y, cell, cell);
        }
      }
    };

    if (reduceMotion) {
      intensity[12] = 1;
      intensity[7] = 0.55;
      intensity[11] = 0.55;
      intensity[13] = 0.55;
      intensity[17] = 0.55;
      drawGrid();
      return;
    }

    let rafId = 0;
    let tick = 0;

    const renderFrame = () => {
      tick += 0.14;
      for (let r = 0; r < grid; r++) {
        for (let c = 0; c < grid; c++) {
          const idx = r * grid + c;
          intensity[idx] *= 0.85;
          const dist = Math.hypot(r - 2, c - 2);
          const wave = Math.sin(tick - dist * 1.15);
          if (wave > 0.55) {
            intensity[idx] = Math.max(intensity[idx], wave);
          }
        }
      }
      drawGrid();
      rafId = window.requestAnimationFrame(renderFrame);
    };

    rafId = window.requestAnimationFrame(renderFrame);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  return (
    <div className="cd-thinking-pill" role="status" aria-live="polite">
      <canvas
        ref={canvasRef}
        width={19}
        height={19}
        aria-hidden="true"
        style={{ width: 19, height: 19, flexShrink: 0 }}
      />
      <span>{label}</span>
      {onAbort && (
        <button
          type="button"
          className="cd-thinking-stop"
          aria-label="停止生成"
          title="停止生成"
          onClick={onAbort}
        >
          <StopIcon size={11} />
        </button>
      )}
    </div>
  );
}
