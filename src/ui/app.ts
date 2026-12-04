import { SCROLLS, getScroll } from '../data/scrolls';
import type { ScrollSpec } from '../data/scrolls';
import {
  clamp,
  fitView,
  screenToWorld,
  tileAt,
  worldToScreen,
  type Point,
  type ViewTransform,
} from '../lib/geometry';
import { MarkStore, type Mark } from '../lib/marks';
import { FaultSimulator, BrowserTileLoader } from '../lib/faultSim';
import { TileStore, type LensState } from '../lib/tileStore';
import { drawLens, drawStage, viewWorldRect, LENS_SIZE } from './renderer';

const MIN_SCALE = 0.05;
const MAX_SCALE = 8;

export class ReviewApp {
  private readonly stage = document.getElementById('stage') as HTMLElement;
  private readonly canvas = document.getElementById('main-canvas') as HTMLCanvasElement;
  private readonly ctx = this.canvas.getContext('2d')!;
  private readonly lensEl = document.getElementById('lens') as HTMLElement;
  private readonly lensCanvas = document.getElementById('lens-canvas') as HTMLCanvasElement;
  private readonly lensOverlay = document.getElementById('lens-overlay') as HTMLElement;
  private readonly lensCoords = document.getElementById('lens-coords') as HTMLElement;
  private readonly eligibilityEl = document.getElementById('eligibility') as HTMLElement;
  private readonly toastEl = document.getElementById('toast') as HTMLElement;
  private readonly markListEl = document.getElementById('mark-list') as HTMLElement;
  private readonly tileStatusEl = document.getElementById('tile-status') as HTMLElement;
  private readonly lensBtn = document.getElementById('btn-lens') as HTMLButtonElement;

  private readonly fault = new FaultSimulator();
  private readonly store: TileStore;
  private readonly marks = new MarkStore();

  private view: ViewTransform;
  private lens: LensState = { open: false, centerX: 0, centerY: 0, centerTile: { col: -1, row: -1 } };
  private pointer: Point = { x: 0, y: 0 };
  private pointerInside = false;
  private panning = false;
  private panLast: Point = { x: 0, y: 0 };
  private dpr = Math.min(window.devicePixelRatio || 1, 2);
  private rafId = 0;
  private toastTimer = 0;
  private highlight: { col: number; row: number; until: number } | null = null;

  constructor() {
    this.store = new TileStore(SCROLLS[0], new BrowserTileLoader(this.fault));
    this.view = fitView(
      this.store.getScroll().width,
      this.store.getScroll().height,
      this.stage.clientWidth,
      this.stage.clientHeight,
    );
    this.bindCanvas();
    this.bindToolbar();
    this.bindFaultPanel();
    this.store.subscribe(() => this.scheduleFrame());
    this.marks.subscribe(() => {
      this.renderMarkList();
      this.scheduleFrame();
    });

    new ResizeObserver(() => this.resize()).observe(this.stage);
    this.resize();
    this.renderTabs();
    this.renderMarkList();
    this.syncViewport();
    this.scheduleFrame();
  }

  /* ---------------- 尺寸与帧 ---------------- */

  /** 自测/调试用只读访问器 */
  get tileStore(): TileStore {
    return this.store;
  }

  get markStore(): MarkStore {
    return this.marks;
  }

  get faultSimulator(): FaultSimulator {
    return this.fault;
  }

  get currentView(): ViewTransform {
    return this.view;
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.stage;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.scheduleFrame();
  }

  private scheduleFrame(): void {
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      this.frame();
    });
  }

  private frame(): void {
    const w = this.stage.clientWidth;
    const h = this.stage.clientHeight;
    const scroll = this.store.getScroll();

    // 每帧重新同步：只请求视口相交块 + 外一圈（store 内部去重）
    this.syncViewport();

    drawStage(this.ctx, this.store, this.marks.byScroll(scroll.id), this.view, w, h, this.dpr);
    this.drawHighlight();
    this.drawLens();
    this.updateEligibility();
    this.updateTileStatus();
  }

  private syncViewport(): void {
    const w = this.stage.clientWidth;
    const h = this.stage.clientHeight;
    this.store.syncViewport(viewWorldRect(this.view, w, h));
    if (this.lens.open) {
      const ts = this.store.getScroll().tileSize;
      this.store.ensureIrAround({
        x: this.lens.centerX - ts * 1.5,
        y: this.lens.centerY - ts * 1.5,
        w: ts * 3,
        h: ts * 3,
      });
    }
  }

  /* ---------------- 画布交互 ---------------- */

  private bindCanvas(): void {
    this.canvas.addEventListener('pointerdown', (e) => {
      this.panning = true;
      this.panLast = { x: e.clientX, y: e.clientY };
      this.canvas.classList.add('panning');
      this.canvas.setPointerCapture(e.pointerId);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.stage.getBoundingClientRect();
      this.pointer = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      this.pointerInside = true;

      if (this.panning) {
        const dx = e.clientX - this.panLast.x;
        const dy = e.clientY - this.panLast.y;
        this.panLast = { x: e.clientX, y: e.clientY };
        this.view = { ...this.view, offsetX: this.view.offsetX + dx, offsetY: this.view.offsetY + dy };
      }
      this.updateLensCenter();
      this.positionLens();
      this.scheduleFrame();
    });

    this.canvas.addEventListener('pointerup', (e) => {
      this.panning = false;
      this.canvas.classList.remove('panning');
      this.canvas.releasePointerCapture(e.pointerId);
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.pointerInside = false;
      this.lensEl.hidden = true;
    });

    this.canvas.addEventListener('pointerenter', () => {
      this.pointerInside = true;
      if (this.lens.open) this.lensEl.hidden = false;
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        this.zoomAt(this.pointer, factor);
      },
      { passive: false },
    );

    this.canvas.addEventListener('dblclick', (e) => {
      const rect = this.stage.getBoundingClientRect();
      const p = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      this.pointer = p;
      this.updateLensCenter();
      this.placeMarkAt(screenToWorld(p, this.view));
    });
  }

  private zoomAt(anchor: Point, factor: number): void {
    const before = screenToWorld(anchor, this.view);
    const scale = clamp(this.view.scale * factor, MIN_SCALE, MAX_SCALE);
    this.view = {
      scale,
      offsetX: anchor.x - before.x * scale,
      offsetY: anchor.y - before.y * scale,
    };
    this.updateLensCenter();
    this.scheduleFrame();
  }

  /* ---------------- 观察窗 ---------------- */

  private updateLensCenter(): void {
    const world = screenToWorld(this.pointer, this.view);
    const ts = this.store.getScroll().tileSize;
    this.lens = {
      ...this.lens,
      centerX: world.x,
      centerY: world.y,
      centerTile: tileAt(world.x, world.y, ts),
    };
  }

  private positionLens(): void {
    if (!this.lens.open || !this.pointerInside) {
      this.lensEl.hidden = true;
      return;
    }
    this.lensEl.hidden = false;
    const stageW = this.stage.clientWidth;
    const stageH = this.stage.clientHeight;
    let x = this.pointer.x + 22;
    let y = this.pointer.y + 22;
    if (x + LENS_SIZE > stageW - 8) x = this.pointer.x - LENS_SIZE - 22;
    if (y + LENS_SIZE + 26 > stageH - 8) y = this.pointer.y - LENS_SIZE - 22;
    this.lensEl.style.left = `${Math.max(8, x)}px`;
    this.lensEl.style.top = `${Math.max(8, y)}px`;
  }

  private drawLens(): void {
    if (!this.lens.open || !this.pointerInside) return;
    const { centerMissing, centerTile } = drawLens(
      this.lensCanvas,
      this.store,
      { x: this.lens.centerX, y: this.lens.centerY },
      this.dpr,
    );
    const scroll = this.store.getScroll();
    this.lensCoords.textContent =
      `${scroll.name} · 块[${centerTile.col}, ${centerTile.row}] · ` +
      `(${Math.round(this.lens.centerX)}, ${Math.round(this.lens.centerY)})`;

    const inBounds =
      centerTile.col >= 0 &&
      centerTile.row >= 0 &&
      centerTile.col < scroll.cols &&
      centerTile.row < scroll.rows;
    if (!inBounds) {
      this.lensOverlay.hidden = false;
      this.lensOverlay.textContent = '指针已超出卷轴范围';
      return;
    }
    const entry = this.store.getTile('ir', centerTile.col, centerTile.row);
    if (entry.status === 'missing') {
      this.lensOverlay.hidden = false;
      this.lensOverlay.textContent = `红外缺块 [${centerTile.col},${centerTile.row}]，请重试；该位置暂不可落标`;
    } else if (centerMissing) {
      this.lensOverlay.hidden = false;
      this.lensOverlay.textContent = '红外图块加载中…';
    } else {
      this.lensOverlay.hidden = true;
    }
  }

  /* ---------------- 落标 ---------------- */

  private updateEligibility(): void {
    if (!this.pointerInside) {
      this.eligibilityEl.className = 'eligibility';
      this.eligibilityEl.textContent = '移入画面开始复查';
      return;
    }
    const world = screenToWorld(this.pointer, this.view);
    const reason = this.store.canPlaceMark(world, this.lens.open ? this.lens : null);
    if (reason === null) {
      this.eligibilityEl.className = 'eligibility ok';
      this.eligibilityEl.textContent = '可落标：可见光已就绪，观察窗正显示同卷同位置红外图';
    } else {
      this.eligibilityEl.className = 'eligibility no';
      this.eligibilityEl.textContent = `不可落标：${reason}`;
    }
  }

  private placeMarkAt(world: Point): void {
    const reason = this.store.canPlaceMark(world, this.lens.open ? this.lens : null);
    if (reason !== null) {
      this.toast(reason);
      return;
    }
    const ts = this.store.getScroll().tileSize;
    const scroll = this.store.getScroll();
    const n = this.marks.all().length + 1;
    this.marks.add({
      scrollId: scroll.id,
      x: world.x,
      y: world.y,
      tile: tileAt(world.x, world.y, ts),
      note: `复查点 ${n}`,
    });
    this.highlight = { ...tileAt(world.x, world.y, ts), until: performance.now() + 2500 };
    this.toast(`已落标：复查点 ${n}`, false);
  }

  private drawHighlight(): void {
    if (!this.highlight) return;
    if (performance.now() > this.highlight.until) {
      this.highlight = null;
      return;
    }
    const ts = this.store.getScroll().tileSize;
    const p0 = worldToScreen({ x: this.highlight.col * ts, y: this.highlight.row * ts }, this.view);
    this.ctx.save();
    this.ctx.strokeStyle = '#f4e4bd';
    this.ctx.lineWidth = 3;
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.strokeRect(p0.x, p0.y, ts * this.view.scale, ts * this.view.scale);
    this.ctx.restore();
  }

  /* ---------------- 工具栏 ---------------- */

  private bindToolbar(): void {
    document.getElementById('btn-zoom-in')!.addEventListener('click', () =>
      this.zoomAt({ x: this.stage.clientWidth / 2, y: this.stage.clientHeight / 2 }, 1.25),
    );
    document.getElementById('btn-zoom-out')!.addEventListener('click', () =>
      this.zoomAt({ x: this.stage.clientWidth / 2, y: this.stage.clientHeight / 2 }, 1 / 1.25),
    );
    document.getElementById('btn-fit')!.addEventListener('click', () => {
      const s = this.store.getScroll();
      this.view = fitView(s.width, s.height, this.stage.clientWidth, this.stage.clientHeight);
      this.updateLensCenter();
      this.scheduleFrame();
    });

    this.lensBtn.addEventListener('click', () => this.toggleLens());

    document.getElementById('btn-place')!.addEventListener('click', () => {
      const world = this.lens.open
        ? { x: this.lens.centerX, y: this.lens.centerY }
        : screenToWorld(this.pointer, this.view);
      this.placeMarkAt(world);
    });

    document.getElementById('btn-retry-view')!.addEventListener('click', () => {
      const missing = this.store.missingIn(
        viewWorldRect(this.view, this.stage.clientWidth, this.stage.clientHeight),
        'both',
      );
      if (missing.length === 0) {
        this.toast('当前视口没有缺块', false);
        return;
      }
      missing.forEach((m) => this.store.retryTile(m.layer, m.coord));
      this.toast(`已重试 ${missing.length} 个缺块`, false);
    });
  }

  private toggleLens(): void {
    this.lens = { ...this.lens, open: !this.lens.open };
    this.lensBtn.setAttribute('aria-pressed', String(this.lens.open));
    this.lensBtn.textContent = this.lens.open ? '关闭红外观察窗' : '打开红外观察窗';
    if (this.lens.open) {
      this.updateLensCenter();
      this.positionLens();
    } else {
      this.lensEl.hidden = true;
    }
    this.scheduleFrame();
  }

  /* ---------------- 卷切换 / 复查单 ---------------- */

  private renderTabs(): void {
    const host = document.getElementById('scroll-tabs')!;
    host.innerHTML = '';
    for (const s of SCROLLS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = s.name;
      if (s.id === this.store.getScroll().id) btn.classList.add('active');
      btn.addEventListener('click', () => this.switchScroll(s));
      host.appendChild(btn);
    }
  }

  private switchScroll(spec: ScrollSpec): void {
    if (spec.id === this.store.getScroll().id) return;
    // 换卷：中止旧会话全部在途请求，缓存清空，会话代号 +1
    this.store.switchScroll(spec);
    this.view = fitView(spec.width, spec.height, this.stage.clientWidth, this.stage.clientHeight);
    this.updateLensCenter();
    this.renderTabs();
    this.renderMarkList();
    this.syncViewport();
    this.positionLens();
    this.scheduleFrame();
    this.toast(`已切换至 ${spec.name}（旧卷在途请求已中止，迟到响应将被丢弃）`, false);
  }

  private renderMarkList(): void {
    this.markListEl.innerHTML = '';
    const all = this.marks.all();
    if (all.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'mark-empty';
      empty.textContent = '尚无标记。打开观察窗后双击画面落标。';
      this.markListEl.appendChild(empty);
      return;
    }
    for (const m of all) {
      const item = document.createElement('div');
      item.className = 'mark-item';
      const scrollName = getScroll(m.scrollId).name;
      const current = m.scrollId === this.store.getScroll().id;
      item.innerHTML = `
        <div class="mark-title">
          <span>${m.note}${current ? '' : '（别的卷）'}</span>
          <button type="button" data-del="${m.id}">删除</button>
        </div>
        <div class="mark-meta">${scrollName} · 块[${m.tile.col}, ${m.tile.row}] · (${Math.round(m.x)}, ${Math.round(m.y)})</div>
      `;
      item.addEventListener('click', () => this.jumpToMark(m));
      item.querySelector<HTMLButtonElement>('[data-del]')!.addEventListener('click', (e) => {
        e.stopPropagation();
        this.marks.remove(m.id);
      });
      this.markListEl.appendChild(item);
    }
  }

  /** 点复查单条目：回到原卷原处，并把观察窗中心对准该点。 */
  private jumpToMark(m: Mark): void {
    if (m.scrollId !== this.store.getScroll().id) {
      this.store.switchScroll(getScroll(m.scrollId));
      this.renderTabs();
      this.renderMarkList();
    }
    const scale = Math.max(this.view.scale, 0.6);
    this.view = {
      scale,
      offsetX: this.stage.clientWidth / 2 - m.x * scale,
      offsetY: this.stage.clientHeight / 2 - m.y * scale,
    };
    const ts = this.store.getScroll().tileSize;
    this.lens = {
      open: this.lens.open,
      centerX: m.x,
      centerY: m.y,
      centerTile: tileAt(m.x, m.y, ts),
    };
    this.pointer = { x: this.stage.clientWidth / 2, y: this.stage.clientHeight / 2 };
    this.pointerInside = true;
    this.highlight = { ...m.tile, until: performance.now() + 2500 };
    this.positionLens();
    this.syncViewport();
    this.scheduleFrame();
  }

  /* ---------------- 状态面板与故障面板 ---------------- */

  private updateTileStatus(): void {
    const scroll = this.store.getScroll();
    const count = (layer: 'visible' | 'ir') => {
      const c = { ready: 0, loading: 0, missing: 0, idle: 0 };
      for (let row = 0; row < scroll.rows; row++) {
        for (let col = 0; col < scroll.cols; col++) {
          c[this.store.getTile(layer, col, row).status] += 1;
        }
      }
      return c;
    };
    const v = count('visible');
    const ir = count('ir');
    this.tileStatusEl.innerHTML = `
      <div><span class="dot ready"></span>就绪：可见光 ${v.ready} · 红外 ${ir.ready}</div>
      <div><span class="dot loading"></span>加载中：可见光 ${v.loading} · 红外 ${ir.loading}</div>
      <div><span class="dot missing"></span>缺块：可见光 ${v.missing} · 红外 ${ir.missing}</div>
      <div><span class="dot idle"></span>未请求：可见光 ${v.idle} · 红外 ${ir.idle}</div>
      <div style="margin-top:6px">会话代号 #${this.store.getSessionId()}（换卷自增，迟到响应对号入座）</div>
    `;
  }

  private bindFaultPanel(): void {
    const failRate = document.getElementById('fail-rate') as HTMLSelectElement;
    failRate.addEventListener('change', () => {
      this.fault.randomFailRate = Number(failRate.value);
    });

    const latency = document.getElementById('latency') as HTMLInputElement;
    const latencyVal = document.getElementById('latency-val') as HTMLElement;
    latency.addEventListener('input', () => {
      this.fault.latencyMs = Number(latency.value);
      latencyVal.textContent = `${latency.value} ms`;
    });

    document.getElementById('btn-fail-visible')!.addEventListener('click', () => {
      this.fault.forceNextFail('visible');
      this.toast('下一个新请求的可见光块将缺块一次；请平移到未加载区域或换卷触发，再用“重试视口缺块”恢复', false);
    });
    document.getElementById('btn-fail-ir')!.addEventListener('click', () => {
      this.fault.forceNextFail('ir');
      this.toast('下一个新请求的红外块将缺块一次；打开观察窗移到未加载区域触发，再重试恢复', false);
    });
    document.getElementById('btn-retry-all')!.addEventListener('click', () => {
      const retried = this.store.retryAllMissing('both');
      this.toast(retried.length ? `已重试全部 ${retried.length} 个缺块` : '当前没有缺块', !retried.length);
    });
  }

  private toast(message: string, danger = true): void {
    this.toastEl.textContent = message;
    this.toastEl.hidden = false;
    this.toastEl.style.background = danger
      ? 'rgba(217, 112, 98, 0.95)'
      : 'rgba(70, 110, 60, 0.95)';
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.hidden = true;
    }, 3600);
  }
}
