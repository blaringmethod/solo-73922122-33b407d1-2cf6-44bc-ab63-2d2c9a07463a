import type { TileCoord } from './geometry';
import { tileKey } from './geometry';

/** 一条复查标记：记录卷、世界坐标与所在分块，保证可回到原卷原处。 */
export interface Mark {
  id: string;
  scrollId: string;
  /** 卷轴世界坐标（像素） */
  x: number;
  y: number;
  tile: TileCoord;
  note: string;
  createdAt: number;
}

export interface MarkStoreListener {
  (): void;
}

/**
 * 复查单：跨卷保留全部标记。
 * 标记在创建时快照 scrollId 与坐标，切卷后点击条目即可回到原卷原处。
 */
export class MarkStore {
  private marks: Mark[] = [];
  private seq = 1;
  private readonly listeners = new Set<MarkStoreListener>();

  subscribe(fn: MarkStoreListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  add(input: Omit<Mark, 'id' | 'createdAt'>): Mark {
    const mark: Mark = {
      ...input,
      id: `m${this.seq++}-${Date.now().toString(36)}`,
      createdAt: Date.now(),
    };
    this.marks = [...this.marks, mark];
    this.emit();
    return mark;
  }

  remove(id: string): void {
    this.marks = this.marks.filter((m) => m.id !== id);
    this.emit();
  }

  all(): Mark[] {
    return this.marks;
  }

  byScroll(scrollId: string): Mark[] {
    return this.marks.filter((m) => m.scrollId === scrollId);
  }

  /** 该分块上是否已有标记（用于画布角标显示）。 */
  hasMarkAt(scrollId: string, tile: TileCoord): boolean {
    const key = tileKey(tile.col, tile.row);
    return this.marks.some(
      (m) => m.scrollId === scrollId && tileKey(m.tile.col, m.tile.row) === key,
    );
  }
}
