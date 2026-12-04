/**
 * 红外仿射校正：三对同名点（可见光原图坐标 -> 红外原图坐标）的
 * 录入校验、按卷保存与查询。
 *
 * 业务规则：
 * - 任一图的三点共线、或任一坐标越界/非数字 -> 拒绝并说明原因，
 *   该卷保留上次生效的校正（首次则保持“未校正/恒等”）。
 * - 校正按卷各自保存，换卷互不影响；标记始终按可见光坐标记录，
 *   校正只影响红外取样，不回写标记。
 */
import type { ScrollSpec } from '../data/scrolls';
import type { Point } from './geometry';
import type { Affine } from './affine';
import { applyAffine, collinear, skewMatrix, solveAffine } from './affine';

export interface PointPair {
  /** 可见光原图像素坐标 */
  visible: Point;
  /** 红外原图像素坐标 */
  ir: Point;
}

export interface Correction {
  pairs: PointPair[];
  /** 可见光 -> 红外原图 的仿射矩阵 */
  matrix: Affine;
  appliedAt: number;
}

export type ApplyResult = { ok: true; correction: Correction } | { ok: false; reason: string };

/**
 * 校验三对同名点。返回 null 表示合法，否则为可直接展示的原因。
 * 任一图三点共线、任一坐标越界（或不是有限数字）都会被拒绝。
 */
export function validatePairs(scroll: ScrollSpec, pairs: PointPair[]): string | null {
  if (pairs.length !== 3) return '需要恰好三对同名点';
  const w = scroll.width;
  const h = scroll.height;
  for (let i = 0; i < 3; i++) {
    const { visible: v, ir } = pairs[i];
    const nums = [v.x, v.y, ir.x, ir.y];
    if (nums.some((n) => !Number.isFinite(n))) {
      return `第 ${i + 1} 对同名点含无效坐标（须为数字）`;
    }
    if (v.x < 0 || v.y < 0 || v.x > w || v.y > h) {
      return `可见光第 ${i + 1} 点 (${v.x}, ${v.y}) 越界：图幅范围 0..${w} × 0..${h}`;
    }
    if (ir.x < 0 || ir.y < 0 || ir.x > w || ir.y > h) {
      return `红外第 ${i + 1} 点 (${ir.x}, ${ir.y}) 越界：图幅范围 0..${w} × 0..${h}`;
    }
  }
  const vis = pairs.map((p) => p.visible) as [Point, Point, Point];
  const irs = pairs.map((p) => p.ir) as [Point, Point, Point];
  if (collinear(vis[0], vis[1], vis[2])) {
    return '可见光侧三点共线，无法确定仿射变换';
  }
  if (collinear(irs[0], irs[1], irs[2])) {
    return '红外侧三点共线，无法确定仿射变换';
  }
  return null;
}

/** 由错位参数得到“可见光 -> 红外原图”的失真矩阵（卷三样图的 ground truth）。 */
export function skewDistortion(scroll: ScrollSpec): Affine | null {
  if (!scroll.skew) return null;
  return skewMatrix(scroll.skew, scroll.width, scroll.height);
}

/**
 * 推荐同名点（演示/自检用）：
 * - 错位卷：锚点经失真矩阵算出对应的红外坐标（保留 1 位小数）；
 * - 对齐卷：三对相同的角点（应用后等价于恒等）。
 */
export function demoPairsFor(scroll: ScrollSpec): PointPair[] {
  const round1 = (n: number) => Math.round(n * 10) / 10;
  if (scroll.skew) {
    const d = skewDistortion(scroll)!;
    return scroll.skew.anchors.map(([x, y]) => {
      const q = applyAffine(d, { x, y });
      return { visible: { x, y }, ir: { x: round1(q.x), y: round1(q.y) } };
    });
  }
  const w = scroll.width;
  const h = scroll.height;
  const corners: Point[] = [
    { x: 256, y: 256 },
    { x: w - 256, y: 256 },
    { x: 256, y: h - 256 },
  ];
  return corners.map((p) => ({ visible: p, ir: { ...p } }));
}

/** 按卷保存各自生效的校正；非法输入一律不改写旧值。 */
export class CorrectionStore {
  private readonly byScroll = new Map<string, Correction>();

  /** 应用校正；失败时返回原因并保留该卷上次生效的校正。 */
  apply(scroll: ScrollSpec, pairs: PointPair[]): ApplyResult {
    const reason = validatePairs(scroll, pairs);
    if (reason !== null) return { ok: false, reason };
    const matrix = solveAffine(
      pairs.map((p) => p.visible) as [Point, Point, Point],
      pairs.map((p) => p.ir) as [Point, Point, Point],
    );
    const correction: Correction = {
      pairs: pairs.map((p) => ({ visible: { ...p.visible }, ir: { ...p.ir } })),
      matrix,
      appliedAt: Date.now(),
    };
    this.byScroll.set(scroll.id, correction);
    return { ok: true, correction };
  }

  /** 清除该卷校正（回到未校正/恒等）。 */
  clear(scrollId: string): void {
    this.byScroll.delete(scrollId);
  }

  get(scrollId: string): Correction | null {
    return this.byScroll.get(scrollId) ?? null;
  }

  /** 当前生效矩阵；未校正时返回 null（调用方按恒等处理）。 */
  matrixFor(scrollId: string): Affine | null {
    return this.get(scrollId)?.matrix ?? null;
  }
}
