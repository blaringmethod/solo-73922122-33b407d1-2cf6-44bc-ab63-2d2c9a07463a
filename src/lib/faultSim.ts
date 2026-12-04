import type { LayerId } from '../data/scrolls';
import { tileUrl } from '../data/scrolls';
import type { TileLoader, TileRequest } from './loader';

/**
 * 故障模拟器：在不修改样图的前提下演练“缺块 / 迟到”。
 *
 * - randomFailRate：随机失败比例（0~1），命中时该请求得到 404
 * - latencyMs：所有请求的额外延迟，用于制造“换卷后旧图迟到”
 * - forceNextFail(layer)：下一次该图层请求必失败一次（同窗缺块演练按钮）
 *
 * 强制失败只作用一次，随后的重试即可成功——用于验证“重试恢复后能落标”。
 */
export class FaultSimulator {
  randomFailRate = 0;
  latencyMs = 0;
  private forced = new Set<LayerId>();

  forceNextFail(layer: LayerId): void {
    this.forced.add(layer);
  }

  /** 返回请求是否应被模拟为缺块。 */
  shouldFail(layer: LayerId): boolean {
    if (this.forced.delete(layer)) return true;
    if (this.randomFailRate > 0 && Math.random() < this.randomFailRate) return true;
    return false;
  }
}

export class BrowserTileLoader implements TileLoader {
  constructor(private fault: FaultSimulator) {}

  async load(req: TileRequest): Promise<ImageBitmap> {
    if (this.fault.latencyMs > 0) {
      await abortableDelay(this.fault.latencyMs, req.signal);
    }
    if (this.fault.shouldFail(req.layer)) {
      // 模拟服务端 404：与真实缺块走同一条错误路径
      const err = new Error('模拟缺块（404）');
      err.name = 'TileMissingError';
      throw err;
    }

    const url = tileUrl(req.scrollId, req.layer, req.col, req.row);
    const resp = await fetch(url, { signal: req.signal });
    if (!resp.ok) {
      const err = new Error(`图块加载失败: HTTP ${resp.status}`);
      err.name = resp.status === 404 ? 'TileMissingError' : 'TileLoadError';
      throw err;
    }
    const blob = await resp.blob();
    return await createImageBitmap(blob);
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
