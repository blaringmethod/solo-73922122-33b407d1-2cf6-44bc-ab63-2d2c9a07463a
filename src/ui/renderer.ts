import type { Mark } from '../lib/marks';
import type { Point, Rect, TileCoord, ViewTransform } from '../lib/geometry';
import { tileAt, worldToScreen } from '../lib/geometry';
import type { TileStore } from '../lib/tileStore';
import type { Affine } from '../lib/affine';
import {
  applyAffine,
  composeAffine,
  invertAffine,
  transformedAABB,
  translation,
} from '../lib/affine';

const LENS_CSS = 240;

/** 主舞台：绘制视口内两图层（可见光为主）的图块、网格、缺块与标记。 */
export function drawStage(
  ctx: CanvasRenderingContext2D,
  store: TileStore,
  marks: Mark[],
  view: ViewTransform,
  cssW: number,
  cssH: number,
  dpr: number,
): void {
  const scroll = store.getScroll();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  // 卷轴底板
  const bg = worldToScreen({ x: 0, y: 0 }, view);
  const w = scroll.width * view.scale;
  const h = scroll.height * view.scale;
  ctx.fillStyle = '#2a241d';
  ctx.fillRect(bg.x - 4, bg.y - 4, w + 8, h + 8);

  const ts = scroll.tileSize;
  for (let row = 0; row < scroll.rows; row++) {
    for (let col = 0; col < scroll.cols; col++) {
      const worldPos = { x: col * ts, y: row * ts };
      const sp = worldToScreen(worldPos, view);
      const size = ts * view.scale;
      // 视口裁剪
      if (sp.x > cssW || sp.y > cssH || sp.x + size < 0 || sp.y + size < 0) continue;

      const entry = store.getTile('visible', col, row);
      if (entry.status === 'ready' && entry.bitmap) {
        ctx.drawImage(entry.bitmap, sp.x, sp.y, size, size);
      } else if (entry.status === 'missing') {
        drawMissingCell(ctx, sp.x, sp.y, size);
      } else {
        drawPendingCell(ctx, sp.x, sp.y, size, entry.status === 'loading');
      }

      // 网格线
      ctx.strokeStyle = 'rgba(255, 235, 200, 0.12)';
      ctx.lineWidth = 1;
      ctx.strokeRect(sp.x + 0.5, sp.y + 0.5, size, size);

      // 分块坐标标注（淡）
      ctx.fillStyle = 'rgba(236, 228, 214, 0.35)';
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillText(`${col},${row}`, sp.x + 4, sp.y + 12);
    }
  }

  // 标记图钉（仅当前卷）
  for (const m of marks) {
    if (m.scrollId !== scroll.id) continue;
    const sp = worldToScreen({ x: m.x, y: m.y }, view);
    drawPin(ctx, sp.x, sp.y);
  }
}

function drawPendingCell(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  loading: boolean,
): void {
  ctx.fillStyle = loading ? '#322b22' : '#241f19';
  ctx.fillRect(x, y, size, size);
  if (loading && size > 26) {
    ctx.fillStyle = 'rgba(216, 169, 78, 0.85)';
    ctx.font = '12px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText('加载中…', x + size / 2, y + size / 2);
    ctx.textAlign = 'start';
  }
}

function drawMissingCell(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, size, size);
  ctx.clip();
  ctx.fillStyle = 'rgba(217, 112, 98, 0.16)';
  ctx.fillRect(x, y, size, size);
  ctx.strokeStyle = 'rgba(217, 112, 98, 0.55)';
  ctx.lineWidth = 2;
  const step = 14;
  for (let d = -size; d < size * 2; d += step) {
    ctx.beginPath();
    ctx.moveTo(x + d, y);
    ctx.lineTo(x + d + size, y + size);
    ctx.stroke();
  }
  ctx.restore();
  if (size > 30) {
    ctx.fillStyle = '#e8a094';
    ctx.font = 'bold 12px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText('缺块', x + size / 2, y + size / 2 - 6);
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillText('可重试', x + size / 2, y + size / 2 + 10);
    ctx.textAlign = 'start';
  }
}

function drawOutOfBoundsCell(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, size, size);
  ctx.clip();
  ctx.fillStyle = 'rgba(150, 120, 220, 0.10)';
  ctx.fillRect(x, y, size, size);
  ctx.strokeStyle = 'rgba(150, 120, 220, 0.4)';
  ctx.lineWidth = 1.5;
  const step = 18;
  for (let d = -size; d < size * 2; d += step) {
    ctx.beginPath();
    ctx.moveTo(x + d, y + size);
    ctx.lineTo(x + d + size, y);
    ctx.stroke();
  }
  ctx.restore();
  if (size > 30) {
    ctx.fillStyle = '#b39ddb';
    ctx.font = 'bold 12px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText('映射出界', x + size / 2, y + size / 2);
    ctx.textAlign = 'start';
  }
}

function drawPin(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, 9, 0, Math.PI * 2);
  ctx.fillStyle = '#d8a94e';
  ctx.fill();
  ctx.strokeStyle = '#f4e4bd';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y, 3, 0, Math.PI * 2);
  ctx.fillStyle = '#5a3d12';
  ctx.fill();
  ctx.restore();
}

/** 观察窗一帧的调试/状态信息（供 UI 提示与端到端自测）。 */
export interface LensDebugInfo {
  /** 窗心所在可见光分块 */
  centerTile: TileCoord;
  /** 窗心是否在卷轴图幅内 */
  inScroll: boolean;
  /** 窗心经校正后的红外取样点（红外原图坐标） */
  sample: Point;
  /** 取样点是否在红外原图图幅内 */
  sampleInBounds: boolean;
  /** 取样点所在红外分块（出界时为 clamp 后的值，仅供参考） */
  sampleTile: TileCoord;
  /** 取样块状态；出界时为 'out-of-bounds' */
  sampleStatus: 'idle' | 'loading' | 'ready' | 'missing' | 'out-of-bounds';
  /** 校正区域覆盖的网格内红外块（含跨块） */
  neededTiles: TileCoord[];
  /** 本帧实际拼绘的就绪块 */
  drawnReady: TileCoord[];
  /** 覆盖区内的缺块（可重试） */
  missingTiles: TileCoord[];
  /** 覆盖区伸出红外原图图幅的块数 */
  outOfBoundsCells: number;
}

/**
 * 观察窗：以可见光世界点 center 为中心绘制校正后的红外图。
 * 缩放固定为“一块铺满观察窗”。
 *
 * 校正矩阵 T（可见光 -> 红外原图）下，窗内每个可见光位置 p 的红外取样
 * 位置为 T(p)。绘制时对每块红外原图块统一施加同一变换
 * LensView ∘ T⁻¹ ∘ Translate(块原点)，跨块自然拼接；
 * 覆盖区伸出红外图幅的画“映射出界”，取不到的块画“缺块”。
 */
export function drawLens(
  canvas: HTMLCanvasElement,
  store: TileStore,
  center: Point,
  dpr: number,
  matrix: Affine | null,
): LensDebugInfo {
  const scroll = store.getScroll();
  const ts = scroll.tileSize;
  const ctx = canvas.getContext('2d')!;
  if (canvas.width !== LENS_CSS * dpr) {
    canvas.width = LENS_CSS * dpr;
    canvas.height = LENS_CSS * dpr;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, LENS_CSS, LENS_CSS);
  ctx.fillStyle = '#0c0a08';
  ctx.fillRect(0, 0, LENS_CSS, LENS_CSS);
  // 校正带旋转/缩放，用高质量平滑避免字形锯齿
  ctx.imageSmoothingQuality = 'high';

  const scale = LENS_CSS / ts;
  const centerTile = tileAt(center.x, center.y, ts);
  const inScroll =
    center.x >= 0 && center.y >= 0 && center.x <= scroll.width && center.y <= scroll.height;

  // 取样点与取样块
  const sample = matrix ? applyAffine(matrix, center) : { ...center };
  const sampleInBounds =
    sample.x >= 0 && sample.y >= 0 && sample.x <= scroll.width && sample.y <= scroll.height;
  const sampleTile = store.irSamplePoint(center, matrix) ?? {
    col: Math.floor(sample.x / ts),
    row: Math.floor(sample.y / ts),
  };

  // 覆盖区：观察窗视野（可见光坐标）经 T 映射后的包围盒
  const aabb = transformedAABB(
    { x: center.x - ts / 2, y: center.y - ts / 2, w: ts, h: ts },
    matrix,
  );
  const colMin = Math.floor(aabb.x / ts);
  const colMax = Math.floor((aabb.x + aabb.w) / ts);
  const rowMin = Math.floor(aabb.y / ts);
  const rowMax = Math.floor((aabb.y + aabb.h) / ts);

  // 绘制变换：css = LensView ∘ T⁻¹ ∘ Translate(块原点)
  // LensView: css = (可见光坐标 - center) * scale + LENS_CSS/2
  const inv = matrix ? invertAffine(matrix) : null;
  const lensView: Affine = {
    a: scale,
    b: 0,
    c: 0,
    d: scale,
    e: LENS_CSS / 2 - center.x * scale,
    f: LENS_CSS / 2 - center.y * scale,
  };
  const base = inv ? composeAffine(lensView, inv) : lensView;

  const neededTiles: TileCoord[] = [];
  const drawnReady: TileCoord[] = [];
  const missingTiles: TileCoord[] = [];
  let outOfBoundsCells = 0;

  for (let row = rowMin; row <= rowMax; row++) {
    for (let col = colMin; col <= colMax; col++) {
      const m = composeAffine(base, translation(col * ts, row * ts));
      ctx.setTransform(dpr * m.a, dpr * m.b, dpr * m.c, dpr * m.d, dpr * m.e, dpr * m.f);
      const inGrid = col >= 0 && row >= 0 && col < scroll.cols && row < scroll.rows;
      if (!inGrid) {
        outOfBoundsCells += 1;
        drawOutOfBoundsCell(ctx, 0, 0, ts);
        continue;
      }
      neededTiles.push({ col, row });
      const entry = store.getTile('ir', col, row);
      if (entry.status === 'ready' && entry.bitmap) {
        ctx.drawImage(entry.bitmap, 0, 0);
        drawnReady.push({ col, row });
      } else if (entry.status === 'missing') {
        missingTiles.push({ col, row });
        drawMissingCell(ctx, 0, 0, ts);
      } else {
        drawPendingCell(ctx, 0, 0, ts, entry.status === 'loading');
      }
      // 红外原图分块参考线（随同一变换，便于核对拼接）
      ctx.strokeStyle = 'rgba(126, 220, 255, 0.18)';
      ctx.lineWidth = 1 / scale;
      ctx.strokeRect(0, 0, ts, ts);
    }
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // 中心十字
  ctx.strokeStyle = 'rgba(126, 220, 255, 0.9)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(LENS_CSS / 2 - 14, LENS_CSS / 2);
  ctx.lineTo(LENS_CSS / 2 + 14, LENS_CSS / 2);
  ctx.moveTo(LENS_CSS / 2, LENS_CSS / 2 - 14);
  ctx.lineTo(LENS_CSS / 2, LENS_CSS / 2 + 14);
  ctx.stroke();

  const sampleStatus: LensDebugInfo['sampleStatus'] = !inScroll || !sampleInBounds
    ? 'out-of-bounds'
    : store.getTile('ir', sampleTile.col, sampleTile.row).status;

  return {
    centerTile,
    inScroll,
    sample,
    sampleInBounds,
    sampleTile,
    sampleStatus,
    neededTiles,
    drawnReady,
    missingTiles,
    outOfBoundsCells,
  };
}

/** 当前视口对应的世界矩形（供 syncViewport 预取）。 */
export function viewWorldRect(view: ViewTransform, cssW: number, cssH: number): Rect {
  return {
    x: -view.offsetX / view.scale,
    y: -view.offsetY / view.scale,
    w: cssW / view.scale,
    h: cssH / view.scale,
  };
}

export const LENS_SIZE = LENS_CSS;
