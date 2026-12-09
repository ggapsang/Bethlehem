/* 크롬 확장 스모크 — 확장을 올린 크롬으로 테스트 사이트에서 (docs/EXTENSION_PLAN.md 0단계) */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { check, launchExt, until, wait, type ExtCtx, type Spec } from './lib';

/** 사이트 대신 — example/proto(OHT 모니터링: 캔버스 · 실시간 표 · 탭)를 로컬 http 로 띄운다.
 *  사내 사이트(KAIROS · semicon-xms)는 이 PC 에서 띄운 자동화 크롬이 열지 못하거나(ERR_BLOCKED_BY_CLIENT) 내려가 있을 때가 있어, 늘 되는 것으로 */
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };
function serve(dir: string): Promise<{ url: string; server: Server }> {
  const root = resolve(dir);
  const server = createServer((req, res) => {
    const p = normalize(join(root, decodeURIComponent((req.url ?? '/').split('?')[0])));
    const f = p.startsWith(root) && existsSync(p) && statSync(p).isDirectory() ? join(p, 'index.html') : p;
    if (!f.startsWith(root) || !existsSync(f)) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[extname(f).toLowerCase()] ?? 'application/octet-stream' });
    createReadStream(f).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, server })));
}
const files = [/^apps\/extension\//, /^scripts\/build-extension\.ts$/, /^packages\/core\/src\/fingerprint\.ts$/, /^packages\/manna\/src\/stage\/record\.ts$/, /^tests\/smoke\/ext\.spec\.ts$/];

type State = { page: string; comments: number; markers: number; picker: boolean; rec: boolean; pop: boolean };
type Saved = { id: string; title?: string; body: string; author: string; anchor?: { fp: { tag: string }; region?: unknown }; shot?: { sha: string; w: number; h: number; box?: { x: number; y: number; w: number; h: number } }; clips?: { sha: string; ms: number; w: number; h: number }[] };

/** 서비스 워커에서 — 아이콘 · 단축키를 누를 수 없으므로 같은 함수를 직접 부른다 */
const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<T>;
const tabId = (e: ExtCtx, url: string) => e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, url);
const state = (e: ExtCtx, id: number) => e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [id] as const) as Promise<State | null>;

/** 고르기 좋은 요소 — 글이 있고 작은 것, 화면 위쪽 */
async function target(page: Page): Promise<{ x: number; y: number; html: string } | null> {
  return page.evaluate(() => {
    for (const e of Array.from(document.body.querySelectorAll('*'))) {
      const r = e.getBoundingClientRect();
      const t = (e.textContent ?? '').trim();
      if (e.children.length || t.length < 2 || t.length > 30 || r.width * r.height < 400 || r.width * r.height > 40000) continue;
      if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) continue;
      if (document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== e) continue;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, html: e.outerHTML.slice(0, 80) };
    }
    return null;
  });
}

/** 두 그림에서 눈에 띄게 다른 픽셀 수 */
async function changed(page: Page, a: Buffer, b: Buffer): Promise<number> {
  return page.evaluate(async ([ua, ub]) => {
    // 이름 붙인 함수를 쓰지 않는다 — tsx 가 붙이는 __name 이 페이지에는 없다
    const [x, y] = await Promise.all([ua, ub].map(async (u) => {
      const i = new Image();
      i.src = u;
      await i.decode();
      const c = document.createElement('canvas');
      c.width = i.width;
      c.height = i.height;
      const g = c.getContext('2d')!;
      g.drawImage(i, 0, 0);
      return g.getImageData(0, 0, c.width, c.height).data;
    }));
    let n = 0;
    for (let k = 0; k < x.length; k += 4) if (Math.abs(x[k] - y[k]) + Math.abs(x[k + 1] - y[k + 1]) + Math.abs(x[k + 2] - y[k + 2]) > 90) n++;
    return n;
  }, ['data:image/png;base64,' + a.toString('base64'), 'data:image/png;base64,' + b.toString('base64')] as const);
}

export const extSpecs: Spec[] = [
  {
    name: 'ext-basic',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => server.close());
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(2500);
      const origin = new URL(SITE).origin;
      const id = await tabId(e, origin);
      // 사이트가 받는 클릭을 센다 (확장이 먼저 받아 막아야 한다)
      await page.evaluate(() => {
        const w = window as unknown as { __clicks: number };
        w.__clicks = 0;
        addEventListener('click', () => w.__clicks++);
      });
      const t = await target(page);
      if (!t) return check('고를 요소', false, '화면 위쪽에 글이 있는 작은 요소가 없다');

      // 끈 사이트 — Alt+클릭은 사이트로 간다
      await page.keyboard.down('Alt');
      await page.mouse.click(t.x, t.y);
      await page.keyboard.up('Alt');
      check('끈 사이트 — Alt+클릭은 사이트가 받는다', (await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks)) === 1);

      await sw(e, 'enableSite', origin, id);
      check('켜면 페이지에 들어간다', !!(await until(() => state(e, id), 5000)));
      await page.evaluate(() => ((window as unknown as { __clicks: number }).__clicks = 0));

      // Alt+클릭 → 작성 창 (이름 · 제목 · 본문) → Ctrl+Enter
      await page.mouse.move(t.x, t.y);
      await page.keyboard.down('Alt');
      await page.mouse.click(t.x, t.y);
      await page.keyboard.up('Alt');
      check('켠 사이트 — Alt+클릭은 사이트로 가지 않는다', (await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks)) === 0);
      check('작성 창이 뜬다', !!(await until(async () => (await state(e, id))?.pop, 5000)));
      await page.keyboard.type('검증봇');
      await page.keyboard.press('Tab');
      await page.keyboard.type('확장 첫 Comment');
      await page.keyboard.press('Tab');
      await page.keyboard.type('wasd 를 쳐도 사이트로 가지 않는다');
      await page.keyboard.press('Control+Enter');
      const saved = await until(async () => (await sw<Saved[]>(e, 'list', origin + new URL(SITE).pathname))[0], 5000);
      check('저장 — 제목 · 본문 · 이름', saved?.title === '확장 첫 Comment' && saved.body.startsWith('wasd') && saved.author === '검증봇', JSON.stringify({ t: saved?.title, a: saved?.author }));
      check('저장 — 지문 · 달 때 찍은 화면과 대상 박스', !!saved?.anchor?.fp.tag && !!saved?.shot?.sha && saved.shot.w > 100 && !!saved.shot.box && saved.shot.box.w > 0, JSON.stringify(saved?.shot));
      check('마커가 붙는다', !!(await until(async () => ((await state(e, id))?.markers ?? 0) >= 1, 3000)));

      // Alt+드래그 → 영역
      await page.keyboard.press('Escape');
      await page.keyboard.down('Alt');
      await page.mouse.move(200, 200);
      await page.mouse.down();
      await page.mouse.move(320, 260, { steps: 5 });
      await page.mouse.up();
      await page.keyboard.up('Alt');
      await until(async () => (await state(e, id))?.pop, 3000);
      await page.keyboard.type('영역');
      await page.keyboard.press('Control+Enter');
      const two = await until(async () => {
        const l = await sw<Saved[]>(e, 'list', origin + new URL(SITE).pathname);
        return l.length === 2 ? l : null;
      }, 5000);
      check('Alt+드래그 — 영역 Comment', !!two?.[1]?.anchor?.region, JSON.stringify(two?.[1]?.anchor?.region));

      // 새로고침 — 다시 들어가 마커가 다시 붙는다
      await page.reload({ waitUntil: 'load' });
      check('새로고침 뒤 마커가 다시 붙는다', !!(await until(async () => ((await state(e, id))?.markers ?? 0) >= 1, 10000)), JSON.stringify(await state(e, id)));

      // 녹화 — 3초, 커서 · 클릭 · 키가 그려지고 클립이 붙는다
      await page.bringToFront();
      const r = await sw<{ on?: boolean; error?: string }>(e, 'toggleRec', id);
      check('녹화 시작', !!r.on, r.error ?? '');
      if (r.on) {
        check('녹화 중 — 조작 표시가 켜진다', !!(await until(async () => (await state(e, id))?.rec, 3000)));
        for (let i = 0; i < 6; i++) {
          await page.mouse.move(300 + i * 60, 300 + i * 20, { steps: 4 });
          await wait(300);
        }
        await page.mouse.click(600, 420);
        await page.keyboard.type('abc');
        await wait(400);
        // 탭 녹화는 화면에 그려진 그대로를 찍는다 — 그려져 있으면 영상에도 있다
        await page.mouse.move(500, 400);
        await wait(200);
        const CUR = { x: 500, y: 400, width: 14, height: 18 };
        const KEYS = { x: 16, y: 960 - 60, width: 60, height: 44 };
        const curOn = await page.screenshot({ clip: CUR });
        const keysOn = await page.screenshot({ clip: KEYS });
        await wait(400);
        await sw(e, 'toggleRec', id);
        // 녹화가 끝나 조작 표시를 걷은 같은 자리와 견준다 — 커서 · 키 칩만큼 달라야 한다
        await until(async () => (await state(e, id))?.rec === false, 3000);
        const cur = await changed(page, curOn, await page.screenshot({ clip: CUR }));
        const keys = await changed(page, keysOn, await page.screenshot({ clip: KEYS }));
        check('녹화 중 — 커서 · 친 키가 화면에 그려진다', cur > 15 && keys > 150, `달라진 픽셀 — 커서 ${cur} · 키 ${keys}`);
        const withClip = await until(async () => (await sw<Saved[]>(e, 'list', origin + new URL(SITE).pathname)).find((c) => c.clips?.length), 8000);
        const clip = withClip?.clips?.[0];
        check('녹화 — 화면 전체 Comment 에 클립 · 탭 크기 그대로', !!clip && clip.ms > 2000 && clip.w === 1600 && clip.h === 960, JSON.stringify(clip));
        check('녹화가 끝나면 조작 표시가 꺼진다', (await state(e, id))?.rec === false);
        // 사이드 패널에서 재생된다
        const panel = await e.ctx.newPage();
        await panel.goto(`chrome-extension://${e.id}/panel.html`);
        await page.bringToFront();
        const played = await until(() => panel.evaluate(() => {
          const v = document.querySelector('video');
          return !!v && v.readyState >= 1 && v.videoWidth > 0;
        }).catch(() => false), 8000);
        check('패널 — 클립이 재생된다', !!played);
      }
    },
  },
];
