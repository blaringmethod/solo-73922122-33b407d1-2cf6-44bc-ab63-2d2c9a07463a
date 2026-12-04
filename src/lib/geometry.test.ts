import { describe, expect, it } from 'vitest';
import {
  clamp,
  intersectingTiles,
  parseTileKey,
  sameTile,
  tileAt,
  tileKey,
  screenToWorld,
  worldToScreen,
  fitView,
  pointInRect,
} from './geometry';

const grid = { cols: 10, rows: 5, tileSize: 100 };

describe('intersectingTiles（视口相交 + 外一圈）', () => {
  it('返回与矩形相交的块并外扩一圈，且裁剪到网格边界', () => {
    const rect = { x: 150, y: 150, w: 200, h: 100 };
    const got = intersectingTiles(rect, grid, 1);
    // 矩形跨 col 1..3, row 1..2，外扩一圈 -> col 0..4, row 0..3
    expect(got).toContainEqual({ col: 0, row: 0 });
    expect(got).toContainEqual({ col: 4, row: 3 });
    expect(got).not.toContainEqual({ col: 5, row: 0 });
    expect(got).toHaveLength(5 * 4);
  });

  it('左上角视口不产生负坐标块', () => {
    const got = intersectingTiles({ x: 0, y: 0, w: 50, h: 50 }, grid, 1);
    expect(got.every((t) => t.col >= 0 && t.row >= 0)).toBe(true);
    expect(got).toContainEqual({ col: 0, row: 0 });
    expect(got).toContainEqual({ col: 1, row: 1 });
  });

  it('右下角视口不越界', () => {
    const got = intersectingTiles({ x: 950, y: 450, w: 50, h: 50 }, grid, 1);
    expect(got.every((t) => t.col < 10 && t.row < 5)).toBe(true);
    expect(got).toContainEqual({ col: 9, row: 4 });
  });

  it('margin=0 时返回全部相交块（边界相接也算相交）', () => {
    // 矩形严格落在块 (1,1) 内部，不触碰相邻块边界
    const got = intersectingTiles({ x: 110, y: 110, w: 80, h: 80 }, grid, 0);
    expect(got).toHaveLength(1);
    expect(got[0]).toEqual({ col: 1, row: 1 });
  });
});

describe('坐标与工具', () => {
  it('tileAt 与 key 往返', () => {
    expect(tileAt(250, 99, 100)).toEqual({ col: 2, row: 0 });
    const k = tileKey(3, 4);
    expect(parseTileKey(k)).toEqual({ col: 3, row: 4 });
  });

  it('sameTile 判定同位置', () => {
    expect(sameTile({ col: 1, row: 2 }, { col: 1, row: 2 })).toBe(true);
    expect(sameTile({ col: 1, row: 2 }, { col: 2, row: 2 })).toBe(false);
  });

  it('世界/屏幕坐标互逆', () => {
    const v = { scale: 1.5, offsetX: 20, offsetY: -10 };
    const w = { x: 100, y: 80 };
    expect(screenToWorld(worldToScreen(w, v), v)).toEqual(w);
  });

  it('fitView 让整卷落入视口并居中', () => {
    const v = fitView(1000, 500, 600, 400, 24);
    expect(v.scale).toBeCloseTo(0.552, 2);
    expect(v.offsetX).toBeCloseTo((600 - 1000 * v.scale) / 2, 6);
  });

  it('clamp 与 pointInRect', () => {
    expect(clamp(5, 0, 3)).toBe(3);
    expect(pointInRect({ x: 1, y: 1 }, { x: 0, y: 0, w: 2, h: 2 })).toBe(true);
    expect(pointInRect({ x: 3, y: 1 }, { x: 0, y: 0, w: 2, h: 2 })).toBe(false);
  });
});
