import type {
  Box,
  CanvasElement,
  End,
  Point,
  Port,
} from "../services/canvasClient";

export interface Camera {
  panX: number;
  panY: number;
  zoom: number;
}

export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 4.0;

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function worldToScreen(cam: Camera, pt: Point): Point {
  return {
    x: pt.x * cam.zoom + cam.panX,
    y: pt.y * cam.zoom + cam.panY,
  };
}

export function screenToWorld(cam: Camera, pt: Point): Point {
  return {
    x: (pt.x - cam.panX) / cam.zoom,
    y: (pt.y - cam.panY) / cam.zoom,
  };
}

/**
 * Zooms camera while keeping the world coordinate under `screenAnchor` strictly stationary.
 */
export function zoomAtScreenPoint(
  cam: Camera,
  screenAnchor: Point,
  nextZoomRaw: number,
): Camera {
  const nextZoom = clampZoom(nextZoomRaw);
  const worldAnchor = screenToWorld(cam, screenAnchor);
  return {
    zoom: nextZoom,
    panX: screenAnchor.x - worldAnchor.x * nextZoom,
    panY: screenAnchor.y - worldAnchor.y * nextZoom,
  };
}

export function defaultFourPorts(): Port[] {
  return [
    { id: "top", x: 0.5, y: 0, direction: "top" },
    { id: "right", x: 1, y: 0.5, direction: "right" },
    { id: "bottom", x: 0.5, y: 1, direction: "bottom" },
    { id: "left", x: 0, y: 0.5, direction: "left" },
  ];
}

export function resolvePortWorld(node: CanvasElement, port: Port): Point {
  return {
    x: node.bounds.x + node.bounds.w * port.x,
    y: node.bounds.y + node.bounds.h * port.y,
  };
}

export function resolveEndWorld(
  end: End,
  elementsById: Map<string, CanvasElement>,
): { point: Point; direction?: string; attached: boolean } {
  if (end.nodeId && end.portId) {
    const node = elementsById.get(end.nodeId);
    const port = node?.ports?.find((p) => p.id === end.portId);
    if (node && port) {
      return {
        point: resolvePortWorld(node, port),
        direction: port.direction,
        attached: true,
      };
    }
  }
  return { point: { x: end.x, y: end.y }, attached: false };
}

export interface StencilDef {
  id: string;
  kind: "shape" | "note";
  stencilId?: string;
  label: string;
  defaultLabel: string;
  category: "office" | "tech";
  group: "flow" | "people" | "tech";
  w: number;
  h: number;
  defaultToken: string;
}

export const STENCIL_DEFS: readonly StencilDef[] = [
  {
    id: "rect",
    kind: "shape",
    stencilId: "rect",
    label: "矩形框",
    defaultLabel: "步骤",
    category: "office",
    group: "flow",
    w: 168,
    h: 72,
    defaultToken: "white",
  },
  {
    id: "rounded",
    kind: "shape",
    stencilId: "rounded",
    label: "圆角步骤",
    defaultLabel: "处理环节",
    category: "office",
    group: "flow",
    w: 168,
    h: 72,
    defaultToken: "blue",
  },
  {
    id: "diamond",
    kind: "shape",
    stencilId: "diamond",
    label: "决策菱形",
    defaultLabel: "是否通过？",
    category: "office",
    group: "flow",
    w: 136,
    h: 96,
    defaultToken: "amber",
  },
  {
    id: "step",
    kind: "shape",
    stencilId: "step",
    label: "起止胶囊",
    defaultLabel: "开始 / 结束",
    category: "office",
    group: "flow",
    w: 168,
    h: 64,
    defaultToken: "green",
  },
  {
    id: "lane",
    kind: "shape",
    stencilId: "lane",
    label: "分组泳道",
    defaultLabel: "业务泳道",
    category: "office",
    group: "flow",
    w: 380,
    h: 240,
    defaultToken: "lane",
  },
  {
    id: "role",
    kind: "shape",
    stencilId: "role",
    label: "人物角色",
    defaultLabel: "负责人",
    category: "office",
    group: "people",
    w: 168,
    h: 76,
    defaultToken: "white",
  },
  {
    id: "team",
    kind: "shape",
    stencilId: "team",
    label: "团队部门",
    defaultLabel: "协作团队",
    category: "office",
    group: "people",
    w: 168,
    h: 76,
    defaultToken: "blue",
  },
  {
    id: "document",
    kind: "shape",
    stencilId: "document",
    label: "文档成果",
    defaultLabel: "交付文档",
    category: "office",
    group: "people",
    w: 168,
    h: 76,
    defaultToken: "white",
  },
  {
    id: "note",
    kind: "note",
    label: "便签卡",
    defaultLabel: "记下想法或待办",
    category: "office",
    group: "people",
    w: 220,
    h: 132,
    defaultToken: "amber",
  },
  {
    id: "service",
    kind: "shape",
    stencilId: "service",
    label: "服务应用",
    defaultLabel: "服务应用",
    category: "tech",
    group: "tech",
    w: 168,
    h: 72,
    defaultToken: "white",
  },
  {
    id: "database",
    kind: "shape",
    stencilId: "database",
    label: "数据库",
    defaultLabel: "数据库",
    category: "tech",
    group: "tech",
    w: 156,
    h: 80,
    defaultToken: "white",
  },
  {
    id: "queue",
    kind: "shape",
    stencilId: "queue",
    label: "消息队列",
    defaultLabel: "消息队列",
    category: "tech",
    group: "tech",
    w: 168,
    h: 68,
    defaultToken: "white",
  },
  {
    id: "group",
    kind: "shape",
    stencilId: "group",
    label: "接口网关",
    defaultLabel: "网关分组",
    category: "tech",
    group: "tech",
    w: 260,
    h: 168,
    defaultToken: "lane",
  },
];

export interface SemanticFillStyle {
  id: string;
  label: string;
  fill: string;
  stroke: string;
}

export const SHAPE_TOKENS: readonly SemanticFillStyle[] = [
  { id: "white", label: "默认白", fill: "#FFFFFF", stroke: "#8D9BBD" },
  { id: "blue", label: "重点蓝", fill: "#EEF4FF", stroke: "#4E74EC" },
  { id: "green", label: "通过绿", fill: "#EBFBEE", stroke: "#2B9968" },
  { id: "amber", label: "待定琥珀", fill: "#FFF9DB", stroke: "#C97A16" },
  { id: "rose", label: "阻塞玫红", fill: "#FFF0F4", stroke: "#D6456B" },
];

export function resolveShapeStyle(token?: string): SemanticFillStyle {
  if (token === "lane") {
    return {
      id: "lane",
      label: "泳道",
      fill: "rgba(244, 247, 255, 0.72)",
      stroke: "rgba(58, 99, 230, 0.24)",
    };
  }
  return SHAPE_TOKENS.find((t) => t.id === token) ?? SHAPE_TOKENS[0];
}

export type EdgeArrowStyle = "arrow" | "both" | "none";
export type EdgeLineStyle = "solid" | "dashed";
export type EdgeColorKey = "slate" | "blue" | "amber" | "rose";

export interface EdgeStyleConfig {
  color: EdgeColorKey;
  arrow: EdgeArrowStyle;
  line: EdgeLineStyle;
}

export const EDGE_COLORS: Record<EdgeColorKey, { label: string; hex: string }> = {
  slate: { label: "灰蓝", hex: "#6E7DA6" },
  blue: { label: "品牌蓝", hex: "#3A63E6" },
  amber: { label: "琥珀", hex: "#B05B0A" },
  rose: { label: "玫红", hex: "#C43B5C" },
};

export function encodeEdgeToken(cfg: EdgeStyleConfig): string {
  return `edge:${cfg.color}:${cfg.arrow}:${cfg.line}`;
}

export function decodeEdgeToken(token?: string): EdgeStyleConfig {
  if (token && token.startsWith("edge:")) {
    const parts = token.split(":");
    const color = (parts[1] as EdgeColorKey) || "slate";
    const arrow = (parts[2] as EdgeArrowStyle) || "arrow";
    const line = (parts[3] as EdgeLineStyle) || "solid";
    return {
      color: color in EDGE_COLORS ? color : "slate",
      arrow:
        arrow === "both" || arrow === "none" || arrow === "arrow"
          ? arrow
          : "arrow",
      line: line === "dashed" ? "dashed" : "solid",
    };
  }
  return { color: "slate", arrow: "arrow", line: "solid" };
}

export interface SnapPortMatch {
  nodeId: string;
  port: Port;
  world: Point;
  screenDist: number;
}

/**
 * Finds the nearest port within `radiusCssPx` (default 8 CSS px for snap, 24 CSS px for reveal).
 */
export function findNearestPort(
  elements: readonly CanvasElement[],
  worldPt: Point,
  zoom: number,
  radiusCssPx: number,
  excludeNodeId?: string,
): SnapPortMatch | null {
  let best: SnapPortMatch | null = null;
  for (const el of elements) {
    if (el.id === excludeNodeId || !el.ports || el.ports.length === 0) continue;
    for (const port of el.ports) {
      const world = resolvePortWorld(el, port);
      const distScreen =
        Math.hypot(world.x - worldPt.x, world.y - worldPt.y) * zoom;
      if (distScreen <= radiusCssPx && (!best || distScreen < best.screenDist)) {
        best = { nodeId: el.id, port, world, screenDist: distScreen };
      }
    }
  }
  return best;
}

function directionOffset(dir: string | undefined, dist: number): Point {
  switch (dir) {
    case "top":
      return { x: 0, y: -dist };
    case "bottom":
      return { x: 0, y: dist };
    case "left":
      return { x: -dist, y: 0 };
    case "right":
      return { x: dist, y: 0 };
    default:
      return { x: 0, y: 0 };
  }
}

function simplifyOrthogonal(pts: Point[]): Point[] {
  if (pts.length <= 2) return pts;
  const out: Point[] = [pts[0]];
  for (let i = 1; i < pts.length; i += 1) {
    const prev = out[out.length - 1];
    const curr = pts[i];
    if (Math.hypot(curr.x - prev.x, curr.y - prev.y) < 1e-4) continue;
    if (out.length >= 2) {
      const p2 = out[out.length - 2];
      const sameX =
        Math.abs(p2.x - prev.x) < 1e-4 && Math.abs(prev.x - curr.x) < 1e-4;
      const sameY =
        Math.abs(p2.y - prev.y) < 1e-4 && Math.abs(prev.y - curr.y) < 1e-4;
      if (sameX || sameY) {
        out[out.length - 1] = curr;
        continue;
      }
    }
    out.push(curr);
  }
  return out;
}

function segmentIntersectsBox(a: Point, b: Point, box: Box): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  const pad = 2;
  if (
    maxX <= box.x + pad ||
    minX >= box.x + box.w - pad ||
    maxY <= box.y + pad ||
    minY >= box.y + box.h - pad
  ) {
    return false;
  }
  return true;
}

export interface RoutedEdge {
  points: Point[];
  svgPath: string;
  hasConflict: boolean;
  startPoint: Point;
  endPoint: Point;
  endAngleRad: number;
  startAngleRad: number;
}

/**
 * Computes a smooth-step orthogonal polyline between two endpoints, respecting
 * port exit/entry directions and preserving manual bends. Endpoint error is 0 px.
 */
export function routeOrthogonalEdge(
  edgeEl: CanvasElement,
  elementsById: Map<string, CanvasElement>,
  obstacles?: readonly CanvasElement[],
): RoutedEdge {
  const edge = edgeEl.edge!;
  const fromResolved = resolveEndWorld(edge.from, elementsById);
  const toResolved = resolveEndWorld(edge.to, elementsById);
  const start = fromResolved.point;
  const end = toResolved.point;

  const manualBends = edge.bends ?? [];
  let rawPoints: Point[];

  const stub = 20;
  const fromOff = directionOffset(fromResolved.direction, stub);
  const toOff = directionOffset(toResolved.direction, stub);
  const p1: Point = { x: start.x + fromOff.x, y: start.y + fromOff.y };
  const p2: Point = { x: end.x + toOff.x, y: end.y + toOff.y };

  const fromHoriz =
    fromResolved.direction === "left" || fromResolved.direction === "right";
  const toHoriz =
    toResolved.direction === "left" || toResolved.direction === "right";

  if (manualBends.length > 0) {
    // Respect port exit/entry normals so the arrow NEVER scrapes along a node border.
    rawPoints = [start];
    if (fromResolved.direction) {
      rawPoints.push(p1);
    }
    let prev = rawPoints[rawPoints.length - 1];

    // Connect from exit stub to first manual bend respecting exit orientation
    const firstBend = manualBends[0];
    if (
      Math.abs(prev.x - firstBend.x) > 1e-3 &&
      Math.abs(prev.y - firstBend.y) > 1e-3
    ) {
      if (fromHoriz) {
        rawPoints.push({ x: firstBend.x, y: prev.y });
      } else {
        rawPoints.push({ x: prev.x, y: firstBend.y });
      }
    }
    rawPoints.push({ x: firstBend.x, y: firstBend.y });
    prev = firstBend;

    for (let i = 1; i < manualBends.length; i += 1) {
      const bend = manualBends[i];
      if (
        Math.abs(prev.x - bend.x) > 1e-3 &&
        Math.abs(prev.y - bend.y) > 1e-3
      ) {
        rawPoints.push({ x: bend.x, y: prev.y });
      }
      rawPoints.push({ x: bend.x, y: bend.y });
      prev = bend;
    }

    // Connect from last manual bend to entry stub respecting target port normal
    const targetEntry = toResolved.direction ? p2 : end;
    if (
      Math.abs(prev.x - targetEntry.x) > 1e-3 &&
      Math.abs(prev.y - targetEntry.y) > 1e-3
    ) {
      if (toHoriz) {
        // Horizontal port enters horizontally from targetEntry -> end, so approach targetEntry vertically
        rawPoints.push({ x: targetEntry.x, y: prev.y });
      } else {
        // Vertical port enters vertically from targetEntry -> end, so approach targetEntry horizontally
        rawPoints.push({ x: prev.x, y: targetEntry.y });
      }
    }
    if (toResolved.direction) {
      rawPoints.push(p2);
    }
    rawPoints.push(end);
  } else {
    if (fromHoriz && toHoriz) {
      const midX = (p1.x + p2.x) / 2;
      rawPoints = [start, p1, { x: midX, y: p1.y }, { x: midX, y: p2.y }, p2, end];
    } else if (!fromHoriz && !toHoriz) {
      const midY = (p1.y + p2.y) / 2;
      rawPoints = [start, p1, { x: p1.x, y: midY }, { x: p2.x, y: midY }, p2, end];
    } else if (fromHoriz) {
      rawPoints = [start, p1, { x: p2.x, y: p1.y }, p2, end];
    } else {
      rawPoints = [start, p1, { x: p1.x, y: p2.y }, p2, end];
    }
  }

  const points = simplifyOrthogonal(rawPoints);
  if (points.length === 1) {
    points.push({ ...end });
  }
  // Guarantee exact start/end coordinates (0 error).
  points[0] = { x: start.x, y: start.y };
  points[points.length - 1] = { x: end.x, y: end.y };

  let hasConflict = false;
  if (obstacles && obstacles.length > 0) {
    for (let i = 0; i < points.length - 1; i += 1) {
      for (const obs of obstacles) {
        if (
          obs.id === edge.from.nodeId ||
          obs.id === edge.to.nodeId ||
          obs.kind === "edge" ||
          obs.kind === "pen" ||
          obs.kind === "highlighter" ||
          obs.stencilId === "lane" ||
          obs.stencilId === "group"
        ) {
          continue;
        }
        if (segmentIntersectsBox(points[i], points[i + 1], obs.bounds)) {
          hasConflict = true;
          break;
        }
      }
      if (hasConflict) break;
    }
  }

  const svgPath = buildRoundedPolylinePath(points, 8);
  const last = points[points.length - 1];
  const beforeLast = points[points.length - 2] ?? start;
  const first = points[0];
  const afterFirst = points[1] ?? end;

  return {
    points,
    svgPath,
    hasConflict,
    startPoint: first,
    endPoint: last,
    endAngleRad: Math.atan2(last.y - beforeLast.y, last.x - beforeLast.x),
    startAngleRad: Math.atan2(first.y - afterFirst.y, first.x - afterFirst.x),
  };
}

export function buildRoundedPolylinePath(
  points: readonly Point[],
  radius = 8,
): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;
  if (points.length === 2) {
    return `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}`;
  }
  const cmds: string[] = [`M ${points[0].x} ${points[0].y}`];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];
    const d1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const d2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 0.5) {
      cmds.push(`L ${curr.x} ${curr.y}`);
      continue;
    }
    const pIn = {
      x: curr.x - ((curr.x - prev.x) / d1) * r,
      y: curr.y - ((curr.y - prev.y) / d1) * r,
    };
    const pOut = {
      x: curr.x + ((next.x - curr.x) / d2) * r,
      y: curr.y + ((next.y - curr.y) / d2) * r,
    };
    cmds.push(`L ${pIn.x} ${pIn.y} Q ${curr.x} ${curr.y} ${pOut.x} ${pOut.y}`);
  }
  const last = points[points.length - 1];
  cmds.push(`L ${last.x} ${last.y}`);
  return cmds.join(" ");
}

/**
 * Collects all recursive descendants of `rootIds` (via parentId) in the scene.
 */
export function collectSubtreeIds(
  elements: readonly CanvasElement[],
  rootIds: readonly string[],
): Set<string> {
  const result = new Set<string>(rootIds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const el of elements) {
      if (el.parentId && result.has(el.parentId) && !result.has(el.id)) {
        result.add(el.id);
        grew = true;
      }
    }
  }
  return result;
}

/**
 * Builds an atomic `put` list when moving `rootIds` by `(dx, dy)`:
 * - Translates all elements in the subtree (frames, shapes, nested lanes, strokes bound to frames)
 * - Updates all attached edge endpoints to exact new port world coordinates
 * - Translates manual bends on edges whose both ends move together
 * - Optionally updates parentId of rootIds (e.g. dropping into/out of a swimlane)
 */
export function buildMoveSubtreePatch(
  elements: readonly CanvasElement[],
  rootIds: readonly string[],
  dx: number,
  dy: number,
  reparentMap?: Map<string, string>,
): CanvasElement[] {
  const movedIds = collectSubtreeIds(elements, rootIds);
  const updatedById = new Map<string, CanvasElement>();

  for (const el of elements) {
    if (!movedIds.has(el.id)) continue;
    const nextParent = reparentMap?.has(el.id)
      ? reparentMap.get(el.id) || undefined
      : el.parentId;
    if (el.kind === "edge") continue;

    // Parent-bound strokes (stroke + parentId) store BOTH points and bounds in
    // parent-local coordinates (contract rev 9).
    // - When moving the parent frame/image, local coordinates stay unchanged (skip).
    // - When moving the bound stroke alone, translate BOTH local bounds and local points!
    if (el.stroke && el.parentId && movedIds.has(el.parentId)) {
      continue;
    }

    const nextStroke = el.stroke
      ? {
          ...el.stroke,
          points: (el.stroke.points ?? []).map((pt) => ({
            ...pt,
            x: pt.x + dx,
            y: pt.y + dy,
          })),
        }
      : undefined;

    updatedById.set(el.id, {
      ...el,
      parentId: nextParent,
      bounds: {
        x: el.bounds.x + dx,
        y: el.bounds.y + dy,
        w: el.bounds.w,
        h: el.bounds.h,
      },
      ...(nextStroke ? { stroke: nextStroke } : {}),
    });
  }

  // Update every edge attached to any moved node so endpoints match ports within 0 error.
  for (const el of elements) {
    if (el.kind !== "edge" || !el.edge) continue;
    const fromMoved = Boolean(
      el.edge.from.nodeId && movedIds.has(el.edge.from.nodeId),
    );
    const toMoved = Boolean(
      el.edge.to.nodeId && movedIds.has(el.edge.to.nodeId),
    );
    if (!fromMoved && !toMoved && !movedIds.has(el.id)) continue;

    let nextFrom = { ...el.edge.from };
    let nextTo = { ...el.edge.to };

    if (fromMoved && el.edge.from.nodeId && el.edge.from.portId) {
      const node = updatedById.get(el.edge.from.nodeId);
      const port = node?.ports?.find((p) => p.id === el.edge!.from.portId);
      if (node && port) {
        const pt = resolvePortWorld(node, port);
        nextFrom = { ...nextFrom, x: pt.x, y: pt.y };
      }
    } else if (movedIds.has(el.id) && !el.edge.from.nodeId) {
      nextFrom = { ...nextFrom, x: nextFrom.x + dx, y: nextFrom.y + dy };
    }

    if (toMoved && el.edge.to.nodeId && el.edge.to.portId) {
      const node = updatedById.get(el.edge.to.nodeId);
      const port = node?.ports?.find((p) => p.id === el.edge!.to.portId);
      if (node && port) {
        const pt = resolvePortWorld(node, port);
        nextTo = { ...nextTo, x: pt.x, y: pt.y };
      }
    } else if (movedIds.has(el.id) && !el.edge.to.nodeId) {
      nextTo = { ...nextTo, x: nextTo.x + dx, y: nextTo.y + dy };
    }

    const bothMoved =
      (fromMoved || (!el.edge.from.nodeId && movedIds.has(el.id))) &&
      (toMoved || (!el.edge.to.nodeId && movedIds.has(el.id)));
    const nextBends = bothMoved
      ? (el.edge.bends ?? []).map((b) => ({ x: b.x + dx, y: b.y + dy }))
      : [...(el.edge.bends ?? [])];

    updatedById.set(el.id, {
      ...el,
      edge: {
        from: nextFrom,
        to: nextTo,
        bends: nextBends,
      },
    });
  }

  return Array.from(updatedById.values());
}

/**
 * Builds an atomic patch to remove elements while detaching any edges connected
 * to removed nodes (preserving their world coordinates) and removing child strokes.
 */
export function buildRemoveElementsPatch(
  elements: readonly CanvasElement[],
  targetIds: readonly string[],
): { put: CanvasElement[]; remove: string[] } {
  const removeSet = collectSubtreeIds(elements, targetIds);
  const put: CanvasElement[] = [];

  for (const el of elements) {
    if (removeSet.has(el.id)) continue;
    if (el.kind === "edge" && el.edge) {
      const detachFrom = Boolean(
        el.edge.from.nodeId && removeSet.has(el.edge.from.nodeId),
      );
      const detachTo = Boolean(
        el.edge.to.nodeId && removeSet.has(el.edge.to.nodeId),
      );
      if (detachFrom || detachTo) {
        put.push({
          ...el,
          edge: {
            from: detachFrom
              ? { x: el.edge.from.x, y: el.edge.from.y }
              : { ...el.edge.from },
            to: detachTo
              ? { x: el.edge.to.x, y: el.edge.to.y }
              : { ...el.edge.to },
            bends: [...(el.edge.bends ?? [])],
          },
        });
      }
    }
  }

  return { put, remove: Array.from(removeSet) };
}

/**
 * Removes a specific port from a node and detaches all edges referencing that port
 * in the same atomic edit.
 */
export function buildRemovePortPatch(
  elements: readonly CanvasElement[],
  nodeId: string,
  portId: string,
): CanvasElement[] {
  const node = elements.find((e) => e.id === nodeId);
  if (!node || !node.ports) return [];
  const nextNode: CanvasElement = {
    ...node,
    ports: node.ports.filter((p) => p.id !== portId),
  };
  const put: CanvasElement[] = [nextNode];

  for (const el of elements) {
    if (el.kind !== "edge" || !el.edge) continue;
    const detachFrom =
      el.edge.from.nodeId === nodeId && el.edge.from.portId === portId;
    const detachTo =
      el.edge.to.nodeId === nodeId && el.edge.to.portId === portId;
    if (detachFrom || detachTo) {
      put.push({
        ...el,
        edge: {
          from: detachFrom
            ? { x: el.edge.from.x, y: el.edge.from.y }
            : { ...el.edge.from },
          to: detachTo
            ? { x: el.edge.to.x, y: el.edge.to.y }
            : { ...el.edge.to },
          bends: [...(el.edge.bends ?? [])],
        },
      });
    }
  }
  return put;
}

/**
 * Builds an atomic patch when resizing a node, updating any attached edge endpoints.
 */
export function buildResizeNodePatch(
  elements: readonly CanvasElement[],
  nodeId: string,
  nextBounds: Box,
): CanvasElement[] {
  const node = elements.find((e) => e.id === nodeId);
  if (!node) return [];
  const nextNode: CanvasElement = {
    ...node,
    bounds: {
      x: nextBounds.x,
      y: nextBounds.y,
      w: Math.max(40, nextBounds.w),
      h: Math.max(32, nextBounds.h),
    },
  };
  const put: CanvasElement[] = [nextNode];
  for (const el of elements) {
    if (el.kind !== "edge" || !el.edge) continue;
    const hitFrom = el.edge.from.nodeId === nodeId && Boolean(el.edge.from.portId);
    const hitTo = el.edge.to.nodeId === nodeId && Boolean(el.edge.to.portId);
    if (!hitFrom && !hitTo) continue;
    let nextFrom = { ...el.edge.from };
    let nextTo = { ...el.edge.to };
    if (hitFrom) {
      const p = nextNode.ports?.find((port) => port.id === el.edge!.from.portId);
      if (p) {
        const pt = resolvePortWorld(nextNode, p);
        nextFrom = { ...nextFrom, x: pt.x, y: pt.y };
      }
    }
    if (hitTo) {
      const p = nextNode.ports?.find((port) => port.id === el.edge!.to.portId);
      if (p) {
        const pt = resolvePortWorld(nextNode, p);
        nextTo = { ...nextTo, x: pt.x, y: pt.y };
      }
    }
    put.push({
      ...el,
      edge: { from: nextFrom, to: nextTo, bends: [...(el.edge.bends ?? [])] },
    });
  }
  return put;
}

export interface SnapGuide {
  orientation: "vertical" | "horizontal";
  pos: number;
  start: number;
  end: number;
  spacingLabel?: string;
  labelPos?: Point;
}

export function computeAlignmentSnap(
  movingBox: Box,
  others: readonly CanvasElement[],
  zoom: number,
): { dx: number; dy: number; guides: SnapGuide[] } {
  const threshold = 6 / zoom;
  let bestDx = 0;
  let bestDistX = threshold + 1;
  let bestDy = 0;
  let bestDistY = threshold + 1;
  const guides: SnapGuide[] = [];

  const mLeft = movingBox.x;
  const mCenterX = movingBox.x + movingBox.w / 2;
  const mRight = movingBox.x + movingBox.w;
  const mTop = movingBox.y;
  const mCenterY = movingBox.y + movingBox.h / 2;
  const mBottom = movingBox.y + movingBox.h;

  let vGuide: SnapGuide | null = null;
  let hGuide: SnapGuide | null = null;

  for (const el of others) {
    if (el.kind === "edge" || el.kind === "pen" || el.kind === "highlighter") {
      continue;
    }
    const b = el.bounds;
    const xPairs: [number, number][] = [
      [mLeft, b.x],
      [mCenterX, b.x + b.w / 2],
      [mRight, b.x + b.w],
      [mLeft, b.x + b.w],
      [mRight, b.x],
    ];
    for (const [mv, target] of xPairs) {
      const dist = Math.abs(target - mv);
      if (dist < bestDistX && dist <= threshold) {
        bestDistX = dist;
        bestDx = target - mv;
        vGuide = {
          orientation: "vertical",
          pos: target,
          start: Math.min(mTop, b.y) - 16,
          end: Math.max(mBottom, b.y + b.h) + 16,
        };
      }
    }

    const yPairs: [number, number][] = [
      [mTop, b.y],
      [mCenterY, b.y + b.h / 2],
      [mBottom, b.y + b.h],
      [mTop, b.y + b.h],
      [mBottom, b.y],
    ];
    for (const [mv, target] of yPairs) {
      const dist = Math.abs(target - mv);
      if (dist < bestDistY && dist <= threshold) {
        bestDistY = dist;
        bestDy = target - mv;
        hGuide = {
          orientation: "horizontal",
          pos: target,
          start: Math.min(mLeft, b.x) - 16,
          end: Math.max(mRight, b.x + b.w) + 16,
        };
      }
    }
  }

  if (vGuide) guides.push(vGuide);
  if (hGuide) guides.push(hGuide);
  return { dx: bestDx, dy: bestDy, guides };
}

/**
 * Finds the deepest swimlane/group container enclosing `center` (excluding `excludeIds`).
 */
export function findEnclosingContainer(
  elements: readonly CanvasElement[],
  center: Point,
  excludeIds: ReadonlySet<string>,
): CanvasElement | null {
  const candidates = elements.filter(
    (el) =>
      !excludeIds.has(el.id) &&
      el.kind === "shape" &&
      (el.stencilId === "lane" || el.stencilId === "group") &&
      center.x >= el.bounds.x &&
      center.x <= el.bounds.x + el.bounds.w &&
      center.y >= el.bounds.y &&
      center.y <= el.bounds.y + el.bounds.h,
  );
  if (candidates.length === 0) return null;
  // Pick smallest area (innermost nested lane) or highest z.
  candidates.sort((a, b) => {
    const areaA = a.bounds.w * a.bounds.h;
    const areaB = b.bounds.w * b.bounds.h;
    if (Math.abs(areaA - areaB) > 1) return areaA - areaB;
    return b.z - a.z;
  });
  return candidates[0];
}

/**
 * Determines whether a stroke falls entirely within a single frame/image element.
 * If so, returns that parent and converts points to local coordinates; otherwise
 * returns world coordinates with parentId = "".
 */
export function bindStrokeToFrameOrWorld(
  elements: readonly CanvasElement[],
  worldPoints: readonly Point[],
): { parentId: string; points: Point[]; bounds: Box } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of worldPoints) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const bounds: Box = {
    x: minX,
    y: minY,
    w: Math.max(4, maxX - minX),
    h: Math.max(4, maxY - minY),
  };

  const frames = elements
    .filter((el) => el.kind === "frame" || el.kind === "image")
    .sort((a, b) => b.z - a.z);

  for (const f of frames) {
    const inside = worldPoints.every(
      (p) =>
        p.x >= f.bounds.x &&
        p.x <= f.bounds.x + f.bounds.w &&
        p.y >= f.bounds.y &&
        p.y <= f.bounds.y + f.bounds.h,
    );
    if (inside) {
      return {
        parentId: f.id,
        points: worldPoints.map((p) => ({
          x: p.x - f.bounds.x,
          y: p.y - f.bounds.y,
          ...(p.pressure !== undefined ? { pressure: p.pressure } : {}),
        })),
        bounds: {
          x: bounds.x - f.bounds.x,
          y: bounds.y - f.bounds.y,
          w: bounds.w,
          h: bounds.h,
        },
      };
    }
  }

  return {
    parentId: "",
    points: worldPoints.map((p) => ({ ...p })),
    bounds,
  };
}

/**
 * Resolves an element's world-space bounding box.
 * Parent-bound strokes store local bounds relative to their parent frame/image.
 */
export function getElementWorldBounds(
  el: CanvasElement,
  elementsById: Map<string, CanvasElement>,
): Box {
  if (el.stroke && el.parentId) {
    const parent = elementsById.get(el.parentId);
    if (parent) {
      return {
        x: el.bounds.x + parent.bounds.x,
        y: el.bounds.y + parent.bounds.y,
        w: el.bounds.w,
        h: el.bounds.h,
      };
    }
  }
  return el.bounds;
}

export function getStrokeWorldPoints(
  strokeEl: CanvasElement,
  elementsById: Map<string, CanvasElement>,
): Point[] {
  const pts = strokeEl.stroke?.points ?? [];
  if (strokeEl.parentId) {
    const parent = elementsById.get(strokeEl.parentId);
    if (parent) {
      return pts.map((p) => ({
        x: p.x + parent.bounds.x,
        y: p.y + parent.bounds.y,
        pressure: p.pressure,
      }));
    }
  }
  return pts;
}

export function hslToHex(h: number, s: number, l: number): string {
  const sNorm = s / 100;
  const lNorm = l / 100;
  const c = (1 - Math.abs(2 * lNorm - 1)) * sNorm;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = lNorm - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) {
    r = c;
    g = x;
  } else if (h < 120) {
    r = x;
    g = c;
  } else if (h < 180) {
    g = c;
    b = x;
  } else if (h < 240) {
    g = x;
    b = c;
  } else if (h < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  const toHex = (v: number) =>
    Math.round((v + m) * 255)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function hexToHsl(hex: string): { h: number; s: number; l: number } {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2) || "FF", 16) / 255;
  const g = parseInt(clean.slice(2, 4) || "E0", 16) / 255;
  const b = parseInt(clean.slice(4, 6) || "66", 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return {
    h: Math.round(h),
    s: Math.round(s * 100),
    l: Math.round(l * 100),
  };
}

/** Fit a route target inside the unobstructed stage, including selection handles. */
export function focusCamera(target: Box, area: Box): Camera {
  const zoom = clampZoom(Math.min(
    1,
    (area.w - 32) / Math.max(1, target.w),
    (area.h - 32) / Math.max(1, target.h),
  ));
  return {
    zoom,
    panX: area.x + area.w / 2 - (target.x + target.w / 2) * zoom,
    panY: area.y + area.h / 2 - (target.y + target.h / 2) * zoom,
  };
}
