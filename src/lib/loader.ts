import type { LayerId } from '../data/scrolls';

/**
 * 图块加载器抽象。生产实现走 fetch + createImageBitmap，
 * 单测里用可控的 FakeLoader 注入成功/失败/延迟。
 *
 * 每个请求携带 AbortSignal：换卷时整体 abort，
 * abort 不应触发 error 状态（由会话代号在 store 侧拦截）。
 */
export interface TileRequest {
  scrollId: string;
  layer: LayerId;
  col: number;
  row: number;
  signal: AbortSignal;
}

export interface TileLoader {
  load(req: TileRequest): Promise<ImageBitmap>;
}
