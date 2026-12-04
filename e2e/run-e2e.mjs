/**
 * 端到端自测（Playwright + 构建产物 + vite preview）。
 *
 * 覆盖题目点名的两个场景：
 *  1. 同窗缺块后重试：route 令目标红外块首次 404 -> 提示缺块且不可落标
 *     -> 重试成功 -> 该位置两种图齐全，照常落标。
 *  2. 换卷后旧图迟到：拉高请求延迟后立刻换卷 -> 旧会话被 abort、
 *     会话代号自增 -> 新卷图块最终就绪，全程无缺块误标、无控制台错误。
 * 另含：拖动平移、观察窗随指针、落标资格、复查单跨卷回位。
 *
 * 为降低受限沙箱的内存占用，全程复用同一个浏览器上下文与页面，
 * 场景之间用 page.goto 重置应用状态。
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
let BASE = '';
const SHOTS = join(HERE, 'shots');
mkdirSync(SHOTS, { recursive: true });

/**
 * 受限沙箱预检：pid/线程 cgroup 可能被历史孤儿占满（本环境 LSM 禁止 signal，
 * 无法回收跨会话进程）。余量不足时明确报错，而不是把浏览器崩溃误判成产品缺陷。
 */
function assertPidHeadroom() {
  try {
    const max = Number(readFileSync('/sys/fs/cgroup/pids.max', 'utf8').trim());
    const cur = Number(readFileSync('/sys/fs/cgroup/pids.current', 'utf8').trim());
    const headroom = max - cur;
    // Chromium 单进程 + 渲染/解码线程通常需要 50+ 个任务
    if (headroom < 60) {
      throw new Error(
        `cgroup pid 余量不足（${cur}/${max}，仅剩 ${headroom}），Chromium 无法创建线程。` +
          '请在干净容器/本机重跑 npm run e2e；这是沙箱资源限制，与应用逻辑无关。',
      );
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    // 非 cgroup 环境（普通本机）没有该文件，跳过预检
  }
}

let passed = 0;
const failures = [];

function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✅ ${name}`);
  } else {
    failures.push(`${name} ${extra}`);
    console.log(`  ❌ ${name} ${extra}`);
  }
}

/** 经 /proc 递归子孙 PID；沙箱禁止进程组信号，逐个 PID 发信号并容错。 */
function readPpid(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(rest[1]);
  } catch {
    return -1;
  }
}

function descendantPids(rootPid) {
  const result = [];
  const walk = (ppid) => {
    for (const entry of readdirSync('/proc', { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
      const pid = Number(entry.name);
      if (readPpid(pid) === ppid) {
        result.push(pid);
        walk(pid);
      }
    }
  };
  walk(rootPid);
  return result;
}

function killTree(rootPid) {
  for (const pid of [rootPid, ...descendantPids(rootPid)].sort((a, b) => b - a)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* 沙箱限制或进程已退出 */
    }
  }
}

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      /* 尚未启动 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('preview server 启动超时');
}

/** 等待资格提示进入指定状态（资格由 rAF 帧刷新，避免断言抢跑）。 */
async function waitEligibility(page, kind) {
  await page.waitForFunction(
    (k) => {
      const t = document.getElementById('eligibility').textContent || '';
      return k === 'ok' ? t.includes('可落标') : t.includes('不可落标');
    },
    kind,
    { timeout: 5000 },
  );
}

/** 世界坐标 -> 视口客户区坐标。 */
async function screenPos(page, worldX, worldY) {
  return page.evaluate(([wx, wy]) => {
    const app = window.__reviewApp;
    const stage = document.getElementById('stage');
    const rect = stage.getBoundingClientRect();
    const v = app.currentView;
    return {
      x: rect.left + wx * v.scale + v.offsetX,
      y: rect.top + wy * v.scale + v.offsetY,
    };
  }, [worldX, worldY]);
}

async function tileStatus(page, layer, col, row) {
  return page.evaluate(
    ([l, c, r]) => window.__reviewApp.tileStore.getTile(l, c, r).status,
    [layer, col, row],
  );
}

async function markCount(page) {
  return page.evaluate(() => window.__reviewApp.markStore.all().length);
}

async function freshApp(page, consoleErrors) {
  await page.goto(BASE);
  await page.waitForFunction(() => window.__reviewApp !== undefined);
  await page.waitForFunction(
    () => window.__reviewApp.tileStore.getTile('visible', 0, 0).status === 'ready',
    null,
    { timeout: 8000 },
  );
  consoleErrors.length = 0;
}

const viteBin = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

// 资源预检必须在任何子进程之前：余量不足时给出明确的环境错误并退出
try {
  assertPidHeadroom();
} catch (err) {
  console.error(`环境预检失败：${err.message}`);
  process.exit(2);
}

// 直接用 node 启动 vite，避免 npx(npm->sh->node) 多层进程占满 pid cgroup
const server = spawn(process.execPath, [viteBin, 'preview', '--port', '0', '--strictPort'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverDied = null;
server.on('exit', (code) => {
  serverDied = code;
});
server.on('error', () => {});
server.stdout.on('data', (d) => {
  const s = String(d);
  const m = s.match(/Local:\s+(https?:\/\/[^\s/]+)/);
  if (m && !BASE) BASE = m[1];
});
server.stderr.on('data', (d) => process.stderr.write(`[preview] ${d}`));

const browser = await chromium.launch({
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--single-process',
    '--no-zygote',
    // 受限环境尽量少建线程，规避 pid cgroup 上限
    '--disable-features=AudioServiceOutOfProcess,ProcessPerSiteUpToMainFrameThreshold',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--js-flags=--max-old-space-size=512',
  ],
  env: {
    ...process.env,
    // 受限环境下系统库以用户态解包提供（正常机器上该路径不存在则被忽略）
    LD_LIBRARY_PATH: [
      '/tmp/browser-libs/usr/lib/x86_64-linux-gnu',
      '/tmp/browser-libs/lib/x86_64-linux-gnu',
      process.env.LD_LIBRARY_PATH || '',
    ]
      .filter(Boolean)
      .join(':'),
  },
});

try {
  const urlDeadline = Date.now() + 15000;
  while (!BASE && Date.now() < urlDeadline) {
    if (serverDied !== null) throw new Error(`preview server 启动即退出（code=${serverDied}）`);
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!BASE) throw new Error('无法从 vite 输出解析预览地址');
  await waitForServer(BASE);

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));

  console.log('— 场景 0：基础加载、平移、观察窗、落标与复查单 —');
  await freshApp(page, consoleErrors);
  check('首屏可见光图块就绪', (await tileStatus(page, 'visible', 0, 0)) === 'ready');
  check('两卷标签渲染', (await page.locator('.scroll-tabs button').count()) === 2);

  // 拖动平移
  const before = await page.evaluate(() => ({ ...window.__reviewApp.currentView }));
  const stageRect = await page.locator('#stage').boundingBox();
  await page.mouse.move(stageRect.x + 400, stageRect.y + 400);
  await page.mouse.down();
  await page.mouse.move(stageRect.x + 480, stageRect.y + 430, { steps: 4 });
  await page.mouse.up();
  const after = await page.evaluate(() => ({ ...window.__reviewApp.currentView }));
  check('拖动画面改变视口偏移', before.offsetX !== after.offsetX || before.offsetY !== after.offsetY);

  // 打开观察窗并随指针移动
  await page.click('#btn-lens');
  const p = await screenPos(page, 2.5 * 256, 2.5 * 256);
  await page.mouse.move(p.x, p.y, { steps: 6 });
  await page.waitForFunction(
    () => document.getElementById('lens') && !document.getElementById('lens').hidden,
    null,
    { timeout: 3000 },
  );
  const lensText = await page.locator('#lens-coords').textContent();
  check('观察窗随指针显示且坐标随动', lensText.includes('块[2, 2]'), lensText);
  await page.waitForFunction(
    () => window.__reviewApp.tileStore.getTile('ir', 2, 2).status === 'ready',
    null,
    { timeout: 5000 },
  );
  await waitEligibility(page, 'ok');
  check('两图齐备时提示可落标', (await page.locator('#eligibility').textContent()).includes('可落标'));

  const beforeMarks = await markCount(page);
  await page.mouse.dblclick(p.x, p.y);
  await page.waitForFunction(
    (n) => window.__reviewApp.markStore.all().length === n + 1,
    beforeMarks,
    { timeout: 3000 },
  );
  check('双击落标进入复查单', (await markCount(page)) === beforeMarks + 1);
  check('画布出现标记图钉', (await page.locator('.mark-item').count()) >= 1);
  await page.screenshot({ path: join(SHOTS, '01-mark-placed.png') });

  console.log('— 场景 1：同窗缺块后重试 —');
  // 重置应用；route 令 (3,3) 红外块首次 404，之后放行
  const failOnce = new Set();
  await page.route('**/tiles/juan-a/ir/3_3.png', async (route) => {
    const u = route.request().url();
    if (!failOnce.has(u)) {
      failOnce.add(u);
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'simulated missing' });
    } else {
      await route.continue();
    }
  });
  await freshApp(page, consoleErrors);
  await page.click('#btn-lens');
  const p2 = await screenPos(page, 3.5 * 256, 3.5 * 256);
  await page.mouse.move(p2.x, p2.y, { steps: 8 });
  await page.waitForFunction(
    () => window.__reviewApp.tileStore.getTile('ir', 3, 3).status === 'missing',
    null,
    { timeout: 8000 },
  );
  check('红外块首次请求失败标记为缺块', (await tileStatus(page, 'ir', 3, 3)) === 'missing');
  const overlay = await page.locator('#lens-overlay').textContent();
  check('观察窗提示缺块与重试', overlay.includes('缺块') && overlay.includes('重试'), overlay);
  await waitEligibility(page, 'no');
  check('缺块位置提示不可落标', (await page.locator('#eligibility').textContent()).includes('不可落标'));

  const n2 = await markCount(page);
  await page.mouse.dblclick(p2.x, p2.y);
  await page.waitForTimeout(400);
  check('缺图位置无法落标', (await markCount(page)) === n2);

  await page.click('#btn-retry-view');
  await page.waitForFunction(
    () => window.__reviewApp.tileStore.getTile('ir', 3, 3).status === 'ready',
    null,
    { timeout: 8000 },
  );
  check('重试后红外块恢复就绪', (await tileStatus(page, 'ir', 3, 3)) === 'ready');
  check('可见光同位置本就就绪', (await tileStatus(page, 'visible', 3, 3)) === 'ready');
  await page.mouse.move(p2.x, p2.y, { steps: 4 });
  await waitEligibility(page, 'ok');
  check('恢复后提示可落标', (await page.locator('#eligibility').textContent()).includes('可落标'));
  await page.mouse.dblclick(p2.x, p2.y);
  await page.waitForFunction(
    (n) => window.__reviewApp.markStore.all().length === n + 1,
    n2,
    { timeout: 3000 },
  );
  check('两图齐备的位置照常落标', (await markCount(page)) === n2 + 1);
  await page.screenshot({ path: join(SHOTS, '02-retry-then-mark.png') });
  await page.unroute('**/tiles/juan-a/ir/3_3.png');

  console.log('— 场景 2：换卷后旧图迟到 —');
  await freshApp(page, consoleErrors);
  // 延迟拉到 1500ms，制造在途请求
  await page.$eval('#latency', (el) => {
    el.value = '1500';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const sessionBefore = await page.evaluate(() => window.__reviewApp.tileStore.getSessionId());
  // 立刻换卷：旧卷请求全部在途
  await page.locator('.scroll-tabs button').nth(1).click();
  const sessionAfter = await page.evaluate(() => window.__reviewApp.tileStore.getSessionId());
  check('换卷后会话代号自增', sessionAfter === sessionBefore + 1);
  check(
    '当前卷已切换',
    (await page.evaluate(() => window.__reviewApp.tileStore.getScroll().id)) === 'juan-b',
  );
  // 等待超过延迟窗口：迟到的旧响应应全部被丢弃，新卷块正常就绪
  await page.waitForFunction(
    () => window.__reviewApp.tileStore.getTile('visible', 0, 0).status === 'ready',
    null,
    { timeout: 12000 },
  );
  await page.waitForTimeout(2000);
  const stats = await page.evaluate(() => {
    const app = window.__reviewApp;
    const s = app.tileStore.getScroll();
    let missing = 0;
    let loading = 0;
    for (let r = 0; r < s.rows; r++) {
      for (let c = 0; c < s.cols; c++) {
        for (const layer of ['visible', 'ir']) {
          const st = app.tileStore.getTile(layer, c, r).status;
          if (st === 'missing') missing += 1;
          if (st === 'loading') loading += 1;
        }
      }
    }
    return { missing, loading };
  });
  check('迟到响应未造成任何缺块误标', stats.missing === 0, `missing=${stats.missing}`);
  check('新卷在途块最终全部落地（无悬挂 loading）', stats.loading === 0, `loading=${stats.loading}`);
  await page.screenshot({ path: join(SHOTS, '03-after-switch.png') });

  console.log('— 场景 3：复查单跨卷回位 —');
  // 重置后先在卷一落一个标记，再切卷二，点复查单条目回位
  await freshApp(page, consoleErrors);
  await page.click('#btn-lens');
  const p3 = await screenPos(page, 1.5 * 256, 1.5 * 256);
  await page.mouse.move(p3.x, p3.y, { steps: 6 });
  await page.waitForFunction(
    () => window.__reviewApp.tileStore.getTile('ir', 1, 1).status === 'ready',
    null,
    { timeout: 5000 },
  );
  await page.mouse.dblclick(p3.x, p3.y);
  await page.waitForFunction(() => window.__reviewApp.markStore.all().length === 1, null, {
    timeout: 3000,
  });
  await page.locator('.scroll-tabs button').nth(1).click();
  await page.waitForTimeout(300);
  await page.locator('.mark-item').first().click();
  const backId = await page.evaluate(() => window.__reviewApp.tileStore.getScroll().id);
  check('点复查单标记回到原卷', backId === 'juan-a');
  const centered = await page.evaluate(() => {
    const app = window.__reviewApp;
    const m = app.markStore.all()[0];
    const stage = document.getElementById('stage').getBoundingClientRect();
    const v = app.currentView;
    const sx = m.x * v.scale + v.offsetX;
    const sy = m.y * v.scale + v.offsetY;
    return Math.abs(sx - stage.width / 2) < 40 && Math.abs(sy - stage.height / 2) < 40;
  });
  check('回到原处（标记点居中显示）', centered);
  await page.screenshot({ path: join(SHOTS, '04-jump-back.png') });

  await page.waitForTimeout(500);
  check('全程无控制台错误', consoleErrors.length === 0, consoleErrors.join(' | '));

  await ctx.close();
} catch (err) {
  failures.push(`脚本异常: ${err.stack || err}`);
  console.error(err);
} finally {
  // 单进程 Chrome 在受限环境下 close() 可能不返回，加硬超时兜底
  await Promise.race([
    browser.close().catch(() => {}),
    new Promise((r) => setTimeout(r, 4000)),
  ]);
  killTree(server.pid);
}

console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
// 显式退出，避免子进程 stdio 句柄让事件循环空挂
process.exit(0);
