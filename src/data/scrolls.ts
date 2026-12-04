/**
 * 三卷样图的静态规格。
 *
 * 样图由 scripts/generate-tiles.mjs 在启动/构建前生成到
 * public/tiles/<scrollId>/<layer>/<col>_<row>.png。
 * 卷一/卷二：可见光与红外共用同一网格、逐像素对齐；
 * 卷三（重拍错位卷）：红外原图按 ir-skew.json 的仿射参数整体错位，
 * 需在复查页填三对同名点做仿射校正后才能与可见光底图对齐。
 */
import skewSpecJson from './ir-skew.json';

export type LayerId = 'visible' | 'ir';

/** 红外重拍错位参数（可见光 -> 红外原图），见 src/lib/affine.ts 的 skewMatrix。 */
export interface IrSkewSpec {
  thetaDeg: number;
  scale: number;
  tx: number;
  ty: number;
  /** 推荐同名点（可见光原图像素坐标），配套的红外坐标由失真矩阵算出 */
  anchors: [number, number][];
}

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
  /** 红外重拍错位参数；缺省表示两层已对齐 */
  skew?: IrSkewSpec;
}

export const TILE_SIZE = 256;

const SKEW = skewSpecJson as unknown as Record<string, IrSkewSpec>;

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
  {
    id: 'juan-c',
    name: '卷三 · 重拍错位卷',
    cols: 10,
    rows: 5,
    tileSize: TILE_SIZE,
    width: 10 * TILE_SIZE,
    height: 5 * TILE_SIZE,
    accent: '#3b6d7d',
    skew: SKEW['juan-c'],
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
