import type { Mark } from '../lib/marks';
import type { Point, Rect, ViewTransform } from '../lib/geometry';
import { worldToScreen } from '../lib/geometry';
import type { TileStore } from '../lib/tileStore';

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

/**
 * 观察窗：以世界点 center 为中心绘制红外图层。
 * 缩放固定为“一块铺满观察窗”，相邻块自然露出边缘。
 */
export function drawLens(
  canvas: HTMLCanvasElement,
  store: TileStore,
  center: Point,
  dpr: number,
): { centerMissing: boolean; centerTile: { col: number; row: number } } {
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

  const scale = LENS_CSS / ts;
  const centerTile = {
    col: Math.floor(center.x / ts),
    row: Math.floor(center.y / ts),
  };

  // 视野覆盖中心块及四邻
  for (let row = centerTile.row - 1; row <= centerTile.row + 1; row++) {
    for (let col = centerTile.col - 1; col <= centerTile.col + 1; col++) {
      if (col < 0 || row < 0 || col >= scroll.cols || row >= scroll.rows) continue;
      const sx = (col * ts - center.x) * scale + LENS_CSS / 2;
      const sy = (row * ts - center.y) * scale + LENS_CSS / 2;
      const size = ts * scale;
      const entry = store.getTile('ir', col, row);
      if (entry.status === 'ready' && entry.bitmap) {
        ctx.drawImage(entry.bitmap, sx, sy, size, size);
      } else if (entry.status === 'missing') {
        drawMissingCell(ctx, sx, sy, size);
      } else {
        drawPendingCell(ctx, sx, sy, size, entry.status === 'loading');
      }
      ctx.strokeStyle = 'rgba(126, 220, 255, 0.18)';
      ctx.strokeRect(sx + 0.5, sy + 0.5, size, size);
    }
  }

  // 中心十字
  ctx.strokeStyle = 'rgba(126, 220, 255, 0.9)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(LENS_CSS / 2 - 14, LENS_CSS / 2);
  ctx.lineTo(LENS_CSS / 2 + 14, LENS_CSS / 2);
  ctx.moveTo(LENS_CSS / 2, LENS_CSS / 2 - 14);
  ctx.lineTo(LENS_CSS / 2, LENS_CSS / 2 + 14);
  ctx.stroke();

  const centerEntry =
    centerTile.col >= 0 &&
    centerTile.row >= 0 &&
    centerTile.col < scroll.cols &&
    centerTile.row < scroll.rows
      ? store.getTile('ir', centerTile.col, centerTile.row)
      : null;

  return {
    centerMissing: !centerEntry || centerEntry.status !== 'ready',
    centerTile,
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
