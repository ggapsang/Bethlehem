/* 크롬 확장 — 찍기(captureVisibleTab)가 막힌 탭에서 페이지를 직접 그린 화면 (shot.ts)
 *   사이트별 권한 · 패널에서 켠 탭은 activeTab 이 없어 크롬이 찍기를 거절한다("Either the '<all_urls>' or 'activeTab' permission is required.").
 *   그때도 Comment 에 찍은 화면이 붙는지 — 저장된 그림을 service worker 에서 풀어 크기(보이는 영역 × dpr)와 알려진 자리의 색을 본다.
 *   픽스처(tests/smoke/fixtures/shot): 색 상자 · 웹 글꼴 · 폼 값 · 스크롤(고정 · 끈끈이 · 스크롤된 상자) · shadow DOM(열림 · 닫힘 · slot) ·
 *   2D 캔버스 · WebGL(preserveDrawingBuffer true/false, 매 프레임/한 번) · 그림(같은 출처 · CORS · CORS 없음 · CSS 배경 · SVG) · iframe · 요소 6000개.
 *   테라리움 오버레이(마커)가 그림에 없는지, 경고 로그(크롬 문구 · 걸린 시간), 찍기가 되는 탭은 그대로인지, 그리기 · 저장이 막혀도 Comment 는 저장되는지. */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, normalize, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { Page } from 'playwright-core';
import { check, launchExt, until, wait, type ExtCtx, type Spec } from './lib';

type Shot = { sha?: string; w?: number; h?: number; box?: unknown; error?: unknown };
type Saved = { id: string; title?: string; body: string; shot?: Shot };
type Seen = { w: number; h: number; type: string; at: number[][]; spread: number; inkRight: number | null } | null;

const REFUSED = "Either the '<all_urls>' or 'activeTab' permission is required.";
const DIR = resolve('tests/smoke/fixtures/shot');
const FONT = join(dirname(createRequire(import.meta.url).resolve('pretendard/package.json')), 'dist/web/static/woff2/Pretendard-Bold.woff2');

/* ── 단색 PNG ─────────────────────────────────────────────────────── */
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(hex: string, w = 200, h = 120): Buffer {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) row.set([r!, g!, b!], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** 픽스처 서버 — /img/RRGGBB.png(?cors=1 이면 Access-Control-Allow-Origin) · /font.woff2. 다른 출처는 같은 서버를 localhost 로 */
function serveShot(): Promise<{ base: string; server: Server }> {
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const cors = u.searchParams.has('cors') ? { 'access-control-allow-origin': '*' } : {};
    if (u.pathname === '/img/hang.png') return; // 답하지 않는 그림 서버
    const img = /^\/img\/([0-9a-f]{6})\.png$/.exec(u.pathname);
    if (img) return void res.writeHead(200, { 'content-type': 'image/png', ...cors }).end(png(img[1]!));
    if (u.pathname === '/font.woff2') return void res.writeHead(200, { 'content-type': 'font/woff2', 'access-control-allow-origin': '*' }).end(readFileSync(FONT));
    const f = normalize(join(DIR, u.pathname));
    if (!f.startsWith(DIR) || !/\.html$/.test(f)) return void res.writeHead(404).end();
    try {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(readFileSync(f));
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ base: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, server })));
}

const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<T>;
const tabId = (e: ExtCtx, url: string) => e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, url);
const state = (e: ExtCtx, id: number) => e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [id] as const) as Promise<{ pop: boolean; page: string } | null>;

/** 저장된 그림을 service worker 에서 풀어 본다 — pts(이미지 픽셀 좌표)의 색, 격자 표본의 밝기 폭(빈 그림이면 0),
 *  ink(이미지 좌표 [x0,y0,x1,y1]) 안에서 가장 오른쪽 어두운 픽셀 */
const inspect = (e: ExtCtx, sha: string, pts: number[][], ink?: number[]): Promise<Seen> =>
  e.sw.evaluate(
    async ([s, ps, box]) => {
      const db = await new Promise<IDBDatabase>((ok, no) => {
        const r = indexedDB.open('terrarium');
        r.onsuccess = () => ok(r.result);
        r.onerror = () => no(r.error);
      });
      const b = await new Promise<{ data: Blob; type: string } | undefined>((ok) => {
        const q = db.transaction('blobs').objectStore('blobs').get(s);
        q.onsuccess = () => ok(q.result);
        q.onerror = () => ok(undefined);
      });
      db.close();
      if (!b) return null;
      const bmp = await createImageBitmap(b.data);
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext('2d')!;
      g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
      const W = bmp.width;
      const at = ps.map(([x, y]) => {
        const i = (Math.round(y!) * W + Math.round(x!)) * 4;
        return [d[i]!, d[i + 1]!, d[i + 2]!];
      });
      let lo = 765;
      let hi = 0;
      for (let y = 0; y < bmp.height; y += 7) {
        for (let x = 0; x < W; x += 7) {
          const i = (y * W + x) * 4;
          const v = d[i]! + d[i + 1]! + d[i + 2]!;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      let inkRight: number | null = null;
      if (box) {
        for (let y = box[1]!; y < box[3]!; y++) {
          for (let x = box[0]!; x < box[2]!; x++) {
            const i = (y * W + x) * 4;
            if (d[i]! + d[i + 1]! + d[i + 2]! < 200 && (inkRight === null || x > inkRight)) inkRight = x;
          }
        }
      }
      return { w: bmp.width, h: bmp.height, type: b.type, at, spread: hi - lo, inkRight };
    },
    [sha, pts, ink ?? null] as const,
  );

const hex = (h: string) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
const near = (got: number[] | undefined, want: string, tol = 40) => !!got && hex(want).every((v, i) => Math.abs(v - got[i]!) <= tol);
const rgb = (c: number[] | undefined) => (c ? `rgb(${c.join(',')})` : '없음');

type Expect = { at: [number, number]; want: string; what: string };

export const extShotSpecs: Spec[] = [
  {
    name: 'ext-shot',
    kind: 'ext',
    files: [/^apps\/extension\/src\/(content|shot|background|shared|attach|db)\.ts$/, /^scripts\/build-extension\.ts$/, /^tests\/smoke\/ext-shot\.spec\.ts$/, /^tests\/smoke\/fixtures\/shot\//, /^package\.json$/],
    async run() {
      const { base, server } = await serveShot();
      // WebGL — 새 headless 크롬은 SwiftShader 를 이 인자 없이는 쓰지 않는다
      const e = await launchExt(undefined, { args: ['--enable-unsafe-swiftshader'] });
      e.ctx.on('close', () => (server.closeAllConnections(), server.close()));
      const logs: { type: string; text: string }[] = [];
      const page = await e.ctx.newPage();
      page.on('console', (m) => logs.push({ type: m.type(), text: m.text() }));
      page.on('pageerror', (x) => logs.push({ type: 'pageerror', text: x.message }));
      const origin = new URL(base).origin;
      await page.goto(base + 'blocks.html', { waitUntil: 'load' });
      const id = await tabId(e, origin);
      await sw(e, 'enableSite', origin, id);
      await until(() => state(e, id), 5000);

      const refuse = () =>
        e.sw.evaluate((m) => {
          const g = globalThis as unknown as { __cap?: unknown };
          g.__cap ??= chrome.tabs.captureVisibleTab;
          (chrome.tabs as unknown as { captureVisibleTab: unknown }).captureVisibleTab = () => Promise.reject(new Error(m));
        }, REFUSED);
      const allow = () =>
        e.sw.evaluate(() => {
          const g = globalThis as unknown as { __cap?: unknown };
          if (g.__cap) (chrome.tabs as unknown as { captureVisibleTab: unknown }).captureVisibleTab = g.__cap;
        });
      await refuse();

      /** 그 페이지를 열고 pick 을 Alt+클릭해 Comment 하나 — 저장된 Comment 와 그 사이 로그 */
      const comment = async (p: Page, file: string, title: string, o: { goto?: boolean } = {}) => {
        if (o.goto !== false) {
          await p.goto(base + file, { waitUntil: file.includes('hang') ? 'domcontentloaded' : 'load' }); // 답하지 않는 그림이 있으면 load 가 오지 않는다
          await until(async () => (await state(e, id))?.page?.endsWith(file.split('?')[0]!) || null, 5000);
          await p.evaluate(() => document.fonts.ready.then(() => new Promise((ok) => setTimeout(ok, 300))));
        }
        const at = logs.length;
        await p.keyboard.press('Escape');
        await p.mouse.move(1460, 900);
        await p.keyboard.down('Alt');
        await p.mouse.click(1460, 900);
        await p.keyboard.up('Alt');
        const opened = !!(await until(async () => (await state(e, id))?.pop, 8000));
        await p.keyboard.type(title);
        await p.keyboard.press('Control+Enter');
        const saved = await until(async () => (await sw<Saved[]>(e, 'all')).find((c) => c.title === title), 30000);
        await until(() => logs.slice(at).some((l) => /페이지를 (직접 그려|그리지도)|저장하지 못했다/.test(l.text)) || null, 5000);
        const since = logs.slice(at);
        const line = since.find((l) => /페이지를 직접 그려 붙인다/.test(l.text))?.text ?? '';
        const ms = Number(/· (\d+)ms ·/.exec(line)?.[1] ?? NaN);
        return { opened, saved, since, line, ms };
      };
      const timings: string[] = [];

      /** 픽스처 하나 — 찍기 거절 → 그린 화면이 붙고, 크기 · 색이 맞는지 */
      const fixture = async (name: string, file: string, expects: Expect[], o: { scale?: number; p?: Page; ink?: { box: number[]; want: number } } = {}) => {
        const p = o.p ?? page;
        const dpr = o.scale ?? 1;
        const r = await comment(p, file, `그림 ${name}`);
        timings.push(`${name} ${r.ms}ms`);
        const shot = r.saved?.shot;
        check(`${name} — Comment 저장 · 찍은 화면 자리(sha · 크기 · 상자)`, !!r.opened && !!shot?.sha && !!shot.box && !shot.error, JSON.stringify(shot));
        check(`${name} — 경고 한 번: 크롬 문구(까닭) · 걸린 시간`, r.line.includes(REFUSED) && r.ms > 0 && r.since.filter((l) => /페이지를 직접 그려 붙인다/.test(l.text)).length === 1, r.line.slice(0, 200) || r.since.map((l) => l.text.slice(0, 120)).join(' / '));
        if (!shot?.sha) return { r, seen: null as Seen };
        const seen = await inspect(e, shot.sha, expects.map((x) => [x.at[0] * dpr + dpr / 2, x.at[1] * dpr + dpr / 2]), o.ink?.box.map((v) => v * dpr));
        const vw = 1600 * dpr;
        const vh = 960 * dpr;
        check(`${name} — 그림 크기 = 보이는 영역 × dpr (${vw}×${vh}) · JPEG · 저장 값과 같다`, !!seen && seen.w === vw && seen.h === vh && seen.type === 'image/jpeg' && shot.w === vw && shot.h === vh, JSON.stringify({ w: seen?.w, h: seen?.h, type: seen?.type, shot: { w: shot.w, h: shot.h } }));
        check(`${name} — 빈 그림이 아니다`, !!seen && seen.spread > 60, `밝기 폭 ${seen?.spread}`);
        const bad = expects.flatMap((x, i) => (near(seen?.at[i], x.want) ? [] : [`${x.what} (${x.at}) 기대 #${x.want} · 실제 ${rgb(seen?.at[i])}`]));
        if (expects.length) check(`${name} — 알려진 자리의 색 (${expects.map((x) => x.what).join(' · ')})`, !bad.length, bad.join(' / ') || expects.map((x, i) => `${x.what} ${rgb(seen?.at[i])}`).join(' · '));
        return { r, seen };
      };

      // 1 색 상자 · 웹 글꼴 · 폼 값(체크 · textarea 값은 속성이 아닌 지금 값) · display:none 은 그리지 않는다
      const live = await page.evaluate(async () => {
        await document.fonts.ready;
        const t = document.getElementById('t')!.getBoundingClientRect();
        const probe = document.createElement('span');
        probe.style.cssText = 'position:absolute;font:700 40px serif;white-space:nowrap;visibility:hidden';
        probe.textContent = document.getElementById('t')!.textContent;
        document.body.append(probe);
        const serif = probe.getBoundingClientRect().width;
        probe.remove();
        return { right: t.right, serifRight: t.left + serif, loaded: document.fonts.check('700 40px TestFont') };
      });
      const blocks = await fixture('색 상자', 'blocks.html', [
        { at: [140, 100], want: 'ff0000', what: '빨강' },
        { at: [400, 100], want: '00c000', what: '초록' },
        { at: [140, 280], want: '0000ff', what: '파랑' },
        { at: [400, 280], want: 'ffff00', what: '그라디언트 노랑' },
        { at: [605, 47], want: 'ff0000', what: '체크됨(accent 빨강)' },
        { at: [640, 140], want: '000000', what: 'textarea 값 ██' },
        { at: [1000, 700], want: 'ffffff', what: 'display:none 검정은 없다' },
      ], { ink: { box: [40, 400, 1200, 460], want: live.right } });
      const ink = blocks.seen?.inkRight ?? null;
      check('웹 글꼴 — 글자 끝이 실제 글꼴 너비와 같다(대체 글꼴 너비가 아니다)', live.loaded && ink !== null && Math.abs(ink - live.right) <= 8 && Math.abs(live.serifRight - live.right) > 20, JSON.stringify({ 그림: ink, 실제: Math.round(live.right), 대체글꼴이면: Math.round(live.serifRight), loaded: live.loaded }));

      // 2 오버레이 — 방금 단 Comment 의 마커가 빨강 상자 모서리(40,40)에 떠 있다. 다시 그린 그림에는 없어야
      const marker = await page.evaluate(() => !!document.querySelector('terrarium-ext'));
      const again = await comment(page, 'blocks.html', '그림 마커 위', { goto: false });
      const ov = again.saved?.shot?.sha ? await inspect(e, again.saved.shot.sha, [[46, 46], [34, 34]]) : null;
      const markers = await e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [id] as const) as { markers?: number } | null;
      check('오버레이 — 마커 · 작성 창은 그림에 없다(마커 자리에 상자 빨강 · 바탕 흰색)', marker && (markers?.markers ?? 0) >= 1 && near(ov?.at[0], 'ff0000') && near(ov?.at[1], 'ffffff'), `마커 ${markers?.markers} · (46,46) ${rgb(ov?.at[0])} · (34,34) ${rgb(ov?.at[1])}`);

      // 3 스크롤 — 문서 1250px · 고정 머리 · 끈끈이(붙은 자리) · 250px 스크롤된 상자
      await fixture('스크롤', 'scroll.html', [
        { at: [300, 30], want: 'ff00ff', what: '고정(fixed) 머리' },
        { at: [300, 200], want: '0000ff', what: '띠 3 (문서 1450)' },
        { at: [300, 400], want: '00ffff', what: '띠 4 (문서 1650)' },
        { at: [300, 800], want: 'ff8000', what: '띠 5 (문서 2050)' },
        { at: [900, 80], want: 'ffff00', what: '끈끈이(sticky) 붙은 자리' },
        { at: [900, 300], want: 'ffffff', what: '끈끈이 원래 자리 아님' },
        { at: [1250, 320], want: '0000ff', what: '스크롤된 상자 270' },
        { at: [1250, 460], want: 'ff00ff', what: '스크롤된 상자 410' },
      ]);

      // 4 shadow DOM — 열림 · 닫힘 · slot(+ :host 테두리)
      await fixture('shadow DOM', 'shadow.html', [
        { at: [140, 100], want: 'ff8000', what: '열린 shadow' },
        { at: [400, 100], want: '800080', what: '닫힌 shadow' },
        { at: [44, 224], want: '0000ff', what: ':host 테두리' },
        { at: [150, 290], want: '00c000', what: 'slot 내용' },
      ]);

      // 5 2D 캔버스 — 칠한 곳 · 투명한 곳(바탕 흰색)
      await fixture('2D 캔버스', 'canvas2d.html', [
        { at: [140, 115], want: '00c0c0', what: '청록' },
        { at: [340, 265], want: 'ff00ff', what: '자홍' },
        { at: [340, 115], want: 'ffffff', what: '투명 → 바탕' },
      ]);

      // 6 WebGL — 파랑 바탕 + 오른쪽 절반 빨강
      const gl: Expect[] = [
        { at: [140, 190], want: '3366cc', what: 'WebGL 파랑' },
        { at: [340, 190], want: 'ff0000', what: 'WebGL 빨강' },
      ];
      const glOk = async () => page.evaluate(() => (window as unknown as { __glOk?: boolean }).__glOk === true);
      await fixture('WebGL preserveDrawingBuffer:true', 'webgl.html?pdb=1', gl);
      check('WebGL — 이 크롬에서 WebGL 이 켜졌다', await glOk());
      await fixture('WebGL preserveDrawingBuffer:false · 매 프레임', 'webgl.html?pdb=0', gl);
      // 한 번만 그리고 멈춘 WebGL(preserveDrawingBuffer:false) — 크롬은 화면에 낸 뒤 그리기 버퍼를 비운다. 그려지면 좋고, 아니면 까닭이 로그에
      const once = await comment(page, 'webgl.html?pdb=0&mode=once', '그림 WebGL 한 번');
      timings.push(`WebGL 한 번 ${once.ms}ms`);
      const os = once.saved?.shot?.sha ? await inspect(e, once.saved.shot.sha, gl.map((x) => x.at)) : null;
      const drewOnce = near(os?.at[0], '3366cc') && near(os?.at[1], 'ff0000');
      const loggedOnce = once.since.some((l) => /3 프레임 동안 비어 있다/.test(l.text));
      check(`WebGL preserveDrawingBuffer:false · 한 번만 그림 — ${drewOnce ? '그려졌다' : '비어 있다(한계) · 까닭이 로그에'}`, !!once.saved?.shot?.sha && (drewOnce || (near(os?.at[0], 'ffffff') && loggedOnce)), `${rgb(os?.at[0])} · ${rgb(os?.at[1])} · 로그 ${loggedOnce}`);

      // 7 그림 — 같은 출처 · CORS 다른 출처 · CORS 없는 다른 출처(service worker 가 받는다 — 그 출처 권한이 있을 때) · CSS 배경 · SVG 그라디언트
      await fixture('그림', 'images.html', [
        { at: [140, 100], want: 'ff0000', what: '같은 출처' },
        { at: [400, 100], want: '00c000', what: '다른 출처 CORS' },
        { at: [140, 280], want: 'ff8000', what: '다른 출처 CORS 없음 (service worker)' },
        { at: [400, 280], want: '0000ff', what: 'CSS 배경 다른 출처' },
        { at: [660, 100], want: '00ffff', what: 'SVG 그라디언트' },
      ]);
      // 7b 그 출처 권한이 없을 때(실제 — 사이트만 켰다) — service worker 도 못 받는다: 그 자리는 비우고(바탕), 주소 · 까닭이 로그에, 나머지는 그대로
      await e.sw.evaluate(() => {
        const g = globalThis as unknown as { __fetch?: typeof fetch };
        g.__fetch ??= fetch;
        globalThis.fetch = ((u: RequestInfo | URL, o?: RequestInit) => (String(u).includes('ff8000') ? Promise.reject(new TypeError('Failed to fetch (시험: 그 출처 권한 없음)')) : g.__fetch!(u, o))) as typeof fetch;
      });
      const noPerm = await fixture('그림 — 권한 없는 출처', 'images.html', [
        { at: [140, 100], want: 'ff0000', what: '같은 출처' },
        { at: [400, 100], want: '00c000', what: '다른 출처 CORS' },
        { at: [140, 280], want: 'ffffff', what: 'CORS 없음 · 권한 없음 → 빈 자리' },
      ]);
      await e.sw.evaluate(() => {
        const g = globalThis as unknown as { __fetch?: typeof fetch };
        if (g.__fetch) globalThis.fetch = g.__fetch;
      });
      check('그림 — 받지 못한 그림: 주소 · 페이지 까닭 · service worker 까닭이 로그에', noPerm.r.since.some((l) => /일부를 그리지 못했다/.test(l.text) && l.text.includes('ff8000.png') && l.text.includes('시험: 그 출처 권한 없음')), noPerm.r.since.map((l) => l.text.slice(0, 160)).join(' / '));

      // 7c 답하지 않는 그림 — 5초 뒤 포기하고 그 자리만 비운다(답이 없으면 service worker 로 다시 받지 않는다). Comment 는 저장된다(그리기는 20초 한도)
      const hang = await fixture('그림 — 답하지 않는 서버', 'images.html?hang=1', [
        { at: [140, 100], want: 'ff0000', what: '같은 출처' },
        { at: [660, 100], want: '00ffff', what: 'SVG 그라디언트' },
        { at: [1000, 100], want: 'ffffff', what: '답 없는 그림 → 빈 자리' },
      ]);
      check('그림 — 답하지 않는 그림: 주소 · 시간 초과가 로그에 · 10초 안에 그린다', hang.r.ms < 10000 && hang.r.since.some((l) => /일부를 그리지 못했다/.test(l.text) && l.text.includes('hang.png') && /timed out|초 안에|abort/i.test(l.text)), hang.r.since.map((l) => l.text.slice(0, 200)).join(' / '));

      // 8 같은 출처 iframe
      await fixture('iframe', 'frame.html', [
        { at: [60, 60], want: 'ffff00', what: 'iframe 바탕' },
        { at: [190, 180], want: '0000ff', what: 'iframe 안 상자' },
        { at: [600, 200], want: 'ffffff', what: 'iframe 밖' },
      ]);

      // 9 요소 6000개 — 걸린 시간
      const many = await fixture('요소 6000개', 'many.html', [{ at: [10, 10], want: 'ff0000', what: '첫 칸' }]);
      // 걸린 시간은 로그 그대로 보인다(아래 '걸린 시간'). 다른 스모크와 함께 돌면 2~3배 느려지므로 여기서는 멈춤(30초 기다림 같은 것)만 잡는다
      check('요소 6000개 — 15초 안에 (멈추지 않는다)', many.r.ms > 0 && many.r.ms < 15000, `${many.r.ms}ms`);

      // 10 그린 화면을 저장하지 못하면(저장소 고장) — 찍은 화면 없이 Comment 는 저장, 까닭이 로그에
      // 이름 붙인 함수를 쓰지 않으려 글자로 넘긴다 (tsx 가 붙이는 __name 이 service worker 에는 없다)
      await e.sw.evaluate(`(() => {
        const P = IDBObjectStore.prototype;
        P.__put = P.__put || P.put;
        P.__getKey = P.__getKey || P.getKey;
        for (const m of ['put', 'getKey']) {
          const orig = P['__' + m];
          P[m] = function (...a) {
            if (this.name === 'blobs') throw new Error('시험 고장 — blobs');
            return orig.apply(this, a);
          };
        }
      })()`);
      const broken = await comment(page, 'canvas2d.html', '그림 저장 고장');
      await e.sw.evaluate(() => {
        const P = IDBObjectStore.prototype as unknown as Record<string, unknown>;
        P.put = P.__put;
        P.getKey = P.__getKey;
      });
      check('그린 화면 저장 고장 — Comment 는 찍은 화면 없이 저장', !!broken.saved && broken.saved.shot === undefined, JSON.stringify(broken.saved?.shot));
      check('그린 화면 저장 고장 — 까닭이 로그에', broken.since.some((l) => /페이지를 그린 화면을 저장하지 못했다/.test(l.text)), broken.since.map((l) => l.text.slice(0, 160)).join(' / '));

      // 11 찍기가 되는 탭 — 그대로 captureVisibleTab (그리지 않는다)
      await allow();
      const normal = await comment(page, 'blocks.html', '그림 찍기 됨');
      const ns = normal.saved?.shot;
      const nseen = ns?.sha ? await inspect(e, ns.sha, [[140, 100]]) : null;
      check('찍기가 되는 탭 — captureVisibleTab 그림 그대로(그리기 경고 없음 · 1600×960 · 빨강)', !!ns?.sha && !normal.since.some((l) => /페이지를 직접 그려|화면을 찍지 못/.test(l.text)) && nseen?.w === 1600 && near(nseen?.at[0], 'ff0000'), JSON.stringify({ shot: ns, w: nseen?.w, at: rgb(nseen?.at[0]) }));

      // 12 dpr 2 — 그림이 보이는 영역 × 2
      const e2 = await launchExt(undefined, { scale: 2 });
      const p2 = await e2.ctx.newPage();
      p2.on('console', (m) => logs.push({ type: m.type(), text: m.text() }));
      await p2.goto(base + 'blocks.html', { waitUntil: 'load' });
      const id2 = await tabId(e2, origin);
      await sw(e2, 'enableSite', origin, id2);
      await until(() => state(e2, id2), 5000);
      await e2.sw.evaluate((m) => {
        (chrome.tabs as unknown as { captureVisibleTab: unknown }).captureVisibleTab = () => Promise.reject(new Error(m));
      }, REFUSED);
      {
        // 같은 흐름을 두 번째 확장으로 — e · id 대신 e2 · id2
        const at = logs.length;
        await p2.evaluate(() => document.fonts.ready);
        await p2.mouse.move(1460, 900);
        await p2.keyboard.down('Alt');
        await p2.mouse.click(1460, 900);
        await p2.keyboard.up('Alt');
        await until(async () => (await state(e2, id2))?.pop, 8000);
        await p2.keyboard.type('그림 dpr2');
        await p2.keyboard.press('Control+Enter');
        const s2 = await until(async () => (await sw<Saved[]>(e2, 'all')).find((c) => c.title === '그림 dpr2'), 20000);
        await until(() => logs.slice(at).some((l) => /페이지를 직접 그려/.test(l.text)) || null, 5000);
        const line = logs.slice(at).find((l) => /페이지를 직접 그려/.test(l.text))?.text ?? '';
        timings.push(`dpr2 색 상자 ${/· (\d+)ms ·/.exec(line)?.[1]}ms`);
        const seen = s2?.shot?.sha ? await inspect(e2, s2.shot.sha, [[281, 201], [801, 201], [281, 561]]) : null;
        check('dpr 2 — 그림 3200×1920 · 색 자리도 ×2', seen?.w === 3200 && seen.h === 1920 && s2?.shot?.w === 3200 && near(seen?.at[0], 'ff0000') && near(seen?.at[1], '00c000') && near(seen?.at[2], '0000ff'), JSON.stringify({ w: seen?.w, h: seen?.h, at: seen?.at.map(rgb) }));
      }
      check('페이지 오류 없음', !logs.some((l) => l.type === 'pageerror'), logs.filter((l) => l.type === 'pageerror').map((l) => l.text).join(' / '));
      check(`걸린 시간 — ${timings.join(' · ')}`, true);
      await wait(0);
    },
  },
];
