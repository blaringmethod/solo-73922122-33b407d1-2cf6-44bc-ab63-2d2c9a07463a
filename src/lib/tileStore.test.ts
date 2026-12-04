import { describe, expect, it, vi } from 'vitest';
import { SCROLLS } from '../data/scrolls';
import type { LayerId } from '../data/scrolls';
import { TileStore } from './tileStore';
import type { TileLoader, TileRequest } from './loader';
import { MarkStore } from './marks';

interface FakeBitmap {
  token: string;
  width: number;
  height: number;
  close: () => void;
}

interface Pending {
  req: TileRequest;
  resolve: (b: FakeBitmap) => void;
  reject: (e: unknown) => void;
}

/**
 * 可控加载器：可决定每个请求何时成功/失败，
 * 并记录 abort，用于精确复现“迟到”“缺块”“重试”。
 */
class FakeLoader implements TileLoader {
  pending: Pending[] = [];
  calls: Array<{ scrollId: string; layer: LayerId; col: number; row: number }> = [];
  failOnce = new Set<string>();
  aborted = 0;

  load(req: TileRequest): Promise<ImageBitmap> {
    this.calls.push({ scrollId: req.scrollId, layer: req.layer, col: req.col, row: req.row });
    return new Promise((resolve, reject) => {
      const entry: Pending = { req, resolve, reject };
      this.pending.push(entry);
      req.signal.addEventListener(
        'abort',
        () => {
          this.aborted++;
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
    });
  }

  /** 弹出指定块的在途请求（按层 + col_row）。 */
  take(layer: LayerId, col: number, row: number): Pending | undefined {
    const idx = this.pending.findIndex(
      (p) => p.req.layer === layer && p.req.col === col && p.req.row === row,
    );
    if (idx < 0) return undefined;
    const [p] = this.pending.splice(idx, 1);
    return p;
  }

  flush(): void {
    const all = [...this.pending];
    this.pending = [];
    for (const p of all) {
      const key = `${p.req.layer}|${p.req.col}_${p.req.row}`;
      if (this.failOnce.delete(key)) {
        const err = new Error('模拟缺块');
        err.name = 'TileMissingError';
        p.reject(err);
      } else {
        p.resolve({
          token: `${p.req.scrollId}:${p.req.layer}:${p.req.col}_${p.req.row}`,
          width: 256,
          height: 256,
          close: () => {},
        });
      }
    }
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const scrollA = SCROLLS[0];
const scrollB = SCROLLS[1];

describe('TileStore：加载、就绪与去重', () => {
  it('视口同步只请求相交块及外一圈，两图层都请求', () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    // 视口严格落在块(0,0)内部，外一圈 -> col 0..1, row 0..1
    store.syncViewport({ x: 10, y: 10, w: 50, h: 50 });
    const visibleCols = new Set(
      loader.calls.filter((c) => c.layer === 'visible').map((c) => `${c.col}_${c.row}`),
    );
    const irCols = new Set(
      loader.calls.filter((c) => c.layer === 'ir').map((c) => `${c.col}_${c.row}`),
    );
    // 视口仅块(0,0)，外一圈 -> col 0..1, row 0..1
    expect(visibleCols.size).toBe(4);
    expect(visibleCols.has('0_0')).toBe(true);
    expect(visibleCols.has('1_1')).toBe(true);
    expect(irCols.size).toBe(4);
  });

  it('同一块在途时不重复请求，成功后状态为 ready', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 });
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 });
    const firstCount = loader.calls.length;
    loader.flush();
    await tick();
    expect(loader.calls.length).toBe(firstCount); // 无重复请求
    expect(store.getTile('visible', 0, 0).status).toBe('ready');
    expect((store.getTile('visible', 0, 0).bitmap as FakeBitmap | null)?.token).toBe(
      `${scrollA.id}:visible:0_0`,
    );
  });
});

describe('TileStore：缺块与重试（同窗缺块后重试）', () => {
  it('失败标记 missing 且不可落标；重试成功后可落标', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    loader.failOnce.add('visible|0_0');
    loader.failOnce.add('ir|0_0');
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 });
    loader.flush();
    await tick();

    expect(store.getTile('visible', 0, 0).status).toBe('missing');
    expect(store.getTile('ir', 0, 0).status).toBe('missing');

    const lens = { open: true, centerX: 50, centerY: 50, centerTile: { col: 0, row: 0 } };
    // 缺块时：两层都不齐，不能落标
    expect(store.canPlaceMark({ x: 50, y: 50 }, lens)).toContain('未就绪');

    // 重试（不再强制失败）——观察窗所在位置两层恢复后照常落标
    store.retryTile('visible', { col: 0, row: 0 });
    store.retryTile('ir', { col: 0, row: 0 });
    loader.flush();
    await tick();
    expect(store.getTile('visible', 0, 0).status).toBe('ready');
    expect(store.getTile('ir', 0, 0).status).toBe('ready');
    expect(store.canPlaceMark({ x: 50, y: 50 }, lens)).toBeNull();
  });

  it('retryAllMissing 只重试 missing 块', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    loader.failOnce.add('ir|1_1');
    store.syncViewport({ x: 0, y: 0, w: scrollA.tileSize, h: scrollA.tileSize });
    loader.flush();
    await tick();
    expect(store.getTile('ir', 1, 1).status).toBe('missing');
    const retried = store.retryAllMissing('both');
    expect(retried).toContainEqual({ col: 1, row: 1 });
    loader.flush();
    await tick();
    expect(store.getTile('ir', 1, 1).status).toBe('ready');
  });

  it('缺块不会被常规同步静默自动重试，只响应显式重试', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    loader.failOnce.add('ir|0_0');
    store.syncViewport({ x: 10, y: 10, w: 50, h: 50 });
    loader.flush();
    await tick();
    expect(store.getTile('ir', 0, 0).status).toBe('missing');
    const callsAfterFail = loader.calls.length;

    // 再来若干次常规同步：缺块保持 missing，且不产生新请求
    for (let i = 0; i < 5; i++) store.syncViewport({ x: 10, y: 10, w: 50, h: 50 });
    expect(store.getTile('ir', 0, 0).status).toBe('missing');
    expect(loader.calls.length).toBe(callsAfterFail);

    // 显式重试后才重新发起请求并恢复
    store.retryTile('ir', { col: 0, row: 0 });
    expect(loader.calls.length).toBe(callsAfterFail + 1);
    loader.flush();
    await tick();
    expect(store.getTile('ir', 0, 0).status).toBe('ready');
  });

  it('missingIn 只汇报相交区域（含外一圈）的缺块', async () => {    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    loader.failOnce.add('visible|2_2');
    // 先把 (2,2) 加载出来制造 missing
    store.syncViewport({ x: 2 * 256, y: 2 * 256, w: 1, h: 1 });
    loader.flush();
    await tick();
    const near = store.missingIn({ x: 2 * 256, y: 2 * 256, w: 1, h: 1 }, 'visible');
    expect(near.some((m) => m.coord.col === 2 && m.coord.row === 2)).toBe(true);
    const far = store.missingIn({ x: 0, y: 0, w: 1, h: 1 }, 'visible');
    expect(far.some((m) => m.coord.col === 2 && m.coord.row === 2)).toBe(false);
  });
});

describe('TileStore：换卷后旧图迟到（核心竞态）', () => {
  it('换卷中止旧请求，迟到的成功响应被丢弃，不串卷不错位', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 }); // 卷A 块(0,0) 在途
    const sessionBefore = store.getSessionId();

    // 立即换卷：旧请求被 abort，会话代号 +1，缓存清空
    store.switchScroll(scrollB);
    expect(store.getSessionId()).toBe(sessionBefore + 1);
    expect(loader.aborted).toBeGreaterThan(0);
    expect(store.getScroll().id).toBe(scrollB.id);
    expect(store.getTile('visible', 0, 0).status).toBe('idle');

    // 旧请求若无视 abort 仍然“迟到”成功（模拟未取消的底层任务）
    const stale = loader.take('visible', 0, 0);
    expect(stale).toBeDefined();
    stale!.resolve({ token: 'STALE-A-BITMAP', width: 256, height: 256, close: () => {} });
    await tick();

    // 迟到位图绝不能写进卷B缓存
    const entry = store.getTile('visible', 0, 0);
    expect(entry.status).not.toBe('ready');
    expect(entry.bitmap).toBeNull();
  });

  it('迟到的失败响应也不会把新卷位置标成 missing', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 });
    store.switchScroll(scrollB);

    const stale = loader.take('ir', 0, 0);
    stale!.reject(Object.assign(new Error('迟到的失败'), { name: 'TileMissingError' }));
    await tick();
    expect(store.getTile('ir', 0, 0).status).toBe('idle');
    // 缺图位置不可落标（而不是被错误标记）
    const lens = { open: true, centerX: 10, centerY: 10, centerTile: { col: 0, row: 0 } };
    expect(store.canPlaceMark({ x: 10, y: 10 }, lens)).not.toBeNull();
  });

  it('新会话正常加载不受旧会话影响', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 });
    store.switchScroll(scrollB);
    // 清空旧在途，模拟底层任务已随 abort 结束
    loader.pending = [];
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 });
    loader.flush();
    await tick();
    expect(store.getTile('visible', 0, 0).status).toBe('ready');
    expect((store.getTile('visible', 0, 0).bitmap as FakeBitmap | null)?.token).toBe(
      `${scrollB.id}:visible:0_0`,
    );
  });
});

describe('TileStore：落标资格规则', () => {
  async function readyStore(loader: FakeLoader): Promise<TileStore> {
    const store = new TileStore(scrollA, loader);
    store.syncViewport({ x: 0, y: 0, w: scrollA.tileSize * 2, h: scrollA.tileSize * 2 });
    loader.flush();
    await tick();
    return store;
  }

  it('未打开观察窗不能落标', async () => {
    const store = await readyStore(new FakeLoader());
    expect(store.canPlaceMark({ x: 50, y: 50 }, null)).toContain('观察窗');
  });

  it('观察窗与落标点不在同一分块不能落标', async () => {
    const store = await readyStore(new FakeLoader());
    const lens = { open: true, centerX: 300, centerY: 50, centerTile: { col: 1, row: 0 } };
    expect(store.canPlaceMark({ x: 50, y: 50 }, lens)).toContain('同一位置');
  });

  it('可见光与红外同位置均就绪时可以落标', async () => {
    const store = await readyStore(new FakeLoader());
    const lens = { open: true, centerX: 50, centerY: 50, centerTile: { col: 0, row: 0 } };
    expect(store.canPlaceMark({ x: 60, y: 60 }, lens)).toBeNull();
  });

  it('红外缺块但可见光就绪仍不可落标', async () => {
    const loader = new FakeLoader();
    loader.failOnce.add('ir|0_0');
    const store = new TileStore(scrollA, loader);
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 });
    loader.flush();
    await tick();
    expect(store.getTile('visible', 0, 0).status).toBe('ready');
    const lens = { open: true, centerX: 50, centerY: 50, centerTile: { col: 0, row: 0 } };
    expect(store.canPlaceMark({ x: 50, y: 50 }, lens)).toContain('红外');
  });
});

describe('TileStore：仿射校正下的取块与落标', () => {
  /** 平移校正：可见光 (x,y) -> 红外 (x+300, y-20) */
  const shift = { a: 1, b: 0, c: 0, d: 1, e: 300, f: -20 };

  it('ensureIrForLens 按校正后的覆盖区请求红外原图块', () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    // 观察窗中心 (400, 400)，视野半宽 128 -> 可见光区域 (272..528, 272..528)
    // 经平移 (300, -20) -> 红外区域 (572..828, 252..508)，跨块 (2..3, 0..1)
    store.ensureIrForLens({ x: 400, y: 400 }, 128, shift);
    const irCalls = new Set(
      loader.calls.filter((c) => c.layer === 'ir').map((c) => `${c.col}_${c.row}`),
    );
    // 覆盖区相交块（含外一圈预取）应包含 (2,0) 与 (3,1)，不含未平移时的 (1,1)
    expect(irCalls.has('2_0')).toBe(true);
    expect(irCalls.has('3_1')).toBe(true);
    expect(irCalls.has('0_0')).toBe(false);
    // 不请求可见光层
    expect(loader.calls.some((c) => c.layer === 'visible')).toBe(false);
  });

  it('校正后落标看取样点所在块：邻近块缺失不妨碍', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    // 让可见光 (1,1) 与红外 (2,1) 就绪；红外 (1,1)（未校准时会看的块）缺失
    loader.failOnce.add('ir|1_1');
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 }); // col/row 0..1
    store.ensureIrForLens({ x: 400, y: 400 }, 128, shift); // 红外 (2,1) 等
    loader.flush();
    await tick();
    expect(store.getTile('visible', 1, 1).status).toBe('ready');
    expect(store.getTile('ir', 1, 1).status).toBe('missing'); // 邻近块缺失
    expect(store.getTile('ir', 2, 1).status).toBe('ready'); // 取样块就绪

    // 窗心 (400,400) 经平移 -> (700, 380) -> 红外块 (2, 1)
    const lens = { open: true, centerX: 400, centerY: 400, centerTile: { col: 1, row: 1 } };
    expect(store.irSamplePoint({ x: 400, y: 400 }, shift)).toEqual({ col: 2, row: 1 });
    // 取样块就绪 -> 可落标；邻近的 ir(1,1) 缺块不妨碍
    expect(store.canPlaceMark({ x: 400, y: 400 }, lens, shift)).toBeNull();
    // 不传校正（恒等）时看的是 ir(1,1) -> 缺失，不可落标
    expect(store.canPlaceMark({ x: 400, y: 400 }, lens)).toContain('红外');
  });

  it('取样块缺失时不可落标，重试就绪后可落标', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    loader.failOnce.add('ir|2_1');
    store.syncViewport({ x: 0, y: 0, w: 1, h: 1 });
    store.ensureIrForLens({ x: 400, y: 400 }, 128, shift);
    loader.flush();
    await tick();
    expect(store.getTile('ir', 2, 1).status).toBe('missing');
    const lens = { open: true, centerX: 400, centerY: 400, centerTile: { col: 1, row: 1 } };
    expect(store.canPlaceMark({ x: 400, y: 400 }, lens, shift)).toContain('缺失');

    store.retryTile('ir', { col: 2, row: 1 });
    loader.flush();
    await tick();
    expect(store.getTile('ir', 2, 1).status).toBe('ready');
    expect(store.canPlaceMark({ x: 400, y: 400 }, lens, shift)).toBeNull();
  });

  it('取样位置映射出界时不可落标并提示出界', async () => {
    const loader = new FakeLoader();
    const store = new TileStore(scrollA, loader);
    store.syncViewport({ x: 0, y: 0, w: scrollA.tileSize, h: scrollA.tileSize });
    loader.flush();
    await tick();
    // 窗心靠近顶边：y=10，平移 -20 -> 取样 y=-10 出界
    const lens = { open: true, centerX: 100, centerY: 10, centerTile: { col: 0, row: 0 } };
    expect(store.irSamplePoint({ x: 100, y: 10 }, shift)).toBeNull();
    expect(store.canPlaceMark({ x: 100, y: 10 }, lens, shift)).toContain('映射出界');
  });
});

describe('MarkStore：复查单跨卷与回位', () => {
  it('标记快照卷与坐标，可按卷过滤并删除', () => {
    const marks = new MarkStore();
    marks.add({
      scrollId: scrollA.id,
      x: 100,
      y: 200,
      tile: { col: 0, row: 0 },
      note: '复查点 1',
    });
    marks.add({
      scrollId: scrollB.id,
      x: 300,
      y: 50,
      tile: { col: 1, row: 0 },
      note: '复查点 2',
    });
    expect(marks.byScroll(scrollA.id)).toHaveLength(1);
    expect(marks.all()).toHaveLength(2);
    expect(marks.hasMarkAt(scrollA.id, { col: 0, row: 0 })).toBe(true);
    const id = marks.all()[0].id;
    marks.remove(id);
    expect(marks.all()).toHaveLength(1);
  });

  it('订阅者在增删时收到通知', () => {
    const marks = new MarkStore();
    const fn = vi.fn();
    marks.subscribe(fn);
    marks.add({ scrollId: scrollA.id, x: 1, y: 1, tile: { col: 0, row: 0 }, note: 'x' });
    marks.remove(marks.all()[0].id);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
