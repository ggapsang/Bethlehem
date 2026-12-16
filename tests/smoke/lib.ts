/* 스모크 테스트 공용 — 문서(브라우저)와 작성 프로그램(Electron)을 띄우고 화면을 다루는 도구 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { _electron as electron, chromium, type Browser, type BrowserContext, type BrowserContextOptions, type ElectronApplication, type Frame, type Page } from 'playwright-core';

export const ROOT = resolve('.');
export const OUT = resolve('out/smoke');
export const DOC = resolve('out/e2e/proto.terr.html');
export const SITE = 'http://semicon-xms.xdt.com/monitor';
export const CHROME = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
].find((p) => p && existsSync(p))!;

/* 패널 — 대부분의 확인은 카드를 바로 누르므로 붙여 둔 채로 시작한다 (마우스를 대면 뜨는 패널은 doc-panel-modes 에서). 이미 정해 두었으면 그대로 */
export const pinPanel = () => {
  try {
    if (!localStorage.getItem('terr.panelMode')) localStorage.setItem('terr.panelMode', 'pin');
  } catch {
    /* 파일 주소 · 막힌 저장소 */
  }
};
/** 문서를 받는 사람의 브라우저 맥락 — 패널은 붙여 둔 채로 */
export async function pinnedContext(br: Browser, o: BrowserContextOptions): Promise<BrowserContext> {
  const ctx = await br.newContext(o);
  await ctx.addInitScript(pinPanel);
  // SMOKE_SANDBOX=1 — 브라우저 문서도 화면을 다른 프로세스(sandbox iframe)로 띄워 본다 (작성 프로그램과 같은 입력 · 그리기 길)
  if (process.env.SMOKE_SANDBOX) await ctx.addInitScript(() => { try { if (window.top === window) localStorage.setItem('terr.screenSandbox', '1'); } catch { /* 화면 안 */ } });
  return ctx;
}

/* ── 결과 ─────────────────────────────────────────────────────────── */
export const results: { spec: string; name: string; ok: boolean; detail: string }[] = [];
/* 여러 기능이 함께 돈다 — 어느 기능의 확인인지는 그 기능이 시작한 흐름이 기억한다. 줄은 모아 두었다가 끝나면 한꺼번에 */
const running = new AsyncLocalStorage<{ spec: string; log: string[]; cleanup: (() => Promise<unknown>)[] }>();
/** 기능 하나를 돌린다 — 끝나면 그 기능이 연 브라우저 맥락을 닫는다 (뒤에 남아 돌며 다른 기능을 느리게 하지 않게) */
export async function inSpec<T>(spec: string, log: string[], fn: () => Promise<T>): Promise<T> {
  const cleanup: (() => Promise<unknown>)[] = [];
  try {
    return await running.run({ spec, log, cleanup }, fn);
  } finally {
    await Promise.all(cleanup.map((c) => c().catch(() => {})));
  }
}
export function check(name: string, ok: boolean, detail = ''): void {
  const c = running.getStore();
  results.push({ spec: c?.spec ?? '', name, ok, detail });
  const line = `${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`;
  if (c) c.log.push(line);
  else console.log(line);
}

/** 기능이 끝날 때 할 일 — 브라우저를 다시 띄우는 기능이 쓰는 서버 등 */
export const onCleanup = (fn: () => unknown) => void running.getStore()?.cleanup.push(async () => fn());
export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(fn: () => T | Promise<T>, ms = 15000): Promise<T | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    await wait(150);
  }
  return null;
}

/* ── 스테이지 ─────────────────────────────────────────────────────── */
export async function screenFrame(page: Page): Promise<Frame> {
  for (let i = 0; i < 300; i++) {
    const h = await page.$('iframe.stage-iframe:not(.is-hidden)');
    const f = h && (await h.contentFrame());
    if (f && (await f.evaluate(() => !!(window as unknown as { __manna?: unknown }).__manna).catch(() => false))) return f;
    await page.waitForTimeout(100);
  }
  throw new Error('품은 화면이 뜨지 않았습니다');
}
export const splashDone = (f: Frame) =>
  f.waitForFunction(() => document.querySelector('#splash')?.classList.contains('done'), null, { timeout: 30000 }).then(() => true, () => false);

/** iframe 안 요소의 창 좌표 (스테이지 축소 반영) */
export async function pagePoint(page: Page, f: Frame, sel: string, fx = 0.5, fy = 0.5) {
  const box = (await (await page.$('.stage-frame'))!.boundingBox())!;
  const vw = await f.evaluate(() => innerWidth);
  const r = await f.evaluate((s) => {
    const b = document.querySelector(s)!.getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width, h: b.height };
  }, sel);
  const scale = box.width / vw;
  return { x: box.x + (r.x + r.w * fx) * scale, y: box.y + (r.y + r.h * fy) * scale };
}
/** 화면 뷰포트 좌표 → 창 좌표 */
export async function stagePoint(page: Page, x: number, y: number) {
  const box = (await (await page.$('.stage-frame'))!.boundingBox())!;
  const s = box.width / 1920;
  return { x: box.x + x * s, y: box.y + y * s };
}

export const visibleMarkers = (page: Page) => page.$$eval('.marker', (ms) => ms.filter((m) => (m as HTMLElement).style.display === 'flex').map((m) => m.textContent));
export const cardCount = (page: Page) => page.$$eval('.cards > .card', (cs) => cs.length);

/** Ctrl 누른 채 클릭 — to 를 주면 드래그. 작성 창이 안 뜨면 한 번 더 */
export async function ctrlPick(page: Page, p: { x: number; y: number }, to?: { x: number; y: number }) {
  const once = async () => {
    await page.mouse.move(p.x, p.y);
    await page.keyboard.down('Control');
    await page.waitForTimeout(350);
    if (to) {
      await page.mouse.down();
      await page.mouse.move((p.x + to.x) / 2, (p.y + to.y) / 2, { steps: 4 });
      await page.mouse.move(to.x, to.y, { steps: 4 });
      await page.mouse.up();
    } else await page.mouse.click(p.x, p.y);
    await page.keyboard.up('Control');
  };
  await once();
  if (!(await until(() => page.$('.popover-card .composer'), 5000))) await once();
  await page.waitForSelector('.popover-card .composer');
}

export async function typeIn(page: Page, sel: string, text: string) {
  await page.click(sel);
  await page.keyboard.type(text);
}

/** 화면 막대의 단추 — 툴바 줄이 좁아 ⋯ 아래로 접혀 있으면 ⋯ 를 먼저 편다 */
export async function barClick(page: Page, label: string): Promise<void> {
  const sel = `button[aria-label="${label}"]`;
  if (!(await page.isVisible(sel)) && (await page.isVisible('button[aria-label="화면 도구 더 보기"]'))) await page.click('button[aria-label="화면 도구 더 보기"]');
  await page.click(sel);
}

/** 펼침 메뉴가 잘리지 않고 실제로 보이는가 */
export async function menuVisible(page: Page, label: string): Promise<boolean> {
  await page.click(`button[aria-label="${label}"]`);
  await page.waitForTimeout(100);
  const ok = await page.evaluate((l) => {
    const btn = document.querySelector(`button[aria-label="${l}"]`)!;
    const item = btn.closest('.popover-wrap')?.querySelector('.popover .popover-item') as HTMLElement | null;
    if (!item) return false;
    const r = item.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!top && item.contains(top);
  }, label);
  await page.click(`button[aria-label="${label}"]`);
  return ok;
}

/** 그 요소가 다른 것에 가리지 않고 창 안에 보이는가 */
export const onTop = (page: Page, sel: string) =>
  page.evaluate((q) => {
    const el = document.querySelector(q) as HTMLElement | null;
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return r.bottom <= innerHeight && r.right <= innerWidth && !!t && el.contains(t);
  }, sel);

/* ── 문서(브라우저) ───────────────────────────────────────────────── */
let browser: Promise<Browser> | null = null;
/** 새 브라우저 맥락(저장소 비움)으로 문서를 연다 */
/** frame: false — 품은 화면이 없는 문서(URL 화면의 캡처 모음 등). 그때 f 는 쓰지 않는다 */
export async function openDoc(file = DOC, name = '검증봇', frame = true): Promise<{ page: Page; f: Frame; errors: string[] }> {
  browser ??= chromium.launch({ executablePath: CHROME });
  const ctx = await (await browser).newContext({ viewport: { width: 1600, height: 960 }, acceptDownloads: true });
  running.getStore()?.cleanup.push(() => ctx.close());
  ctx.setDefaultTimeout(8000);
  await ctx.addInitScript(pinPanel);
  if (process.env.SMOKE_SANDBOX) await ctx.addInitScript(() => { try { if (window.top === window) localStorage.setItem('terr.screenSandbox', '1'); } catch { /* 화면 안 */ } });
  await ctx.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined });
    if (window.top !== window) return;
    navigator.mediaDevices.getDisplayMedia = async () => {
      const c = document.createElement('canvas');
      c.width = innerWidth;
      c.height = innerHeight;
      const g = c.getContext('2d')!;
      let t = 0;
      setInterval(() => {
        t++;
        g.fillStyle = `hsl(${(t * 7) % 360} 70% 50%)`;
        g.fillRect(0, 0, c.width, c.height);
      }, 33);
      return c.captureStream(30);
    };
  });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(pathToFileURL(file).href);
  if (await page.waitForSelector('.modal input', { timeout: 5000 }).catch(() => null)) {
    await page.fill('.modal input', name);
    await page.click('.modal button[type=submit]');
  }
  if (!frame) return { page, f: null as unknown as Frame, errors };
  const f = await screenFrame(page);
  await splashDone(f);
  return { page, f, errors };
}
export async function closeBrowser(): Promise<void> {
  const b = browser;
  browser = null;
  await (await b)?.close();
}

/* ── 크롬 확장 ──────────────────────────────────────────────────── */
export const EXT = resolve('out/extension');
export interface ExtCtx {
  ctx: BrowserContext;
  sw: import('playwright-core').Worker;
  id: string;
  /** 다시 띄울 때 — 같은 확장 폴더 · 같은 사용자 폴더 */
  dir: string;
  ud: string;
}
/** 확장을 올린 크롬 — 정식 크롬은 --load-extension 을 받지 않아 CDP(Extensions.loadUnpacked)로 올린다.
 *  사이트 권한은 묻는 창을 누를 수 없으니 테스트 사본의 manifest 에 넣어 둔다 (실제 확장은 켜는 사이트만 묻는다) */
/*  opts.allowlist: false — 크롬의 테스트용 녹화 허용 목록을 빼고 띄운다(부르지 않은 탭은 tabCapture 가 막힌다 — 실제와 같다).
 *  opts.args — 더 넣을 크롬 인자 (예: --auto-select-tab-capture-source-by-title — 화면 공유 고르기 창을 띄우지 않고 그 탭을 고른다) */
/*  opts.scale — devicePixelRatio (기본 1) */
export async function launchExt(again?: { dir: string; ud: string }, opts: { allowlist?: boolean; args?: string[]; scale?: number } = {}): Promise<ExtCtx> {
  const dir = again?.dir ?? tempDir('ext');
  if (!again) cpSync(EXT, dir, { recursive: true });
  const mf = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  mf.host_permissions = ['<all_urls>'];
  // 확장 id 를 미리 알게 key 를 넣는다 — id = 공개키 SHA-256 앞 32자를 a~p 로. 다시 띄울 때는 넣어 둔 key 그대로(같은 id)
  if (!again) mf.key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const der = Buffer.from(mf.key, 'base64');
  const want = [...createHash('sha256').update(der).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(mf));
  const ud = again?.ud ?? tempDir('extud');
  const ctx = await chromium.launchPersistentContext(ud, {
    executablePath: CHROME,
    headless: true,
    viewport: { width: 1600, height: 960 },
    ...(opts.scale ? { deviceScaleFactor: opts.scale } : {}),
    args: [
      '--enable-unsafe-extension-debugging',
      // 탭 녹화는 사용자가 단축키 · 아이콘으로 부른 탭만 된다 — 테스트는 누를 수 없으니 크롬의 테스트용 허용 목록으로
      ...(opts.allowlist === false ? [] : [`--allowlisted-extension-id=${want}`]),
      ...(opts.args ?? []),
    ],
    ignoreDefaultArgs: ['--disable-extensions'],
  });
  running.getStore()?.cleanup.push(() => ctx.close());
  ctx.setDefaultTimeout(8000);
  // 다시 띄우면 크롬이 기억한 확장이 저절로 올라온다 — 그때는 다시 올리지 않는다(올리면 ↻ 와 같다)
  const kept = again ? await ctx.waitForEvent('serviceworker', { predicate: (w) => w.url().includes(want), timeout: 5000 }).catch(() => ctx.serviceWorkers().find((w) => w.url().includes(want)) ?? null) : null;
  if (kept) return { ctx, sw: kept, id: want, dir, ud };
  const s = await ctx.browser()!.newBrowserCDPSession();
  const { id } = (await s.send('Extensions.loadUnpacked' as never, { path: dir } as never)) as { id: string };
  if (id !== want) throw new Error(`확장 id 가 예상과 다르다: ${id} ≠ ${want}`);
  const sw = ctx.serviceWorkers().find((w) => w.url().includes(id)) ?? (await ctx.waitForEvent('serviceworker', (w) => w.url().includes(id)));
  return { ctx, sw, id, dir, ud };
}

/* ── 작성 프로그램(Electron) ─────────────────────────────────────── */
export interface AppCtx {
  app: ElectronApplication;
  page: Page;
  ud: string;
  ws: string;
  src: string;
}
export function tempDir(prefix: string): string {
  mkdirSync(OUT, { recursive: true });
  return mkdtempSync(join(tmpdir(), `terr-${prefix}-`));
}
export async function launchApp(ud: string, grant: string[]): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: [ROOT], cwd: ROOT, env: { ...process.env, BETHLEHEM_E2E_GRANT: [...grant, OUT].join(';'), BETHLEHEM_USER_DATA: ud } });
  // 없는 것을 30초씩 기다리지 않게 — 기본 대기를 짧게 (새 창도)
  app.on('window', (w) => w.setDefaultTimeout(8000));
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  await page.waitForLoadState('domcontentloaded');
  // 새 사용자 데이터 — 패널을 붙여 두고 다시 띄운다 (띄우는 창도 같은 저장소)
  await page.evaluate(pinPanel);
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}
export const nextOpen = (app: ElectronApplication, ps: string | string[]) =>
  app.evaluate(({ dialog }, d) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: d })) as typeof dialog.showOpenDialog;
  }, Array.isArray(ps) ? ps : [ps]);

/** 새 작업 폴더 + proto 화면 하나 — 대부분의 작성 프로그램 스모크의 출발점 */
export async function appWithScreen(opts: { screen?: boolean } = {}): Promise<AppCtx> {
  const ud = tempDir('ud');
  const ws = tempDir('ws');
  const src = tempDir('src');
  cpSync(resolve('example/proto'), src, { recursive: true, filter: (p) => !/[\\/](screens|blobs|dist|returned)([\\/]|$)|terrarium\.json$/.test(p.slice(resolve('example/proto').length)) });
  const { app, page } = await launchApp(ud, [ws, src]);
  await page.waitForSelector('.modal input');
  await page.fill('.modal input', '기획자');
  await page.click('.modal button[type=submit]');
  await nextOpen(app, ws);
  await page.click('.welcome button:has-text("폴더 열기")');
  await until(() => existsSync(join(ws, 'terrarium.json')), 10000);
  if (opts.screen !== false) {
    await nextOpen(app, src);
    await page.click('.welcome button:has-text("화면 폴더 추가")');
    await page.waitForSelector('.file-list');
    await page.click('.modal button[type=submit]');
    const f = await screenFrame(page);
    await splashDone(f);
  }
  return { app, page, ud, ws, src };
}

export const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
export const comments = (ws: string, id: string) => (existsSync(join(ws, 'screens', id, 'comments.json')) ? readJson(join(ws, 'screens', id, 'comments.json')) : []);

/** 화면을 연다 — 탭이 있으면 그 탭, 없으면 화면 목록에서 */
export async function openScreen(p: Page, id: string) {
  if (await p.$(`.tab[data-id="${id}"]`)) await p.click(`.tab[data-id="${id}"] .tab-main`);
  else {
    await p.click('button[aria-label="화면 목록"]');
    await p.click(`.popover-item[data-id="${id}"]`);
  }
  await p.waitForTimeout(300);
}

/* ── 스펙 ─────────────────────────────────────────────────────────── */
export interface Spec {
  name: string;
  /** 'doc' 은 구운 문서를 브라우저로, 'app' 은 작성 프로그램 */
  kind: 'doc' | 'app' | 'ext';
  /** 이 파일들이 바뀌면 돈다 (저장소 기준 경로) */
  files: RegExp[];
  /** 네트워크(테스트 사이트)가 필요한가 */
  net?: boolean;
  /** 네트워크가 필요할 때 살아 있는지 볼 주소 — 없으면 테스트 사이트(SITE) */
  site?: string;
  /** 혼자 돌아야 하는가 — 창을 앞으로 가져와야 하는 것(전체화면), 부하에 민감한 것(화면 공유 녹화). 함께 도는 묶음이 끝난 뒤에 */
  serial?: boolean;
  run(): Promise<void>;
}
