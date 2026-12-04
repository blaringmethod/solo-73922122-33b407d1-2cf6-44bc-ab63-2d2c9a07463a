/**
 * 样图生成器（零第三方依赖）：
 * 为三卷样图各生成可见光/红外两套 PNG 图块。
 *
 * 叙事设定：可见光层里部分字迹已褪色到肉眼难辨，
 * 红外层中这些字重新显现——呼应“红外图里找看不清的字”。
 *
 * 卷一/卷二：可见光与红外共用同一网格、逐像素对齐。
 * 卷三（重拍错位卷）：红外原图按 src/data/ir-skew.json 的仿射参数
 * 整体错位（绕图幅中心旋转 + 缩放 + 平移），模拟重拍偏斜；
 * 复查页填三对同名点做仿射校正后即可对回可见光底图。
 *
 * 输出：public/tiles/<scrollId>/<visible|ir>/<col>_<row>.png
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_ROOT = join(HERE, '..', 'public', 'tiles');
const SKEW_SPECS = JSON.parse(readFileSync(join(HERE, '..', 'src', 'data', 'ir-skew.json'), 'utf8'));
const TS = 256;
const CELLS = 4; // 每块 4x4 个“字”
const CELL = TS / CELLS; // 64
const PAT = 8; // 字形点阵 8x8
const SCALE = 6; // 每点 6px -> 字形 48px

const SCROLLS = [
  { id: 'juan-a', cols: 12, rows: 6, parch: [232, 220, 192], ink: [74, 50, 32], irGlow: [150, 214, 230] },
  { id: 'juan-b', cols: 14, rows: 4, parch: [226, 212, 184], ink: [61, 42, 26], irGlow: [168, 200, 240] },
  { id: 'juan-c', cols: 10, rows: 5, parch: [228, 214, 186], ink: [70, 48, 30], irGlow: [160, 210, 235] },
];

/* ---------------- 确定性伪随机 ---------------- */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 用种子生成 8x8 伪字形（横竖撇捺感的点阵）。 */
function glyphPattern(seed) {
  const rnd = mulberry32(seed);
  const p = Array.from({ length: PAT }, () => Array(PAT).fill(false));
  // 外框类笔画，保证字形结构感
  if (rnd() > 0.45) for (let x = 1; x < PAT - 1; x++) p[1][x] = true;
  if (rnd() > 0.4) for (let x = 1; x < PAT - 1; x++) p[PAT - 2][x] = true;
  if (rnd() > 0.4) for (let y = 1; y < PAT - 1; y++) p[y][1] = true;
  if (rnd() > 0.45) for (let y = 1; y < PAT - 1; y++) p[y][PAT - 2] = true;
  // 中竖/中横
  if (rnd() > 0.35) for (let y = 2; y < PAT - 2; y++) p[y][Math.floor(PAT / 2)] = true;
  if (rnd() > 0.35) for (let x = 2; x < PAT - 2; x++) p[Math.floor(PAT / 2)][x] = true;
  // 随机点缀
  for (let y = 2; y < PAT - 2; y++) {
    for (let x = 2; x < PAT - 2; x++) {
      if (rnd() < 0.22) p[y][x] = true;
    }
  }
  return p;
}

/* ---------------- 像素缓冲 ---------------- */
function makeBuffer(base) {
  const buf = new Uint8Array(TS * TS * 4);
  for (let i = 0; i < TS * TS; i++) {
    buf[i * 4] = base[0];
    buf[i * 4 + 1] = base[1];
    buf[i * 4 + 2] = base[2];
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

function px(buf, x, y, c, alpha = 255) {
  if (x < 0 || y < 0 || x >= TS || y >= TS) return;
  const i = (y * TS + x) * 4;
  const a = alpha / 255;
  buf[i] = Math.round(buf[i] * (1 - a) + c[0] * a);
  buf[i + 1] = Math.round(buf[i + 1] * (1 - a) + c[1] * a);
  buf[i + 2] = Math.round(buf[i + 2] * (1 - a) + c[2] * a);
}

function drawGlyph(buf, ox, oy, pattern, color, alpha, rnd) {
  const gx = ox + (CELL - PAT * SCALE) / 2;
  const gy = oy + (CELL - PAT * SCALE) / 2;
  for (let y = 0; y < PAT; y++) {
    for (let x = 0; x < PAT; x++) {
      if (!pattern[y][x]) continue;
      // 红外层做随机“残缺”，模拟漫漶
      if (rnd && rnd() < 0.18) continue;
      for (let dy = 0; dy < SCALE; dy++) {
        for (let dx = 0; dx < SCALE; dx++) {
          px(buf, gx + x * SCALE + dx, gy + y * SCALE + dy, color, alpha);
        }
      }
    }
  }
}

function cross(buf, x, y, color) {
  for (let d = -4; d <= 4; d++) {
    px(buf, x + d, y, color);
    px(buf, x, y + d, color);
  }
}

/* ---------------- 单层单块渲染 ---------------- */
function renderTileBuffer(scroll, layer, col, row) {
  const isIR = layer === 'ir';
  const base = isIR ? [16, 20, 24] : scroll.parch;
  const buf = makeBuffer(base);
  const rndNoise = mulberry32(hash(`${scroll.id}-${layer}-${col}-${row}-noise`));

  // 底噪
  for (let i = 0; i < TS * TS; i++) {
    const n = (rndNoise() - 0.5) * (isIR ? 10 : 14);
    buf[i * 4] = clampByte(buf[i * 4] + n);
    buf[i * 4 + 1] = clampByte(buf[i * 4 + 1] + n);
    buf[i * 4 + 2] = clampByte(buf[i * 4 + 2] + n);
  }

  // 字（两层同位置同字形 -> 对齐）
  for (let cy = 0; cy < CELLS; cy++) {
    for (let cx = 0; cx < CELLS; cx++) {
      const globalIdx = (row * CELLS + cy) * scroll.cols * CELLS + col * CELLS + cx;
      const seed = hash(`${scroll.id}-glyph-${globalIdx}`);
      const pattern = glyphPattern(seed);
      const ox = cx * CELL;
      const oy = cy * CELL;
      // 每 7 个字里有 1 个在可见光下严重褪色，红外下清晰可见
      const faded = globalIdx % 7 === 2;
      if (isIR) {
        const rndErode = mulberry32(seed ^ 0x9e3779b9);
        drawGlyph(buf, ox, oy, pattern, scroll.irGlow, 210, rndErode);
      } else {
        drawGlyph(buf, ox, oy, pattern, scroll.ink, faded ? 14 : 225, null);
      }
    }
  }

  // 四角对位十字（两层都有，便于核验对齐）
  const mark = isIR ? [126, 220, 255] : [120, 90, 60];
  cross(buf, 0, 0, mark);
  cross(buf, TS - 1, 0, mark);
  cross(buf, 0, TS - 1, mark);
  cross(buf, TS - 1, TS - 1, mark);

  return buf;
}

function renderTile(scroll, layer, col, row) {
  return encodePNG(renderTileBuffer(scroll, layer, col, row), TS, TS);
}

/* ---------------- 仿射错位（卷三红外重拍） ---------------- */
// 与 src/lib/affine.ts 的 skewMatrix 保持同一公式：
// D(p) = R(theta)·scale·(p - 图幅中心) + 图幅中心 + (tx, ty)，方向为 可见光 -> 红外原图。
function skewMatrix(spec, W, H) {
  const th = (spec.thetaDeg * Math.PI) / 180;
  const s = spec.scale;
  const cos = Math.cos(th);
  const sin = Math.sin(th);
  const a = s * cos;
  const b = s * sin;
  const c = -s * sin;
  const d = s * cos;
  const cx = W / 2;
  const cy = H / 2;
  return { a, b, c, d, e: cx + spec.tx - (a * cx + c * cy), f: cy + spec.ty - (b * cx + d * cy) };
}

function invertMatrix(m) {
  const det = m.a * m.d - m.c * m.b;
  const ia = m.d / det;
  const ib = -m.b / det;
  const ic = -m.c / det;
  const id = m.a / det;
  return { a: ia, b: ib, c: ic, d: id, e: -(ia * m.e + ic * m.f), f: -(ib * m.e + id * m.f) };
}

function applyMatrix(m, x, y) {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}

/** 双线性采样；完全落在图外返回 null。 */
function sampleBilinear(img, W, H, x, y) {
  if (x < 0 || y < 0 || x > W - 1 || y > H - 1) return null;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, W - 1);
  const y1 = Math.min(y0 + 1, H - 1);
  const fx = x - x0;
  const fy = y - y0;
  const out = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const v00 = img[(y0 * W + x0) * 4 + ch];
    const v10 = img[(y0 * W + x1) * 4 + ch];
    const v01 = img[(y1 * W + x0) * 4 + ch];
    const v11 = img[(y1 * W + x1) * 4 + ch];
    out[ch] =
      v00 * (1 - fx) * (1 - fy) + v10 * fx * (1 - fy) + v01 * (1 - fx) * fy + v11 * fx * fy;
  }
  return out;
}

/**
 * 生成“重拍错位”的红外原图：先渲染逐像素对齐的理想红外整图，
 * 再按 D（可见光 -> 红外原图）把内容扭偏——红外原图像素 q 处的内容
 * 取自理想图的 D⁻¹(q)。校正时填三对同名点解出 ≈D 即可对回。
 */
function* distortedIrTiles(scroll, skewSpec) {
  const W = scroll.cols * TS;
  const H = scroll.rows * TS;
  // 1. 理想红外整图
  const ideal = new Uint8Array(W * H * 4);
  for (let row = 0; row < scroll.rows; row++) {
    for (let col = 0; col < scroll.cols; col++) {
      const buf = renderTileBuffer(scroll, 'ir', col, row);
      for (let y = 0; y < TS; y++) {
        ideal.set(buf.subarray(y * TS * 4, (y + 1) * TS * 4), ((row * TS + y) * W + col * TS) * 4);
      }
    }
  }
  // 2. 逆向采样生成错位原图
  const DI = invertMatrix(skewMatrix(skewSpec, W, H));
  const base = [16, 20, 24];
  for (let row = 0; row < scroll.rows; row++) {
    for (let col = 0; col < scroll.cols; col++) {
      const buf = makeBuffer(base);
      for (let y = 0; y < TS; y++) {
        for (let x = 0; x < TS; x++) {
          const p = applyMatrix(DI, col * TS + x, row * TS + y);
          const c = sampleBilinear(ideal, W, H, p.x, p.y);
          if (!c) continue; // 图外：保留红外底色
          const i = (y * TS + x) * 4;
          buf[i] = clampByte(c[0]);
          buf[i + 1] = clampByte(c[1]);
          buf[i + 2] = clampByte(c[2]);
        }
      }
      yield { col, row, png: encodePNG(buf, TS, TS) };
    }
  }
}

function clampByte(v) {
  return Math.max(0, Math.min(255, v));
}

/* ---------------- 极简 PNG 编码 ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data) {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(rgba, w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.subarray(y * stride, (y + 1) * stride).forEach((v, i) => {
      raw[y * (stride + 1) + 1 + i] = v;
    });
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------- 主流程 ---------------- */
rmSync(OUT_ROOT, { recursive: true, force: true });
let count = 0;
for (const scroll of SCROLLS) {
  const skewSpec = SKEW_SPECS[scroll.id];
  for (const layer of ['visible', 'ir']) {
    const dir = join(OUT_ROOT, scroll.id, layer);
    mkdirSync(dir, { recursive: true });
    if (layer === 'ir' && skewSpec) {
      // 卷三：红外原图整体错位（重拍偏斜）
      for (const t of distortedIrTiles(scroll, skewSpec)) {
        writeFileSync(join(dir, `${t.col}_${t.row}.png`), t.png);
        count++;
      }
      // 打印推荐同名点（可见光 -> 红外原图），与复查页“填入推荐点”一致
      const W = scroll.cols * TS;
      const H = scroll.rows * TS;
      const D = skewMatrix(skewSpec, W, H);
      const r1 = (n) => Math.round(n * 10) / 10;
      console.log(`${scroll.id} 错位参数：旋转 ${skewSpec.thetaDeg}° · 缩放 ${skewSpec.scale} · 平移 (${skewSpec.tx}, ${skewSpec.ty})`);
      for (const [x, y] of skewSpec.anchors) {
        const q = applyMatrix(D, x, y);
        console.log(`  同名点：可见光 (${x}, ${y}) -> 红外 (${r1(q.x)}, ${r1(q.y)})`);
      }
    } else {
      for (let row = 0; row < scroll.rows; row++) {
        for (let col = 0; col < scroll.cols; col++) {
          writeFileSync(join(dir, `${col}_${row}.png`), renderTile(scroll, layer, col, row));
          count++;
        }
      }
    }
  }
}
console.log(`样图图块生成完成：${count} 个 PNG（${SCROLLS.length} 卷 × 2 层）-> ${OUT_ROOT}`);
