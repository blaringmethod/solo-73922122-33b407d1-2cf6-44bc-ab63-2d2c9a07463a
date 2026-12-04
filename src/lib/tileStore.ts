import type { LayerId, ScrollSpec } from '../data/scrolls';
import { getScroll } from '../data/scrolls';
import type { Point, Rect, TileCoord } from './geometry';
import { clamp, intersectingTiles, parseTileKey, sameTile, tileKey } from './geometry';
import type { TileLoader } from './loader';
import type { Affine } from './affine';
import { applyAffine, transformedAABB } from './affine';

/** 单块状态机：空闲 -> 加载中 -> 就绪 / 缺块（可重试）。 */
export type TileStatus = 'idle' | 'loading' | 'ready' | 'missing';

export interface TileEntry {
  status: TileStatus;
  bitmap: ImageBitmap | null;
  /** 最近一次失败信息，用于缺块提示 */
  error: string | null;
}

export interface TileStoreListener {
  (): void;
}

type BitmapLike = ImageBitmap;

/**
 * 图块仓库（按卷轴隔离）。
 *
 * 关键正确性保证：
 * 1. 每个请求带“会话代号”（sessionId），换卷自增；迟到的旧响应若代号不符，
 *    一律丢弃，绝不写入当前卷轴的状态——杜绝串卷、错位。
 * 2. abort 与迟到响应都不会把任何位置标记成 missing，缺块只由当前会话的
 *    真实失败产生，因此缺图位置永远不会被误判为可落标。
 * 3. 同一 (层,块) 的在途请求去重，重试只针对 missing 块。
 */
export class TileStore {
  private scroll: ScrollSpec;
  private sessionId = 0;
  private abortController: AbortController | null = null;
  private readonly caches = new Map<LayerId, Map<string, TileEntry>>();
  private readonly listeners = new Set<TileStoreListener>();
  /** 在途请求去重：key = layer|col_row -> 当前会话的 promise */
  private readonly inflight = new Map<string, Promise<void>>();
  /**
   * 常规同步中“抑制自动重试”的缺块：
   * syncViewport 每帧执行，缺块不能因此被静默自动重试，
   * 必须保留 missing 状态等用户显式重试；重试或换卷时解除抑制。
   */
  private readonly retrySuppressed = new Set<string>();

  constructor(
    initialScroll: ScrollSpec,
    private readonly loader: TileLoader,
  ) {
    this.scroll = initialScroll;
    this.caches.set('visible', new Map());
    this.caches.set('ir', new Map());
  }

  getScroll(): ScrollSpec {
    return this.scroll;
  }

  getSessionId(): number {
    return this.sessionId;
  }

  subscribe(fn: TileStoreListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  private entry(layer: LayerId, col: number, row: number): TileEntry {
    const cache = this.caches.get(layer)!;
    const key = tileKey(col, row);
    let e = cache.get(key);
    if (!e) {
      e = { status: 'idle', bitmap: null, error: null };
      cache.set(key, e);
    }
    return e;
  }

  getTile(layer: LayerId, col: number, row: number): TileEntry {
    return this.entry(layer, col, row);
  }

  /** 该分块是否就绪（位图可用）。越界位置一律 false。 */
  isReady(layer: LayerId, coord: TileCoord): boolean {
    if (coord.col < 0 || coord.row < 0 || coord.col >= this.scroll.cols || coord.row >= this.scroll.rows) {
      return false;
    }
    return this.entry(layer, coord.col, coord.row).status === 'ready';
  }

  /**
   * 换卷：重置会话、中止全部在途请求、清空缓存与去重表。
   * 旧请求 settle 时因 sessionId 不匹配而全部丢弃。
   */
  switchScroll(scroll: ScrollSpec): void {
    if (scroll.id === this.scroll.id) return;
    this.abortController?.abort();
    this.abortController = null;
    this.inflight.clear();
    this.retrySuppressed.clear();
    this.scroll = scroll;
    this.caches.set('visible', new Map());
    this.caches.set('ir', new Map());
    this.sessionId += 1;
    this.emit();
  }

  private ensureController(): AbortController {
    if (!this.abortController) this.abortController = new AbortController();
    return this.abortController;
  }

  /**
   * 同步视口：只请求与世界矩形相交的图块及其外一圈（margin=1）。
   * 两图层分别加载。已就绪/加载中的块不重复请求；
   * 缺块保持 missing 等待显式重试，不做静默自动重试。
   */
  syncViewport(worldRect: Rect, layers: LayerId[] = ['visible', 'ir']): void {
    const grid = { cols: this.scroll.cols, rows: this.scroll.rows, tileSize: this.scroll.tileSize };
    const wanted = intersectingTiles(worldRect, grid, 1);
    for (const layer of layers) {
      for (const coord of wanted) {
        const key = `${layer}|${tileKey(coord.col, coord.row)}`;
        if (this.retrySuppressed.has(key)) continue;
        this.requestTile(layer, coord);
      }
    }
  }

  /**
   * 观察窗校正取块：把观察窗视野（可见光坐标、center ± halfSize）经校正矩阵
   * 映射到红外原图坐标，请求其包围盒覆盖的红外原图块（含外一圈预取）。
   * 校正为 null 时按恒等处理（对齐卷即请求窗周的红外块）。
   */
  ensureIrForLens(center: Point, halfSize: number, matrix: Affine | null): void {
    const aabb = transformedAABB(
      { x: center.x - halfSize, y: center.y - halfSize, w: halfSize * 2, h: halfSize * 2 },
      matrix,
    );
    const grid = { cols: this.scroll.cols, rows: this.scroll.rows, tileSize: this.scroll.tileSize };
    for (const coord of intersectingTiles(aabb, grid, 1)) {
      const key = `ir|${tileKey(coord.col, coord.row)}`;
      if (this.retrySuppressed.has(key)) continue;
      this.requestTile('ir', coord);
    }
  }

  private requestTile(layer: LayerId, coord: TileCoord): void {
    const e = this.entry(layer, coord.col, coord.row);
    if (e.status === 'ready' || e.status === 'loading') return;

    const inflightKey = `${layer}|${tileKey(coord.col, coord.row)}`;
    if (this.inflight.has(inflightKey)) return;

    const session = this.sessionId;
    const controller = this.ensureController();
    e.status = 'loading';
    e.error = null;

    const promise = this.loader
      .load({
        scrollId: this.scroll.id,
        layer,
        col: coord.col,
        row: coord.row,
        signal: controller.signal,
      })
      .then((bitmap: BitmapLike) => {
        // 迟到响应（换卷后到达）：会话代号不符，直接丢弃，不触碰任何状态
        if (session !== this.sessionId) return;
        const cur = this.entry(layer, coord.col, coord.row);
        cur.status = 'ready';
        cur.bitmap = bitmap;
        cur.error = null;
      })
      .catch((err: unknown) => {
        if (session !== this.sessionId) return; // 旧会话的失败同样丢弃
        if (err instanceof DOMException && err.name === 'AbortError') return; // 主动中止，不算缺块
        const cur = this.entry(layer, coord.col, coord.row);
        cur.status = 'missing';
        cur.bitmap = null;
        cur.error = err instanceof Error ? err.message : String(err);
        // 常规同步不再自动重试该块，等待用户显式操作
        this.retrySuppressed.add(inflightKey);
      })
      .finally(() => {
        if (session === this.sessionId) this.inflight.delete(inflightKey);
        this.emit();
      });

    this.inflight.set(inflightKey, promise);
  }

  /** 重试指定缺块（观察窗/视口内的 missing 块也可批量重试）。 */
  retryTile(layer: LayerId, coord: TileCoord): void {
    const e = this.entry(layer, coord.col, coord.row);
    if (e.status !== 'missing') return;
    this.retrySuppressed.delete(`${layer}|${tileKey(coord.col, coord.row)}`);
    this.requestTile(layer, coord);
    this.emit();
  }

  /** 重试某图层当前所有缺块；返回重试的块数。 */
  retryAllMissing(layer: LayerId | 'both'): TileCoord[] {
    const layers: LayerId[] = layer === 'both' ? ['visible', 'ir'] : [layer];
    const retried: TileCoord[] = [];
    for (const l of layers) {
      const cache = this.caches.get(l)!;
      for (const [key, e] of cache) {
        if (e.status === 'missing') {
          const coord = parseTileKey(key);
          this.retrySuppressed.delete(`${l}|${key}`);
          this.requestTile(l, coord);
          retried.push(coord);
        }
      }
    }
    this.emit();
    return retried;
  }

  /** 收集与世界矩形相交（含外一圈）的缺块，供 UI 提示与重试。 */
  missingIn(worldRect: Rect, layer: LayerId | 'both'): { layer: LayerId; coord: TileCoord }[] {
    const grid = { cols: this.scroll.cols, rows: this.scroll.rows, tileSize: this.scroll.tileSize };
    const coords = intersectingTiles(worldRect, grid, 1);
    const layers: LayerId[] = layer === 'both' ? ['visible', 'ir'] : [layer];
    const out: { layer: LayerId; coord: TileCoord }[] = [];
    for (const l of layers) {
      for (const coord of coords) {
        if (this.entry(l, coord.col, coord.row).status === 'missing') {
          out.push({ layer: l, coord });
        }
      }
    }
    return out;
  }

  /**
   * 落标资格判定（核心业务规则）：
   * - 可见光：指针所在分块必须就绪；
   * - 红外：观察窗已开启，且窗中心与落标点为同卷同一分块；
   * - 红外取样：窗心可见光位置经校正矩阵映射后的取样点必须落在
   *   红外原图图幅内（否则“映射出界”），且该处红外原图块已就绪。
   *   邻近块缺失不影响本处落标——只看取样点所在的那一块。
   * 返回不可落标的原因，null 表示可以落标。
   */
  canPlaceMark(
    worldPoint: { x: number; y: number },
    lens: LensState | null,
    correction: Affine | null = null,
  ): string | null {
    const grid = { cols: this.scroll.cols, rows: this.scroll.rows, tileSize: this.scroll.tileSize };
    const target = intersectingTiles(
      { x: worldPoint.x, y: worldPoint.y, w: 1, h: 1 },
      grid,
      0,
    )[0];
    if (!target) return '位置超出卷轴范围';

    if (!this.isReady('visible', target)) {
      return '可见光图块未就绪，不能落标';
    }
    if (!lens || !lens.open) {
      return '请先打开红外观察窗并对准同一位置';
    }
    if (!sameTile(lens.centerTile, target)) {
      return '观察窗未对准同一位置（须显示同卷同一分块的红外图）';
    }
    const sample = this.irSamplePoint(worldPoint, correction);
    if (!sample) {
      return '红外取样位置映射出界（超出红外原图图幅），不能落标';
    }
    if (!this.isReady('ir', sample)) {
      return '该位置红外图块缺失，不能落标';
    }
    return null;
  }

  /**
   * 可见光世界点经校正矩阵映射后的红外取样分块；
   * 映射出红外原图图幅时返回 null（调用方提示“映射出界”）。
   */
  irSamplePoint(worldPoint: Point, correction: Affine | null): TileCoord | null {
    const p = correction ? applyAffine(correction, worldPoint) : worldPoint;
    if (p.x < 0 || p.y < 0 || p.x > this.scroll.width || p.y > this.scroll.height) {
      return null;
    }
    const ts = this.scroll.tileSize;
    return {
      col: clamp(Math.floor(p.x / ts), 0, this.scroll.cols - 1),
      row: clamp(Math.floor(p.y / ts), 0, this.scroll.rows - 1),
    };
  }
}

/** 观察窗状态：中心所在世界点与分块。 */
export interface LensState {
  open: boolean;
  centerX: number;
  centerY: number;
  centerTile: TileCoord;
}

export function createStore(scrollId: string, loader: TileLoader): TileStore {
  return new TileStore(getScroll(scrollId), loader);
}
