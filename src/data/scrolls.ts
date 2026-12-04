/**
 * 两卷样图的静态规格。
 *
 * 样图由 scripts/generate-tiles.mjs 在启动/构建前生成到
 * public/tiles/<scrollId>/<layer>/<col>_<row>.png，
 * 可见光与红外共用完全相同的网格尺寸与分块数，保证逐像素对齐。
 */

export type LayerId = 'visible' | 'ir';

export interface ScrollSpec {
  id: string;
  name: string;
  /** 分块列数 */
  cols: number;
  /** 分块行数 */
  rows: number;
  /** 单块像素尺寸（宽=高），两卷一致 */
  tileSize: number;
  /** 卷轴整体像素宽 */
  width: number;
  /** 卷轴整体像素高 */
  height: number;
  /** 外观基调（页面装饰与样图生成保持一致） */
  accent: string;
}

export const TILE_SIZE = 256;

export const SCROLLS: ScrollSpec[] = [
  {
    id: 'juan-a',
    name: '卷一 · 千字文残卷',
    cols: 12,
    rows: 6,
    tileSize: TILE_SIZE,
    width: 12 * TILE_SIZE,
    height: 6 * TILE_SIZE,
    accent: '#8a5a2b',
  },
  {
    id: 'juan-b',
    name: '卷二 · 敦煌写经卷',
    cols: 14,
    rows: 4,
    tileSize: TILE_SIZE,
    width: 14 * TILE_SIZE,
    height: 4 * TILE_SIZE,
    accent: '#7d3b3b',
  },
];

export function getScroll(id: string): ScrollSpec {
  const s = SCROLLS.find((x) => x.id === id);
  if (!s) throw new Error(`未知卷轴: ${id}`);
  return s;
}

/** 图块 URL。fault 模式下可用 ?fail=1 强制该块 404（由故障模拟器拼接到请求）。 */
export function tileUrl(scrollId: string, layer: LayerId, col: number, row: number): string {
  return `tiles/${scrollId}/${layer}/${col}_${row}.png`;
}
