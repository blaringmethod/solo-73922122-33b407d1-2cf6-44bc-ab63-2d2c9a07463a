/**
 * 二维仿射变换（纯函数，可单测）。
 *
 * 约定（与 CanvasRenderingContext2D.setTransform 一致）：
 *   x' = a·x + c·y + e
 *   y' = b·x + d·y + f
 *
 * 本项目中校正矩阵 T 的方向为：可见光原图坐标 -> 红外原图坐标。
 * 观察窗按 T(center) 定位红外取样位置；绘制时用 T⁻¹ 把红外图块贴回可见光坐标系。
 */
import type { Point, Rect } from './geometry';

export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** 三角形有向面积的两倍：共线判定与仿射求解共用。 */
export function doubledArea(p0: Point, p1: Point, p2: Point): number {
  return (
    p0.x * (p1.y - p2.y) + p1.x * (p2.y - p0.y) + p2.x * (p0.y - p1.y)
  );
}

/** 三点共线判定（面积绝对值小于 eps 视为共线）。 */
export function collinear(p0: Point, p1: Point, p2: Point, eps = 1e-6): boolean {
  return Math.abs(doubledArea(p0, p1, p2)) < eps;
}

export function applyAffine(m: Affine, p: Point): Point {
  return {
    x: m.a * p.x + m.c * p.y + m.e,
    y: m.b * p.x + m.d * p.y + m.f,
  };
}

/** 复合：compose(m, n)(p) = m(n(p))。 */
export function composeAffine(m: Affine, n: Affine): Affine {
  return {
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e,
    f: m.b * n.e + m.d * n.f + m.f,
  };
}

export function translation(tx: number, ty: number): Affine {
  return { a: 1, b: 0, c: 0, d: 1, e: tx, f: ty };
}

/** 求逆；奇异（行列式为 0）时返回 null。分量统一去掉 -0。 */
export function invertAffine(m: Affine): Affine | null {
  const det = m.a * m.d - m.c * m.b;
  if (Math.abs(det) < 1e-12) return null;
  const ia = m.d / det;
  const ib = -m.b / det;
  const ic = -m.c / det;
  const id = m.a / det;
  const z = (n: number) => n + 0; // -0 -> 0
  return {
    a: z(ia),
    b: z(ib),
    c: z(ic),
    d: z(id),
    e: z(-(ia * m.e + ic * m.f)),
    f: z(-(ib * m.e + id * m.f)),
  };
}

/**
 * 由三对同名点求解仿射矩阵（visible -> ir）。
 * 调用方须先确认两个三角形都不退化（共线时行列式为 0）。
 */
export function solveAffine(
  visible: [Point, Point, Point],
  ir: [Point, Point, Point],
): Affine {
  const den = doubledArea(visible[0], visible[1], visible[2]);
  if (Math.abs(den) < 1e-12) {
    throw new Error('可见光三点共线，无法求解仿射变换');
  }
  const [p0, p1, p2] = visible;
  const [q0, q1, q2] = ir;
  const a = (q0.x * (p1.y - p2.y) + q1.x * (p2.y - p0.y) + q2.x * (p0.y - p1.y)) / den;
  const b = (q0.y * (p1.y - p2.y) + q1.y * (p2.y - p0.y) + q2.y * (p0.y - p1.y)) / den;
  const c = (q0.x * (p2.x - p1.x) + q1.x * (p0.x - p2.x) + q2.x * (p1.x - p0.x)) / den;
  const d = (q0.y * (p2.x - p1.x) + q1.y * (p0.x - p2.x) + q2.y * (p1.x - p0.x)) / den;
  return {
    a,
    b,
    c,
    d,
    e: q0.x - a * p0.x - c * p0.y,
    f: q0.y - b * p0.x - d * p0.y,
  };
}

/**
 * 由错位参数构造“可见光 -> 红外原图”的失真矩阵 D：
 * 绕图幅中心旋转 thetaDeg、缩放 scale，再平移 (tx, ty)。
 * 样图生成器用同一公式把理想红外图扭成错位原图（保持两处公式一致！）。
 */
export function skewMatrix(
  spec: { thetaDeg: number; scale: number; tx: number; ty: number },
  width: number,
  height: number,
): Affine {
  const th = (spec.thetaDeg * Math.PI) / 180;
  const s = spec.scale;
  const cos = Math.cos(th);
  const sin = Math.sin(th);
  const a = s * cos;
  const b = s * sin;
  const c = -s * sin;
  const d = s * cos;
  const cx = width / 2;
  const cy = height / 2;
  return {
    a,
    b,
    c,
    d,
    e: cx + spec.tx - (a * cx + c * cy),
    f: cy + spec.ty - (b * cx + d * cy),
  };
}

/** 世界矩形经矩阵映射后的轴对齐包围盒（决定需要哪些红外原图块）。 */
export function transformedAABB(rect: Rect, matrix: Affine | null): Rect {
  const corners: Point[] = [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.w, y: rect.y },
    { x: rect.x, y: rect.y + rect.h },
    { x: rect.x + rect.w, y: rect.y + rect.h },
  ].map((p) => (matrix ? applyAffine(matrix, p) : p));
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return {
    x: minX,
    y: minY,
    w: Math.max(...xs) - minX,
    h: Math.max(...ys) - minY,
  };
}
