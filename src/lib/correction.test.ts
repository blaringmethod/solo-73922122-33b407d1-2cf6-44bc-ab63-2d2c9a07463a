import { describe, expect, it } from 'vitest';
import { SCROLLS, getScroll } from '../data/scrolls';
import { CorrectionStore, demoPairsFor, skewDistortion, validatePairs } from './correction';
import { applyAffine } from './affine';
import type { PointPair } from './correction';

const scrollC = getScroll('juan-c');
const scrollA = SCROLLS[0];

function validPairs(): PointPair[] {
  return [
    { visible: { x: 256, y: 256 }, ir: { x: 300, y: 230 } },
    { visible: { x: 2304, y: 256 }, ir: { x: 2360, y: 220 } },
    { visible: { x: 256, y: 1024 }, ir: { x: 290, y: 1000 } },
  ];
}

describe('validatePairs：共线与越界', () => {
  it('合法三点对通过', () => {
    expect(validatePairs(scrollC, validPairs())).toBeNull();
  });

  it('可见光三点共线 -> 拒绝并说明', () => {
    const pairs: PointPair[] = [
      { visible: { x: 0, y: 0 }, ir: { x: 10, y: 10 } },
      { visible: { x: 100, y: 100 }, ir: { x: 110, y: 90 } },
      { visible: { x: 200, y: 200 }, ir: { x: 210, y: 190 } },
    ];
    expect(validatePairs(scrollC, pairs)).toContain('可见光侧三点共线');
  });

  it('红外三点共线 -> 拒绝并说明', () => {
    const pairs: PointPair[] = [
      { visible: { x: 100, y: 100 }, ir: { x: 0, y: 0 } },
      { visible: { x: 500, y: 100 }, ir: { x: 100, y: 100 } },
      { visible: { x: 100, y: 500 }, ir: { x: 200, y: 200 } },
    ];
    expect(validatePairs(scrollC, pairs)).toContain('红外侧三点共线');
  });

  it('可见光坐标越界 -> 拒绝并给出图幅范围', () => {
    const pairs = validPairs();
    pairs[0].visible = { x: -5, y: 100 };
    expect(validatePairs(scrollC, pairs)).toContain('越界');
    pairs[0].visible = { x: scrollC.width + 1, y: 100 };
    expect(validatePairs(scrollC, pairs)).toContain('越界');
  });

  it('红外坐标越界 -> 拒绝', () => {
    const pairs = validPairs();
    pairs[1].ir = { x: 100, y: scrollC.height + 30 };
    expect(validatePairs(scrollC, pairs)).toContain('红外第 2 点');
    expect(validatePairs(scrollC, pairs)).toContain('越界');
  });

  it('非数字坐标 -> 拒绝', () => {
    const pairs = validPairs();
    pairs[2].ir = { x: NaN, y: 100 };
    expect(validatePairs(scrollC, pairs)).toContain('无效坐标');
  });
});

describe('CorrectionStore：按卷生效与保留旧值', () => {
  it('应用成功后按卷各自保存', () => {
    const store = new CorrectionStore();
    const r = store.apply(scrollC, validPairs());
    expect(r.ok).toBe(true);
    expect(store.get('juan-c')).not.toBeNull();
    expect(store.get('juan-a')).toBeNull(); // 别的卷不受影响
    expect(store.matrixFor('juan-a')).toBeNull();
  });

  it('非法输入保留上次生效的校正', () => {
    const store = new CorrectionStore();
    const first = store.apply(scrollC, validPairs());
    expect(first.ok).toBe(true);
    const before = store.get('juan-c')!;

    // 第二次提交共线点 -> 拒绝，旧校正不变
    const bad: PointPair[] = [
      { visible: { x: 0, y: 0 }, ir: { x: 0, y: 0 } },
      { visible: { x: 1, y: 1 }, ir: { x: 1, y: 1 } },
      { visible: { x: 2, y: 2 }, ir: { x: 2, y: 2 } },
    ];
    const r = store.apply(scrollC, bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('共线');
    expect(store.get('juan-c')).toBe(before); // 同一对象，未被改写
  });

  it('首次即非法 -> 保持未校正', () => {
    const store = new CorrectionStore();
    const bad = validPairs();
    bad[0].visible = { x: -1, y: 0 };
    expect(store.apply(scrollC, bad).ok).toBe(false);
    expect(store.get('juan-c')).toBeNull();
  });

  it('清除后回到未校正', () => {
    const store = new CorrectionStore();
    store.apply(scrollC, validPairs());
    store.clear('juan-c');
    expect(store.get('juan-c')).toBeNull();
  });
});

describe('推荐同名点（演示数据）', () => {
  it('错位卷推荐点解出的矩阵与失真矩阵一致（亚像素）', () => {
    const pairs = demoPairsFor(scrollC);
    expect(pairs).toHaveLength(3);
    expect(validatePairs(scrollC, pairs)).toBeNull();
    const store = new CorrectionStore();
    const r = store.apply(scrollC, pairs);
    expect(r.ok).toBe(true);
    const truth = skewDistortion(scrollC)!;
    // 用若干抽查点对比：解出的矩阵 ≈ 失真矩阵（推荐点保留 1 位小数，误差应 <0.5px）
    for (const p of [
      { x: 0, y: 0 },
      { x: 1280, y: 640 },
      { x: 2559, y: 1279 },
      { x: 768, y: 512 },
    ]) {
      const a = applyAffine(r.ok ? r.correction.matrix : truth, p);
      const b = applyAffine(truth, p);
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(0.5);
    }
  });

  it('对齐卷推荐点为恒等三点对', () => {
    const pairs = demoPairsFor(scrollA);
    expect(validatePairs(scrollA, pairs)).toBeNull();
    for (const p of pairs) {
      expect(p.ir).toEqual(p.visible);
    }
  });
});
