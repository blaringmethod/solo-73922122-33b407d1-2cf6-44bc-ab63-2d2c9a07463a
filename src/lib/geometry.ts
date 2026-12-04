/**
 * 纯几何工具：网格分块、视口相交、世界/屏幕坐标换算。
 * 不依赖 DOM，可直接在 Vitest 中单测。
 */

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TileCoord {
  col: number;
  row: number;
}

export interface GridSpec {
  cols: number;
  rows: number;
  tileSize: number;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** 世界坐标所在的分块（可能越界，调用方负责裁剪）。 */
export function tileAt(worldX: number, worldY: number, tileSize: number): TileCoord {
  return {
    col: Math.floor(worldX / tileSize),
    row: Math.floor(worldY / tileSize),
  };
}

/**
 * 与给定世界矩形相交的全部分块，并外扩一圈（margin 块）。
 * 结果限制在网格范围内，即“视口 + 外一圈”的预取集合。
 */
export function intersectingTiles(rect: Rect, grid: GridSpec, margin = 1): TileCoord[] {
  const minCol = clamp(Math.floor(rect.x / grid.tileSize) - margin, 0, grid.cols - 1);
  const maxCol = clamp(
    Math.floor((rect.x + rect.w) / grid.tileSize) + margin,
    0,
    grid.cols - 1,
  );
  const minRow = clamp(Math.floor(rect.y / grid.tileSize) - margin, 0, grid.rows - 1);
  const maxRow = clamp(
    Math.floor((rect.y + rect.h) / grid.tileSize) + margin,
    0,
    grid.rows - 1,
  );
  const out: TileCoord[] = [];
  for (let row = minRow; row <= maxRow; row++) {
    for (let col = minCol; col <= maxCol; col++) {
      out.push({ col, row });
    }
  }
  return out;
}

/** 同一分块（同卷同位置）。 */
export function sameTile(a: TileCoord, b: TileCoord): boolean {
  return a.col === b.col && a.row === b.row;
}

export function tileKey(col: number, row: number): string {
  return `${col}_${row}`;
}

export function parseTileKey(key: string): TileCoord {
  const [col, row] = key.split('_').map(Number);
  return { col, row };
}

/**
 * 视图变换：世界坐标 -> 屏幕坐标。
 * scale 为世界像素到 CSS 像素的倍率。
 */
export interface ViewTransform {
  scale: number;
  /** 世界原点在屏幕上的位置 */
  offsetX: number;
  offsetY: number;
}

export function worldToScreen(p: Point, v: ViewTransform): Point {
  return {
    x: p.x * v.scale + v.offsetX,
    y: p.y * v.scale + v.offsetY,
  };
}

export function screenToWorld(p: Point, v: ViewTransform): Point {
  return {
    x: (p.x - v.offsetX) / v.scale,
    y: (p.y - v.offsetY) / v.scale,
  };
}

/** 屏幕矩形换算为世界矩形。 */
export function screenRectToWorld(rect: Rect, v: ViewTransform): Rect {
  const p0 = screenToWorld({ x: rect.x, y: rect.y }, v);
  return {
    x: p0.x,
    y: p0.y,
    w: rect.w / v.scale,
    h: rect.h / v.scale,
  };
}

export function pointInRect(p: Point, r: Rect): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

/** 计算“整卷适配视口”的初始变换。 */
export function fitView(
  worldW: number,
  worldH: number,
  viewW: number,
  viewH: number,
  padding = 24,
): ViewTransform {
  const scale = Math.min(
    (viewW - padding * 2) / worldW,
    (viewH - padding * 2) / worldH,
  );
  return {
    scale,
    offsetX: (viewW - worldW * scale) / 2,
    offsetY: (viewH - worldH * scale) / 2,
  };
}
