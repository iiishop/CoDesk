import getStroke from "perfect-freehand";
import type { CanvasClient, CanvasElement, Point } from "../services/canvasClient";
import {
  getStrokeWorldPoints,
  resolveShapeStyle,
  type Camera,
} from "./geometry";
import type { CanvasImageCache } from "./imageCache";

export interface DraftStrokeData {
  kind: "pen" | "highlighter";
  color: string;
  width: number;
  points: Point[];
}

export interface RenderOptions {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  dpr: number;
  camera: Camera;
  canvasId: string;
  receipt?: boolean;
  elements: readonly CanvasElement[];
  imageCache: CanvasImageCache;
  canvasClient: CanvasClient;
  activeDropLaneId?: string | null;
  erasingStrokeIds?: ReadonlySet<string>;
  fadingStrokeOpacities?: ReadonlyMap<string, number>;
  draftStroke?: DraftStrokeData | null;
}

/**
 * Dedicated partial-redraw pass for the active in-progress stroke on its own
 * overlay canvas, avoiding full-scene redraws on every pointermove.
 */
export function renderDraftStrokeOverlay(opts: {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  dpr: number;
  camera: Camera;
  draftStroke: DraftStrokeData | null;
}): void {
  const { ctx, width, height, dpr, camera, draftStroke } = opts;
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (draftStroke && draftStroke.points.length > 0) {
    ctx.translate(camera.panX, camera.panY);
    ctx.scale(camera.zoom, camera.zoom);
    const isHl = draftStroke.kind === "highlighter";
    ctx.globalAlpha = isHl ? 0.92 : 1;
    ctx.fillStyle = draftStroke.color;
    drawFreehandPolygon(ctx, draftStroke.points, draftStroke.width, isHl);
  }
  ctx.restore();
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number,
  maxLines: number,
  align: CanvasTextAlign = "center",
  valign: "middle" | "top" = "middle",
): void {
  if (!text) return;
  const paragraphs = text.split("\n");
  const lines: string[] = [];
  for (const para of paragraphs) {
    let current = "";
    for (const ch of para) {
      const next = current + ch;
      if (ctx.measureText(next).width > maxWidth && current.length > 0) {
        lines.push(current);
        current = ch;
        if (lines.length >= maxLines) break;
      } else {
        current = next;
      }
    }
    if (lines.length < maxLines && current) {
      lines.push(current);
    }
    if (lines.length >= maxLines) break;
  }
  ctx.textAlign = align;
  ctx.textBaseline = valign === "top" ? "top" : "middle";
  const totalH = lines.length * lineHeight;
  const startY =
    valign === "top" ? y : y - totalH / 2 + lineHeight / 2;
  for (let i = 0; i < lines.length; i += 1) {
    ctx.fillText(lines[i], x, startY + i * lineHeight, maxWidth);
  }
}

function drawFreehandPolygon(
  ctx: CanvasRenderingContext2D,
  points: readonly Point[],
  width: number,
  isHighlighter: boolean,
): void {
  if (points.length === 0) return;
  const input = points.map((p) => [p.x, p.y, p.pressure ?? 0.5]);
  const outline = getStroke(input, {
    size: width,
    thinning: isHighlighter ? 0.12 : 0.45,
    smoothing: 0.55,
    streamline: 0.48,
    simulatePressure: !points.some((p) => p.pressure !== undefined),
  });
  if (outline.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < outline.length; i += 1) {
    const prev = outline[i - 1];
    const curr = outline[i];
    ctx.quadraticCurveTo(
      prev[0],
      prev[1],
      (prev[0] + curr[0]) / 2,
      (prev[1] + curr[1]) / 2,
    );
  }
  ctx.closePath();
  ctx.fill();
}

function drawDotGrid(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  camera: Camera,
): void {
  let spacing = 24;
  while (spacing * camera.zoom < 14) spacing *= 2;
  const startX = Math.floor(-camera.panX / camera.zoom / spacing) * spacing;
  const endX = Math.ceil((width - camera.panX) / camera.zoom / spacing) * spacing;
  const startY = Math.floor(-camera.panY / camera.zoom / spacing) * spacing;
  const endY = Math.ceil((height - camera.panY) / camera.zoom / spacing) * spacing;

  ctx.fillStyle = "rgba(40, 51, 84, 0.14)";
  const radius = Math.max(1, 1.15 / Math.sqrt(camera.zoom));
  for (let wx = startX; wx <= endX; wx += spacing) {
    const sx = wx * camera.zoom + camera.panX;
    for (let wy = startY; wy <= endY; wy += spacing) {
      const sy = wy * camera.zoom + camera.panY;
      ctx.fillRect(sx - radius * 0.5, sy - radius * 0.5, radius, radius);
    }
  }
}

export function renderCanvasScene(opts: RenderOptions): void {
  const {
    ctx,
    width,
    height,
    dpr,
    camera,
    canvasId,
    elements,
    imageCache,
    canvasClient,
    activeDropLaneId,
    erasingStrokeIds,
    fadingStrokeOpacities,
    draftStroke,
  } = opts;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#F8FAFF";
  ctx.fillRect(0, 0, width, height);

  drawDotGrid(ctx, width, height, camera);

  // World-space transform
  ctx.translate(camera.panX, camera.panY);
  ctx.scale(camera.zoom, camera.zoom);

  const viewMinX = -camera.panX / camera.zoom - 120;
  const viewMinY = -camera.panY / camera.zoom - 120;
  const viewMaxX = (width - camera.panX) / camera.zoom + 120;
  const viewMaxY = (height - camera.panY) / camera.zoom + 120;

  const byId = new Map<string, CanvasElement>();
  for (const el of elements) byId.set(el.id, el);

  const nonStrokes: CanvasElement[] = [];
  const strokes: CanvasElement[] = [];
  for (const el of elements) {
    if (el.kind === "edge") continue;
    if (el.kind === "pen" || el.kind === "highlighter") {
      strokes.push(el);
    } else {
      nonStrokes.push(el);
    }
  }

  // Pass 1: Base elements (lanes, frames, images, shapes, notes, text)
  for (const el of nonStrokes) {
    const b = el.bounds;
    if (
      b.x + b.w < viewMinX ||
      b.x > viewMaxX ||
      b.y + b.h < viewMinY ||
      b.y > viewMaxY
    ) {
      continue;
    }

    if (el.kind === "shape" && (el.stencilId === "lane" || el.stencilId === "group")) {
      const isDropTarget = activeDropLaneId === el.id;
      ctx.save();
      drawRoundedRectPath(ctx, b.x, b.y, b.w, b.h, 16);
      ctx.fillStyle = isDropTarget
        ? "rgba(58, 99, 230, 0.09)"
        : "rgba(244, 247, 255, 0.72)";
      ctx.fill();
      ctx.strokeStyle = isDropTarget
        ? "rgba(58, 99, 230, 0.65)"
        : "rgba(58, 99, 230, 0.24)";
      ctx.lineWidth = isDropTarget ? 2 : 1.5;
      if (el.stencilId === "group") ctx.setLineDash([6, 4]);
      ctx.stroke();
      ctx.setLineDash([]);

      const compact = opts.receipt && el.stencilId === "group";
      const fontSize = compact ? Math.max(13, 12.4 / camera.zoom) : 13;
      const headerH = Math.min(Math.max(36, fontSize * 1.5), b.h);
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(b.x, b.y, b.w, headerH, [16, 16, 0, 0]);
      ctx.fillStyle = "rgba(58, 99, 230, 0.07)";
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(b.x + 1, b.y + headerH);
      ctx.lineTo(b.x + b.w - 1, b.y + headerH);
      ctx.strokeStyle = "rgba(40, 51, 84, 0.08)";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = "#283354";
      ctx.font =
        `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(el.label || "业务泳道", b.x + 14, b.y + headerH / 2, b.w - 28);
      ctx.restore();
      continue;
    }

    if (el.kind === "image") {
      if (el.missing || el.hidden) continue; // Placeholder rendered in DOM overlay
      const wantOrig = camera.zoom >= 1.25 || b.w * camera.zoom > 512;
      const hash = el.hash ?? "";
      const cached = imageCache.peek(canvasId, el.id, hash, wantOrig);
      if (!cached) {
        void imageCache.request(canvasClient, canvasId, el.id, hash, false);
      } else if (wantOrig && !cached.original) {
        void imageCache.request(canvasClient, canvasId, el.id, hash, true);
      }

      ctx.save();
      drawRoundedRectPath(ctx, b.x, b.y, b.w, b.h, 12);
      ctx.fillStyle = "#FFFFFF";
      ctx.fill();
      if (cached?.image && cached.image.naturalWidth > 0) {
        ctx.save();
        drawRoundedRectPath(ctx, b.x, b.y, b.w, b.h, 12);
        ctx.clip();
        ctx.drawImage(cached.image, b.x, b.y, b.w, b.h);
        ctx.restore();
      } else {
        ctx.fillStyle = "#EEF4FF";
        ctx.fill();
        ctx.fillStyle = "#6E7DA6";
        ctx.font = '500 12px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("加载图片…", b.x + b.w / 2, b.y + b.h / 2);
      }
      // Subtle 1px inner border so white screenshots don't blend into light canvas
      drawRoundedRectPath(ctx, b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1, 12);
      ctx.strokeStyle = "rgba(0, 0, 0, 0.10)";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
      continue;
    }

    if (el.kind === "frame") {
      ctx.save();
      drawRoundedRectPath(ctx, b.x, b.y, b.w, b.h, 16);
      ctx.fillStyle = "#FFFFFF";
      ctx.fill();
      ctx.strokeStyle = "rgba(40, 51, 84, 0.10)";
      ctx.lineWidth = 1;
      ctx.stroke();

      const bodyY = b.y + 36;
      const bodyH = Math.max(0, b.h - 36);
      if (el.hidden) {
        ctx.fillStyle = "#FFF0F4";
        ctx.fillRect(b.x + 1, bodyY, b.w - 2, bodyH - 1);
        ctx.fillStyle = "#C43B5C";
        ctx.font = '500 13px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("原页面已移除或暂无访问权限", b.x + b.w / 2, bodyY + bodyH / 2);
      } else if (el.frame?.mode === "snapshot" && el.hash && !el.missing) {
        const wantOrig = camera.zoom >= 1.25 || b.w * camera.zoom > 512;
        const cached = imageCache.peek(canvasId, el.id, el.hash, wantOrig);
        if (!cached) {
          void imageCache.request(canvasClient, canvasId, el.id, el.hash, false);
        } else if (wantOrig && !cached.original) {
          void imageCache.request(canvasClient, canvasId, el.id, el.hash, true);
        }
        if (cached?.image && cached.image.naturalWidth > 0) {
          ctx.save();
          ctx.beginPath();
          ctx.roundRect(b.x + 1, bodyY, b.w - 2, bodyH - 1, [0, 0, 15, 15]);
          ctx.clip();
          ctx.drawImage(cached.image, b.x + 1, bodyY, b.w - 2, bodyH - 1);
          ctx.restore();
        }
      } else if (el.frame?.hits) {
        // Render crisp live-projection hit sections inside the frame body
        const scaleX = b.w / Math.max(1, el.frame.viewport.w);
        const scaleY = bodyH / Math.max(1, el.frame.viewport.h);
        for (const hit of el.frame.hits) {
          const hx = b.x + hit.localBounds.x * scaleX;
          const hy = bodyY + hit.localBounds.y * scaleY;
          const hw = hit.localBounds.w * scaleX;
          const hh = hit.localBounds.h * scaleY;
          drawRoundedRectPath(ctx, hx, hy, hw, hh, 8);
          ctx.fillStyle =
            hit.role === "heading"
              ? "#F4F7FF"
              : hit.role === "badge"
                ? "#EEF4FF"
                : "#FAFBFF";
          ctx.fill();
          ctx.strokeStyle = "rgba(40, 51, 84, 0.07)";
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.fillStyle =
            hit.role === "heading"
              ? "#283354"
              : hit.role === "badge"
                ? "#3A63E6"
                : "#59678E";
          ctx.font =
            hit.role === "heading"
              ? '600 13.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
              : '400 12.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
          drawWrappedText(
            ctx,
            hit.excerpt,
            hx + 10,
            hy + hh / 2,
            Math.max(20, hw - 20),
            17,
            Math.max(1, Math.floor(hh / 18)),
            "left",
          );
        }
      }
      ctx.restore();
      continue;
    }

    if (el.kind === "note") {
      const style = resolveShapeStyle(el.token || "amber");
      ctx.save();
      drawRoundedRectPath(ctx, b.x, b.y, b.w, b.h, 14);
      ctx.fillStyle = style.fill;
      ctx.fill();
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = "#283354";
      ctx.font =
        '500 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      drawWrappedText(
        ctx,
        el.label || "便签",
        b.x + 14,
        b.y + 16,
        Math.max(20, b.w - 28),
        20,
        Math.max(2, Math.floor((b.h - 28) / 20)),
        "left",
        "top",
      );
      ctx.restore();
      continue;
    }

    // Keep receipt labels legible in screen pixels without moving hit boxes
    // or changing any persisted element. Each caption owns its node's column.
    const compact = opts.receipt && camera.zoom < 0.95;
    if (el.kind === "text") {
      const inset = compact ? 9 / camera.zoom : 8;
      ctx.save();
      ctx.fillStyle = "#283354";
      ctx.font =
        `600 ${compact ? 14 / camera.zoom : 15}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
      drawWrappedText(
        ctx,
        el.label || "文字标注",
        b.x + inset,
        b.y + b.h / 2,
        Math.max(20, b.w - 2 * inset),
        compact ? 16 / camera.zoom : 22,
        6,
        "left",
      );
      ctx.restore();
      continue;
    }

    if (el.kind === "shape") {
      const style = resolveShapeStyle(el.token || "white");
      ctx.save();
      ctx.fillStyle = style.fill;
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = 1.5;

      if (el.stencilId === "diamond") {
        ctx.beginPath();
        ctx.moveTo(b.x + b.w / 2, b.y);
        ctx.lineTo(b.x + b.w, b.y + b.h / 2);
        ctx.lineTo(b.x + b.w / 2, b.y + b.h);
        ctx.lineTo(b.x, b.y + b.h / 2);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (el.stencilId === "step") {
        drawRoundedRectPath(ctx, b.x, b.y, b.w, b.h, b.h / 2);
        ctx.fill();
        ctx.stroke();
      } else if (el.stencilId === "database") {
        drawRoundedRectPath(ctx, b.x, b.y, b.w, b.h, 12);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(b.x + b.w / 2, b.y + 14, b.w / 2 - 2, 9, 0, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        const radius =
          el.stencilId === "rounded" ||
          el.stencilId === "role" ||
          el.stencilId === "team" ||
          el.stencilId === "document"
            ? 14
            : 8;
        drawRoundedRectPath(ctx, b.x, b.y, b.w, b.h, radius);
        ctx.fill();
        ctx.stroke();
      }

      ctx.fillStyle = "#283354";
      ctx.font =
        `540 ${compact ? 12.4 / camera.zoom : 13.5}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
      const labelWidth = compact ? b.w - 4 / camera.zoom : Math.max(24, b.w - 28);
      const below = compact && ctx.measureText(el.label || "").width > labelWidth;
      const roleBelow = compact && !below && !!el.role && b.h * camera.zoom < 32;
      const label = el.role && !roleBelow ? [el.label, el.role].join("\n") : el.label || "";
      drawWrappedText(
        ctx,
        label,
        b.x + b.w / 2,
        below ? b.y + b.h + 4 / camera.zoom : b.y + b.h / 2,
        Math.max(1, below ? b.w + 6 / camera.zoom : labelWidth),
        compact ? 16 / camera.zoom : 19,
        below ? 4 : el.stencilId === "diamond" ? 2 : 3,
        "center",
        below ? "top" : "middle",
      );
      if (roleBelow && el.role) {
        drawWrappedText(ctx, el.role, b.x + b.w / 2, b.y + b.h + 4 / camera.zoom,
          Math.max(1, labelWidth), 16 / camera.zoom, 3, "center", "top");
      }
      ctx.restore();
    }
  }

  // Pass 2: Pen & Highlighter Strokes (Highlighter uses multiply on base composite!)
  for (const el of strokes) {
    const pts = getStrokeWorldPoints(el, byId);
    if (pts.length === 0) continue;
    const isHl = el.kind === "highlighter";
    const fading = fadingStrokeOpacities?.get(el.id);
    const erasing = erasingStrokeIds?.has(el.id);

    ctx.save();
    if (isHl) {
      ctx.globalCompositeOperation = "multiply";
      ctx.globalAlpha = fading !== undefined ? fading : erasing ? 0.32 : 0.92;
      ctx.fillStyle = el.token || "#FFE066";
    } else {
      ctx.globalAlpha = fading !== undefined ? fading : erasing ? 0.32 : 1;
      ctx.fillStyle = el.token || "#283354";
    }
    drawFreehandPolygon(ctx, pts, el.stroke?.width ?? (isHl ? 22 : 4), isHl);
    ctx.restore();
  }

  // Pass 3: Active in-progress draft stroke
  if (draftStroke && draftStroke.points.length > 0) {
    const isHl = draftStroke.kind === "highlighter";
    ctx.save();
    if (isHl) {
      ctx.globalCompositeOperation = "multiply";
      ctx.globalAlpha = 0.92;
    }
    ctx.fillStyle = draftStroke.color;
    drawFreehandPolygon(ctx, draftStroke.points, draftStroke.width, isHl);
    ctx.restore();
  }

  ctx.restore();
}
