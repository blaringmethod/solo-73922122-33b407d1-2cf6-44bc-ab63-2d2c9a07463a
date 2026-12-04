import { describe, expect, it } from 'vitest';
import {
  IDENTITY,
  applyAffine,
  collinear,
  composeAffine,
  doubledArea,
  invertAffine,
  skewMatrix,
  solveAffine,
  transformedAABB,
  translation,
} from './affine';
import type { Point } from './geometry';

const closeTo = (p: Point, x: number, y: number, eps = 1e-9) => {
  expect(p.x).toBeCloseTo(x, 9);
  expect(p.y).toBeCloseTo(y, 9);
  expect(Math.hypot(p.x - x, p.y - y)).toBeLessThan(eps);
};

describe('仿射求解：三对同名点', () => {
  it('由三对点精确还原已知变换', () => {
    // 已知变换：旋转 2.8° + 缩放 1.012 + 平移 (41, -27)（绕原点）
    const th = (2.8 * Math.PI) / 180;
    const truth = {
      a: 1.012 * Math.cos(th),
      b: 1.012 * Math.sin(th),
      c: -1.012 * Math.sin(th),
      d: 1.012 * Math.cos(th),
      e: 41,
      f: -27,
    };
    const visible: [Point, Point, Point] = [
      { x: 256, y: 256 },
      { x: 2304, y: 256 },
      { x: 256, y: 1024 },
    ];
    const ir = visible.map((p) => applyAffine(truth, p)) as [Point, Point, Point];
    const m = solveAffine(visible, ir);
    expect(m.a).toBeCloseTo(truth.a, 12);
    expect(m.b).toBeCloseTo(truth.b, 12);
    expect(m.c).toBeCloseTo(truth.c, 12);
    expect(m.d).toBeCloseTo(truth.d, 12);
    expect(m.e).toBeCloseTo(truth.e, 9);
    expect(m.f).toBeCloseTo(truth.f, 9);
    // 任意点映射一致
    closeTo(applyAffine(m, { x: 999, y: 555 }), ...(() => {
      const q = applyAffine(truth, { x: 999, y: 555 });
      return [q.x, q.y] as [number, number];
    })());
  });

  it('可见光三点共线时抛错', () => {
    const line: [Point, Point, Point] = [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
      { x: 200, y: 200 },
    ];
    const ok: [Point, Point, Point] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 0, y: 100 },
    ];
    expect(() => solveAffine(line, ok)).toThrow('共线');
  });

  it('求逆后与正变换互逆', () => {
    const m = skewMatrix({ thetaDeg: 2.8, scale: 1.012, tx: 41, ty: -27 }, 2560, 1280);
    const inv = invertAffine(m)!;
    expect(inv).not.toBeNull();
    const p = { x: 1234, y: 567 };
    const round = applyAffine(inv, applyAffine(m, p));
    closeTo(round, p.x, p.y, 1e-6);
  });

  it('恒等矩阵可逆且仍为单位阵；奇异矩阵返回 null', () => {
    expect(invertAffine({ a: 1, b: 2, c: 2, d: 4, e: 0, f: 0 })).toBeNull();
    const inv = invertAffine(IDENTITY)!;
    expect(inv.a).toBe(1);
    expect(inv.d).toBe(1);
    expect(inv.b).toBe(0);
    expect(inv.c).toBe(0);
    expect(inv.e).toBe(0);
    expect(inv.f).toBe(0);
  });
});

describe('共线判定与面积', () => {
  it('水平/垂直/斜线三点均判共线', () => {
    expect(collinear({ x: 0, y: 5 }, { x: 10, y: 5 }, { x: 20, y: 5 })).toBe(true);
    expect(collinear({ x: 3, y: 0 }, { x: 3, y: 8 }, { x: 3, y: 99 })).toBe(true);
    expect(collinear({ x: 0, y: 0 }, { x: 50, y: 50 }, { x: 100, y: 100 })).toBe(true);
    expect(collinear({ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 0, y: 50 })).toBe(false);
  });

  it('doubledArea 符号表示绕向', () => {
    const ccw = doubledArea({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 });
    expect(ccw).toBeGreaterThan(0);
    expect(doubledArea({ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 0 })).toBe(-ccw);
  });
});

describe('矩阵复合与包围盒', () => {
  it('composeAffine(m, n) = m∘n', () => {
    const m = translation(10, 20);
    const n = { a: 2, b: 0, c: 0, d: 3, e: 0, f: 0 };
    const p = { x: 5, y: 7 };
    closeTo(
      applyAffine(composeAffine(m, n), p),
      ...(() => {
        const q = applyAffine(m, applyAffine(n, p));
        return [q.x, q.y] as [number, number];
      })(),
    );
  });

  it('transformedAABB 覆盖旋转后的平行四边形', () => {
    const m = skewMatrix({ thetaDeg: 30, scale: 1, tx: 0, ty: 0 }, 200, 100);
    const rect = { x: 0, y: 0, w: 200, h: 100 };
    const box = transformedAABB(rect, m);
    // 旋转 30° 后 AABB 必大于原矩形，且包含全部角点
    expect(box.w).toBeGreaterThan(200);
    expect(box.h).toBeGreaterThan(100);
    for (const c of [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 0, y: 100 },
      { x: 200, y: 100 },
    ]) {
      const q = applyAffine(m, c);
      expect(q.x).toBeGreaterThanOrEqual(box.x - 1e-9);
      expect(q.x).toBeLessThanOrEqual(box.x + box.w + 1e-9);
      expect(q.y).toBeGreaterThanOrEqual(box.y - 1e-9);
      expect(q.y).toBeLessThanOrEqual(box.y + box.h + 1e-9);
    }
  });

  it('matrix 为 null 时 AABB 即原矩形（恒等）', () => {
    const rect = { x: 10, y: 20, w: 30, h: 40 };
    expect(transformedAABB(rect, null)).toEqual(rect);
  });
});

describe('skewMatrix（样图失真参数）', () => {
  it('绕图幅中心旋转：中心点仅受平移影响', () => {
    const m = skewMatrix({ thetaDeg: 2.8, scale: 1.012, tx: 41, ty: -27 }, 2560, 1280);
    const c = applyAffine(m, { x: 1280, y: 640 });
    // 中心 (1280, 640) -> 中心 + 平移
    closeTo(c, 1280 + 41, 640 - 27, 1e-6);
  });

  it('无旋转无缩放时退化为纯平移', () => {
    const m = skewMatrix({ thetaDeg: 0, scale: 1, tx: 5, ty: -3 }, 1000, 500);
    closeTo(applyAffine(m, { x: 100, y: 200 }), 105, 197, 1e-9);
  });
});
