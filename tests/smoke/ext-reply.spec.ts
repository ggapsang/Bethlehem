/* 크롬 확장 답글로 넣기 · 캡처 보기 · 그림 · 영상 복사 스모크
 *   ext-reply       — 카드의 답글로 넣기 → 넣을 카드 고르기(Esc · 취소 · 자기 자신은 안 됨) → 그 Comment 가 그림 · 영상 · 캡처째로 답글,
 *                     카드 · 페이지 마커가 사라지고 번호는 비워 둔다, Ctrl+Z 로 그대로, 내보낸 문서에 답글 블롭 · 테라리움 보기에 답글 그림 · 영상,
 *                     그림 복사(클립보드 image/png), 영상 — 지금 장면 복사 · 파일 단추(DownloadURL 끌기 · 눌러 저장),
 *                     캡처 보기(찍은 화면이 있는 카드만 단추, 붉은 상자 자리, 대상을 못 찾으면 저절로 · 찾으면 페이지 강조만)
 *   ext-reply-jira  — 넣을 Comment 가 Jira 에 있으면: 그 이슈에 첨부(r<id>- 이름) + v2 댓글(!그림|thumbnail! · [^영상]), 큰 영상 413 → 댓글에 이름,
 *                     옮긴 Comment 의 이슈는 그대로 · 댓글에 키, 다음 동기화에 다시 올리지 않는다, Ctrl+Z 로 댓글 · 첨부를 지운다
 *
 *   npm run test:smoke -- ext-reply ext-reply-jira */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { parseManna } from '../../packages/core/src';
import { serve } from './ext.spec';
import { startMockJira, type MockIssue } from './jira-mock';
import { check, launchExt, openDoc, tempDir, until, wait, type ExtCtx, type Spec } from './lib';

const files = [/^apps\/extension\//, /^scripts\/build-extension\.ts$/, /^packages\/(core|manna)\/src\//, /^tests\/smoke\/ext-reply\.spec\.ts$/, /^tests\/smoke\/jira-mock\.ts$/];
/** 디자인 캔버스용 화면 · outerHTML — SHOTS 가 있으면 그곳에 */
const SHOTS = process.env.REPLY_SHOTS ?? '';
const shotTo = async (p: Page, name: string, sel?: string) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  if (sel) await (await p.$(sel))?.screenshot({ path: join(SHOTS, `${name}.png`) });
  else await p.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const dumpTo = async (p: Page, name: string, sel: string) => {
  if (!SHOTS) return;
  const html = await p.$eval(sel, (x) => x.outerHTML).catch(() => '');
  writeFileSync(join(SHOTS, `${name}.html`), html);
};

type Ref = { sha: string };
type Reply = {
  id: string;
  author: string;
  at: string;
  body: string;
  title?: string;
  shot?: Ref & { box?: unknown };
  clips?: Ref[];
  images?: Ref[];
  from?: { id: string; jira?: { key: string; url: string } };
  jira?: string;
};
type C = {
  id: string;
  title?: string;
  body: string;
  page: string;
  group?: string;
  createdAt: string;
  author?: string;
  shot?: Ref;
  clips?: Ref[];
  images?: Ref[];
  replies: Reply[];
  moved?: { to: string; reply: string };
  jira?: {
    key: string;
    url: string;
    replyMedia?: Record<
      string,
      {
        up: { sha: string; name: string; id?: string }[];
        skip: { name: string; why: string }[];
      }
    >;
    dropped?: string[];
  };
};

const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(
    ([f, args]) =>
      (
        self as unknown as {
          __terr: Record<string, (...x: unknown[]) => unknown>;
        }
      ).__terr[f as string](...(args as unknown[])),
    [fn, a] as const,
  ) as Promise<T>;
/** 칸 차례와 상관없이 같은가 */
const same = (a: unknown, b: unknown): boolean => {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
              .sort()
              .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
};
/** service worker 에서 그림을 만들어 저장 → sha */
const mkImg = (e: ExtCtx, kind: 'jpeg' | 'png', w: number, h: number, tint: string) =>
  e.sw.evaluate(
    async ([k, w, h, tint]) => {
      const c = new OffscreenCanvas(w as number, h as number);
      const g = c.getContext('2d')!;
      g.fillStyle = tint as string;
      g.fillRect(0, 0, w as number, h as number);
      g.fillStyle = '#334';
      g.fillRect((w as number) * 0.2, (h as number) * 0.3, (w as number) * 0.3, (h as number) * 0.1);
      const blob = await c.convertToBlob({ type: `image/${k}`, quality: 0.9 });
      const d = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      const sha = Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
      await (
        self as unknown as {
          __terr: { putBlob: (b: unknown) => Promise<void> };
        }
      ).__terr.putBlob({ sha, type: blob.type, data: blob });
      return sha;
    },
    [kind, w, h, tint] as const,
  );
/** 가짜 영상(재생 안 되는 바이트) — 크기만 필요할 때 */
const mkBytes = (e: ExtCtx, n: number, fill: number) =>
  e.sw.evaluate(
    async ([n, fill]) => {
      const blob = new Blob([new Uint8Array(n as number).fill(fill as number)], { type: 'video/webm' });
      const d = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      const sha = Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
      await (
        self as unknown as {
          __terr: { putBlob: (b: unknown) => Promise<void> };
        }
      ).__terr.putBlob({ sha, type: blob.type, data: blob });
      return sha;
    },
    [n, fill] as const,
  );
/** 진짜 영상 — 패널(확장 페이지)에서 캔버스를 MediaRecorder 로 녹화해 저장 → sha */
async function mkWebm(e: ExtCtx): Promise<string> {
  // 빈 탭에서 녹화한다(확장 패널 탭에서는 캔버스 장면이 나오지 않았다) — 끝나면 닫는다
  // 여러 스모크가 함께 돌면 가끔 장면이 나오지 않는다 — 앞으로 가져와 세 번까지
  let b64 = '';
  for (let i = 0; i < 3 && !b64; i++) {
    const p = await e.ctx.newPage();
    await p.goto('about:blank');
    await p.bringToFront();
    b64 = await p.evaluate(async () => {
      const c = document.createElement('canvas');
      c.width = 320;
      c.height = 200;
      c.style.cssText = 'position:fixed;left:0;top:0;width:32px;height:20px;opacity:.01';
      document.body.append(c);
      const g = c.getContext('2d')!;
      // captureStream(0) + requestFrame — 그릴 때마다 한 장면(가려진 탭 · headless 에서도)
      const st = c.captureStream(0);
      const track = st.getVideoTracks()[0] as MediaStreamTrack & {
        requestFrame(): void;
      };
      const rec = new MediaRecorder(st, { mimeType: 'video/webm;codecs=vp8' });
      const parts: Blob[] = [];
      rec.ondataavailable = (x) => x.data.size && parts.push(x.data);
      rec.start(100);
      for (let t = 0; t < 30; t++) {
        g.fillStyle = `hsl(${(t * 25) % 360} 80% 50%)`;
        g.fillRect(0, 0, 320, 200);
        track.requestFrame();
        await new Promise((r) => setTimeout(r, 33));
      }
      const done = new Promise((r) => (rec.onstop = r));
      rec.stop();
      await done;
      c.remove();
      if (!parts.length) return '';
      const bytes = new Uint8Array(await new Blob(parts, { type: 'video/webm' }).arrayBuffer());
      let s = '';
      for (const x of bytes) s += String.fromCharCode(x);
      return btoa(s);
    });
    await p.close();
  }
  if (!b64) throw new Error('시험 영상 — MediaRecorder 가 세 번 다 아무것도 내지 않았다');
  return e.sw.evaluate(async (b64) => {
    const raw = atob(b64);
    const u = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i);
    const blob = new Blob([u], { type: 'video/webm' });
    const d = await crypto.subtle.digest('SHA-256', u);
    const sha = Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
    await (self as unknown as { __terr: { putBlob: (b: unknown) => Promise<void> } }).__terr.putBlob({ sha, type: blob.type, data: blob });
    return sha;
  }, b64);
}
/** 클립보드 — 첫 항목의 형식 · PNG 크기 · 한 점의 색 */
const readClip = (p: Page, at?: { x: number; y: number }) =>
  p.evaluate(async (at) => {
    try {
      const items = await navigator.clipboard.read();
      const types = items.flatMap((i) => i.types);
      if (!types.includes('image/png')) return { types, w: 0, h: 0, px: [] as number[] };
      const b = await items[0]!.getType('image/png');
      const bmp = await createImageBitmap(b);
      const cv = new OffscreenCanvas(bmp.width, bmp.height);
      const g = cv.getContext('2d')!;
      g.drawImage(bmp, 0, 0);
      const px = at ? [...g.getImageData(Math.floor(at.x * bmp.width), Math.floor(at.y * bmp.height), 1, 1).data] : [];
      return { types, w: bmp.width, h: bmp.height, px };
    } catch (x) {
      return {
        types: [] as string[],
        w: 0,
        h: 0,
        px: [] as number[],
        err: String(x),
      };
    }
  }, at);
const clearClip = (p: Page) => p.evaluate(() => navigator.clipboard.writeText('비움'));
const red = (px: number[]) => px.length >= 3 && px[0]! > 180 && px[1]! < 90 && px[2]! < 90;

async function setup(e: ExtCtx, SITE: string) {
  const page = await e.ctx.newPage();
  await page.goto(SITE, { waitUntil: 'load' });
  await wait(800);
  const origin = new URL(SITE).origin;
  const root = origin + new URL(SITE).pathname;
  const tid = await e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, origin);
  await sw(e, 'enableSite', origin, tid);
  return { page, origin, root, tid };
}

export const extReplySpecs: Spec[] = [
  {
    name: 'ext-reply',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => server.close());
      const { page, origin, root, tid } = await setup(e, SITE);
      await e.ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
      const swWarns: string[] = [];
      e.sw.on('console', (m) => m.type() === 'warning' && swWarns.push(m.text()));

      // 페이지에 있는 요소 하나(마커 · 강조) — id 가 있고 보이는 것(시작 화면은 사라진다)
      await page.waitForFunction(() => !document.getElementById('splash') || getComputedStyle(document.getElementById('splash')!).display === 'none' || document.getElementById('splash')!.classList.length > 0, undefined, { timeout: 8000 }).catch(() => null);
      await wait(1500);
      const live = await page.evaluate(() => {
        const el = [...document.querySelectorAll<HTMLElement>('body [id]')].find((x) => {
          const r = x.getBoundingClientRect();
          return r.width > 20 && r.height > 10 && r.top >= 0 && r.top < innerHeight - 20 && getComputedStyle(x).visibility !== 'hidden' && !x.closest('svg, #splash');
        });
        return el ? { id: el.id, tag: el.tagName.toLowerCase() } : null;
      });
      check('페이지에 대상으로 쓸 요소가 있다', !!live, JSON.stringify(live));
      const fpOk = {
        id: live?.id,
        selector: `#${live?.id}`,
        tag: live?.tag ?? 'div',
        classes: [],
        attrs: {},
        ancestry: [],
      };
      const fpGone = {
        id: 'terr-no-such',
        selector: '#terr-no-such',
        tag: 'section',
        classes: ['nope'],
        attrs: {},
        ancestry: [],
      };
      const anchor = (fp: unknown) => ({ fp, trail: [], page: root });

      const panel = await e.ctx.newPage();
      panel.on('dialog', (d) => void d.accept());
      const errs: string[] = [];
      panel.on('pageerror', (x) => errs.push(x.message));
      const infos: string[] = [];
      const panelWarns: string[] = [];
      panel.on('console', (m) => {
        if (m.type() === 'info') infos.push(m.text());
        if (m.type() === 'warning') panelWarns.push(m.text());
      });
      // 사이드 패널 크기 — 사용자가 쓰는 폭
      await panel.setViewportSize({ width: 420, height: 900 });
      await panel.goto(`chrome-extension://${e.id}/panel.html`);

      const shot = await mkImg(e, 'jpeg', 800, 500, '#e8eef5');
      const img = await mkImg(e, 'jpeg', 120, 80, '#3F7D2B');
      const clip = await mkWebm(e);
      const BOX = { x: 0.2, y: 0.3, w: 0.3, h: 0.1 };
      const g = await sw<{ id: string }>(e, 'addGroup', root, '받는 그룹');
      const save = async (d: Record<string, unknown>) => {
        const c = await sw<C>(e, 'save', {
          url: SITE,
          page: root,
          pageTitle: 'P',
          body: '',
          ...d,
        });
        await wait(15);
        return c;
      };
      // #1 옮길 것(그림 · 영상 · 캡처 · 마커) · #2 받을 것(그룹 안) · #3 다른 것 · #4 찾지 못할 것 · #5 다른 페이지 · #6 찍은 화면 없음
      const src = await save({
        title: '옮길 것',
        body: '버튼이 겹칩니다',
        anchor: anchor(fpOk),
        shot: { sha: shot, w: 800, h: 500, box: BOX },
        clips: [
          {
            id: 'k1',
            sha: clip,
            type: 'video/webm',
            ms: 900,
            w: 320,
            h: 200,
            author: '',
            at: new Date().toISOString(),
          },
        ],
        images: [{ sha: img, type: 'image/jpeg', w: 120, h: 80, name: '그림-1.jpg' }],
      });
      const tgt = await save({
        title: '받을 것',
        body: '여기에 모은다',
        group: g.id,
      });
      const third = await save({ title: '다른 것', body: '셋째' });
      const gone = await save({
        title: '찾지 못할 것',
        body: '요소가 바뀜',
        anchor: anchor(fpGone),
        shot: { sha: shot, w: 800, h: 500, box: BOX },
      });
      const other = await save({
        url: `${origin}/elsewhere.html`,
        page: `${origin}/elsewhere.html`,
        title: '다른 페이지',
        body: '다른 곳',
        shot: { sha: shot, w: 800, h: 500, box: BOX },
      });
      const found = await save({
        title: '찾을 것',
        body: '그대로',
        anchor: anchor(fpOk),
        shot: { sha: shot, w: 800, h: 500, box: BOX },
      });
      const plain = await save({ title: '찍은 화면 없음', body: '글만' });
      await page.bringToFront();
      const card = (id: string) => `.card[data-id="${id}"]`;
      await until(() => panel.$(card(plain.id)), 8000);
      const no = (id: string) => panel.$eval(`${card(id)} .tagb .no`, (x) => x.textContent).catch(() => '');
      const state = () => e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [tid] as const) as Promise<{ markers: number; pop: boolean } | null>;
      const msg = () => panel.textContent('#msg');
      const get = (id: string) => sw<C | undefined>(e, 'raw', id);

      // 카드 줄 — 답글로 넣기는 모든 카드, 캡처 보기는 찍은 화면이 있는 카드만
      const acts = (id: string) => panel.$$eval(`${card(id)} .acts > *`, (x) => x.map((b) => (b as HTMLElement).getAttribute('aria-label')).join(','));
      check('카드 줄 — 찍은 화면이 있으면 답글로 넣기 · 캡처 보기', /^편집,답글,답글로 넣기,캡처 보기,그룹/.test(await acts(src.id)), await acts(src.id));
      check('카드 줄 — 찍은 화면이 없으면 캡처 보기가 없다', /^편집,답글,답글로 넣기,그룹/.test(await acts(plain.id)) && !(await panel.$(`${card(plain.id)} .shot-ico`)), await acts(plain.id));
      check('카드에는 찍은 화면 그림을 두지 않는다', !(await panel.$(`${card(src.id)} > img`)));

      // 그림 · 영상 단추 — 카드의 그림마다 복사, 영상마다 장면 복사 · 파일
      check('카드 그림 — 복사 단추', !!(await panel.$(`${card(src.id)} .terr-att-fig .terr-att-copy`)));
      check('카드 영상 — 장면 복사 · 파일 단추', !!(await panel.$(`${card(src.id)} .clip-bar .clip-copy`)) && !!(await panel.$(`${card(src.id)} .clip-bar .clip-file[draggable="true"]`)));
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'plain'));
      await shotTo(panel, 'copy-buttons-default', card(src.id));
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'terrarium'));
      await shotTo(panel, 'copy-buttons-terrarium', card(src.id));
      await dumpTo(panel, 'copy-buttons', card(src.id));

      // 그림 복사 → 클립보드에 image/png (JPEG 를 PNG 로)
      await clearClip(panel);
      await panel.click(`${card(src.id)} .terr-att-copy`);
      const c1 = await until(async () => {
        const r = await readClip(panel);
        return r.w ? r : null;
      }, 4000);
      check('그림 복사 — 클립보드에 image/png 하나(JPEG → PNG), 크기 그대로', !!c1 && c1.types.join() === 'image/png' && c1.w === 120 && c1.h === 80, JSON.stringify(c1 ?? (await readClip(panel))));
      check('그림 복사 — 단추가 잠깐 됨 표시', (await panel.$eval(`${card(src.id)} .terr-att-copy`, (b) => (b as HTMLElement).dataset.copied)) === '1');
      // 영상 — 지금 장면을 그림으로
      // 재생하지 않은 영상 — 첫 장면(복사 단추가 그 장면을 기다린다)
      const vs = await panel.evaluate(
        (sel) => {
          const v = document.querySelector<HTMLVideoElement>(sel);
          return v ? `${v.readyState} ${v.videoWidth}×${v.videoHeight}` : 'none';
        },
        `${card(src.id)} video`,
      );
      await clearClip(panel);
      await panel.click(`${card(src.id)} .clip-copy`);
      const c2 = await until(async () => {
        const r = await readClip(panel, { x: 0.5, y: 0.5 });
        return r.w ? r : null;
      }, 4000);
      check('영상 — 지금 장면 복사는 그 장면의 PNG(영상 크기)', !!c2 && c2.types.join() === 'image/png' && c2.w === 320 && c2.h === 200 && c2.px[3] === 255, `${vs} · ${JSON.stringify(c2)}`);
      // 영상 파일 — 끌면 DownloadURL(형식:이름:blob 주소), 누르면 내려받기
      const dl = await panel.evaluate(
        (sel) => {
          const b = document.querySelector<HTMLElement>(sel)!;
          const dt = new DataTransfer();
          b.dispatchEvent(
            new DragEvent('dragstart', {
              dataTransfer: dt,
              bubbles: true,
              cancelable: true,
            }),
          );
          return dt.getData('DownloadURL');
        },
        `${card(src.id)} .clip-file`,
      );
      check('영상 파일 — 끌기는 DownloadURL video/webm:이름.webm:blob 주소', /^video\/webm:테라리움-1-녹화-1\.webm:blob:chrome-extension:\/\//.test(dl), dl);
      const [down] = await Promise.all([panel.waitForEvent('download', { timeout: 8000 }).catch(() => null), panel.click(`${card(src.id)} .clip-file`)]);
      const dpath = down ? await down.path().catch(() => null) : null;
      const dsize = dpath ? readFileSync(dpath).length : 0;
      const csize = await e.sw.evaluate(
        (s) =>
          new Promise<number>((ok) => {
            const r = indexedDB.open('terrarium');
            r.onsuccess = () => {
              const q = r.result.transaction('blobs').objectStore('blobs').get(s);
              q.onsuccess = () => ok((q.result?.data as Blob | undefined)?.size ?? -1);
              q.onerror = () => ok(-2);
            };
            r.onerror = () => ok(-3);
          }),
        clip,
      );
      check('영상 파일 — 누르면 같은 파일을 내려받는다', !!down && down.suggestedFilename() === '테라리움-1-녹화-1.webm' && dsize === csize && dsize > 0, `${down?.suggestedFilename()} · ${dsize} / ${csize}`);

      // 캡처 보기 — 단추로 연다, 붉은 상자 자리, 복사는 상자를 그린 PNG
      await panel.click(`${card(src.id)} .shot-ico`);
      await until(() => panel.$('.shotv .shotv-img[src^="blob:"]'), 4000);
      await panel.waitForFunction(() => (document.querySelector('.shotv-img') as HTMLImageElement | null)?.complete === true);
      const geo = await panel.evaluate(() => {
        const f = document.querySelector('.shotv-frame')!.getBoundingClientRect();
        const b = document.querySelector('.shotv-box')!.getBoundingClientRect();
        return {
          fw: f.width,
          fh: f.height,
          x: (b.left - f.left) / f.width,
          y: (b.top - f.top) / f.height,
          w: b.width / f.width,
          h: b.height / f.height,
          vw: innerWidth,
        };
      });
      check('캡처 보기 — 패널 폭에 맞춘다(그림 비율 그대로)', geo.fw <= geo.vw && Math.abs(geo.fh / geo.fw - 500 / 800) < 0.01, JSON.stringify(geo));
      check('캡처 보기 — 붉은 상자가 고른 자리에', Math.abs(geo.x - BOX.x) < 0.01 && Math.abs(geo.y - BOX.y) < 0.01 && Math.abs(geo.w - BOX.w) < 0.01 && Math.abs(geo.h - BOX.h) < 0.01, JSON.stringify(geo));
      // 화면에서 상자 왼쪽 선이 붉은가 — 패널의 스크린샷을 패널에서 풀어 본다
      const fr = (await (await panel.$('.shotv-frame'))!.boundingBox())!;
      const png = (await panel.screenshot({ clip: fr })).toString('base64');
      const edge = await panel.evaluate(
        async ([b64, bx, by, bh]) => {
          const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
          const cv = new OffscreenCanvas(bmp.width, bmp.height);
          const gg = cv.getContext('2d')!;
          gg.drawImage(bmp, 0, 0);
          const x = Math.round(bx * bmp.width) - 1;
          const y = Math.round((by + bh / 2) * bmp.height);
          return [...gg.getImageData(x, y, 1, 1).data];
        },
        [png, BOX.x, BOX.y, BOX.h] as const,
      );
      check('캡처 보기 — 상자 선은 붉다(화면 점)', red(edge), JSON.stringify(edge));
      await shotTo(panel, 'shot-viewer-terrarium');
      await dumpTo(panel, 'shot-viewer', '.shotv');
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'plain'));
      await shotTo(panel, 'shot-viewer-default');
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'terrarium'));
      await clearClip(panel);
      await panel.click('.shotv-copy');
      // 상자 선은 상자 바깥에 그린다(굵기 3px) — 상자 왼쪽 바로 바깥 점
      const c3 = await until(async () => {
        const r = await readClip(panel, {
          x: (BOX.x * 800 - 1.5) / 800,
          y: BOX.y + BOX.h / 2,
        });
        return r.w ? r : null;
      }, 4000);
      check('캡처 복사 — 상자를 그린 PNG(찍은 크기), 상자 선 자리가 붉다', !!c3 && c3.w === 800 && c3.h === 500 && red(c3.px), JSON.stringify(c3));
      await panel.click('.shotv-zi');
      check(
        '캡처 보기 — 크게(+) 누르면 패널보다 넓어져 스크롤',
        await panel.evaluate(() => {
          const s = document.querySelector('.shotv-scroll')!;
          return s.scrollWidth > s.clientWidth;
        }),
      );
      await panel.keyboard.press('Escape');
      check('캡처 보기 — Esc 로 닫힌다', !!(await until(async () => !(await panel.$('.shotv')), 2000)));
      await panel.click(`${card(src.id)} .shot-ico`);
      await until(() => panel.$('.shotv'), 2000);
      await panel.click('.shotv-scroll', {
        position: { x: 5, y: (await panel.evaluate(() => innerHeight)) - 60 },
      });
      check('캡처 보기 — 바깥을 누르면 닫힌다', !!(await until(async () => !(await panel.$('.shotv')), 2000)));
      await panel.click(`${card(src.id)} .shot-ico`);
      await until(() => panel.$('.shotv'), 2000);
      await panel.click('.shotv-x');
      check('캡처 보기 — × 로 닫힌다', !!(await until(async () => !(await panel.$('.shotv')), 2000)));

      // 카드를 눌렀다 — 찾으면 페이지 강조(보기 창), 캡처 보기는 열지 않는다
      const nInfo = infos.length;
      await panel.click(`${card(found.id)} .card-head .title`);
      const popped = await until(async () => ((await state())?.pop ? true : null), 3000);
      await wait(400);
      check('카드 누름 — 페이지에서 찾으면 페이지 창, 캡처 보기는 열지 않는다', !!popped && !(await panel.$('.shotv')), JSON.stringify({ pop: popped, infos: infos.slice(nInfo) }));
      // 못 찾으면 — 달 때 찍은 화면을 연다(console.info 에 까닭)
      await panel.click(`${card(gone.id)} .card-head .title`);
      check('카드 누름 — 페이지에서 대상을 못 찾으면 캡처 보기가 저절로', !!(await until(() => panel.$('.shotv'), 3000)));
      check(
        '저절로 연 까닭 — console.info',
        infos.slice(nInfo).some((x) => x.startsWith('테라리움: 캡처 보기를 연다') && x.includes('대상 요소를 찾지 못함')),
        JSON.stringify(infos.slice(nInfo)),
      );
      await shotTo(panel, 'shot-viewer-auto');
      await panel.keyboard.press('Escape');
      await until(async () => !(await panel.$('.shotv')), 2000);
      // 다른 페이지에 단 것 — 캡처 보기
      const nInfo2 = infos.length;
      await panel.click(`${card(other.id)} .card-head .title`);
      check('카드 누름 — 다른 페이지에 단 Comment 는 캡처 보기', !!(await until(() => panel.$('.shotv'), 3000)) && infos.slice(nInfo2).some((x) => x.includes('다른 페이지에 단 Comment')), JSON.stringify(infos.slice(nInfo2)));
      await panel.keyboard.press('Escape');
      await until(async () => !(await panel.$('.shotv')), 2000);
      // 찍은 화면이 없는 것 — 예전 그대로(캡처 보기 없음)
      await panel.click(`${card(plain.id)} .card-head .title`);
      await wait(500);
      check('카드 누름 — 찍은 화면이 없으면 캡처 보기 없음', !(await panel.$('.shotv')));
      await page.keyboard.press('Escape').catch(() => undefined);

      // 답글로 넣기 — 고르기 · Esc · 취소
      const markers0 = (await state())?.markers ?? -1;
      const n0 = {
        src: await no(src.id),
        tgt: await no(tgt.id),
        third: await no(third.id),
      };
      await panel.click(`${card(src.id)} .toreply-ico`);
      check(
        '답글로 넣기 — 고르는 줄 · 옮길 카드 점선 · 나머지는 넣을 곳',
        !!(await until(() => panel.$('#list.is-moving'), 2000)) && (await panel.isVisible('#move-bar')) && !!(await panel.$(`${card(src.id)}.is-src`)) && !!(await panel.$(`${card(tgt.id)}.is-target`)),
        (await panel.textContent('#move-bar')) ?? '',
      );
      check('고르는 줄 — "#1 옮길 것 — 넣을 Comment 를 누릅니다"', ((await panel.textContent('#move-bar .mv-text')) ?? '') === `#${n0.src} 옮길 것 — 넣을 Comment 를 누릅니다`, (await panel.textContent('#move-bar .mv-text')) ?? '');
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'plain'));
      await shotTo(panel, 'pick-target-default');
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'terrarium'));
      await shotTo(panel, 'pick-target-terrarium');
      await dumpTo(panel, 'pick-target', 'body');
      await panel.keyboard.press('Escape');
      check('고르기 — Esc 로 그만', !!(await until(async () => !(await panel.$('#list.is-moving')), 2000)) && !(await panel.isVisible('#move-bar')));
      await panel.click(`${card(src.id)} .toreply-ico`);
      await until(() => panel.$('#list.is-moving'), 2000);
      await panel.click('#move-x');
      check('고르기 — 취소로 그만', !!(await until(async () => !(await panel.$('#list.is-moving')), 2000)));
      await panel.click(`${card(src.id)} .toreply-ico`);
      await until(() => panel.$('#list.is-moving'), 2000);
      await panel.click(`${card(src.id)} .body`);
      await wait(400);
      check('고르기 — 자기 자신은 고를 수 없다(그대로 고르는 중)', !!(await panel.$('#list.is-moving')) && !!(await get(src.id)) && !(await get(src.id))?.moved);
      // 서비스 워커도 막는다 — 자기 자신 · 없는 것 · 다른 사이트
      const self1 = await sw<{ error?: string }>(e, 'moveToReply', src.id, src.id);
      const nope = await sw<{ error?: string }>(e, 'moveToReply', src.id, 'no-such-id');
      const far = await sw<C>(e, 'save', {
        url: 'https://far.test/a',
        page: 'https://far.test/a',
        title: '남의 사이트',
        body: '',
      });
      const cross = await sw<{ error?: string }>(e, 'moveToReply', src.id, far.id);
      check('서비스 워커 — 자기 자신 · 없는 것 · 다른 사이트는 거절', !!self1.error && !!nope.error && !!cross.error, JSON.stringify([self1, nope, cross]));

      const before = { src: await get(src.id), tgt: await get(tgt.id) };
      await panel.click(`${card(tgt.id)} .body`);
      const moved = await until(async () => ((await get(src.id))?.moved ? get(src.id) : null), 4000);
      const t1 = await get(tgt.id);
      const r1 = t1?.replies.at(-1);
      check('답글로 넣기 — 옮긴 Comment 는 moved 로 남는다(지우지 않는다)', !!moved?.moved && moved.moved.to === tgt.id && moved.moved.reply === r1?.id, JSON.stringify(moved?.moved));
      check(
        '답글 — 제목 · 본문 · 작성자 · 단 시각 · 캡처 · 영상 · 그림째로',
        !!r1 &&
          r1.title === '옮길 것' &&
          r1.body === '버튼이 겹칩니다' &&
          r1.author === (before.src?.author ?? '') &&
          r1.at === src.createdAt &&
          r1.shot?.sha === shot &&
          r1.clips?.[0]?.sha === clip &&
          r1.images?.[0]?.sha === img &&
          r1.from?.id === src.id &&
          !r1.from.jira,
        JSON.stringify(r1),
      );
      check('답글로 넣기 — 카드가 사라지고 고르기가 끝난다', !!(await until(async () => !(await panel.$(card(src.id))), 3000)) && !(await panel.$('#list.is-moving')));
      check('알림 — "#1 을 #2 의 답글로 넣었습니다"', ((await msg()) ?? '') === `#${n0.src} 을 #${n0.tgt} 의 답글로 넣었습니다`, (await msg()) ?? '');
      check(
        '번호는 그대로 — 받은 카드 · 다른 카드 번호가 당겨지지 않는다',
        (await no(tgt.id)) === n0.tgt && (await no(third.id)) === n0.third,
        JSON.stringify({
          n0,
          tgt: await no(tgt.id),
          third: await no(third.id),
        }),
      );
      const markers1 = await until(async () => {
        const s = await state();
        return s && s.markers === markers0 - 1 ? s.markers : null;
      }, 4000);
      check('페이지 마커 — 옮긴 Comment 의 마커가 사라진다', markers1 === markers0 - 1, `${markers0} → ${(await state())?.markers}`);
      const rsel = `${card(tgt.id)} .reply[data-id="${r1?.id}"]`;
      await until(() => panel.$(`${rsel} video`), 4000);
      check(
        '패널 답글 — 제목 · 그림(복사 단추) · 캡처 단추 · 영상(장면 복사 · 파일)',
        (await panel.textContent(`${rsel} .r-title`)) === '옮길 것' &&
          !!(await panel.$(`${rsel} .terr-att-copy`)) &&
          !!(await panel.$(`${rsel} .shot-ico`)) &&
          !!(await panel.$(`${rsel} video`)) &&
          !!(await panel.$(`${rsel} .clip-copy`)) &&
          !!(await panel.$(`${rsel} .clip-file`)),
      );
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'plain'));
      await shotTo(panel, 'reply-media-default', card(tgt.id));
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'terrarium'));
      await shotTo(panel, 'reply-media-terrarium', card(tgt.id));
      await dumpTo(panel, 'reply-media', card(tgt.id));
      await shotTo(panel, 'card-actions-terrarium', `${card(tgt.id)} .acts`);
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'plain'));
      await shotTo(panel, 'card-actions-default', `${card(tgt.id)} .acts`);
      await panel.evaluate(() => (document.documentElement.dataset.theme = 'terrarium'));
      // 답글의 캡처 — 단추로 같은 보기
      await panel.click(`${rsel} .shot-ico`);
      check('답글 캡처 — 같은 캡처 보기(붉은 상자)', !!(await until(() => panel.$('.shotv .shotv-box'), 3000)));
      await panel.keyboard.press('Escape');
      await until(async () => !(await panel.$('.shotv')), 2000);
      // 새 Comment 는 비운 번호를 이어받지 않는다
      const fresh = await save({ title: '새것', body: '' });
      await until(() => panel.$(card(fresh.id)), 4000);
      const nf = await no(fresh.id);
      check('새 Comment — 옮긴 번호를 다시 쓰지 않는다(맨 뒤 번호)', nf === '8', `${nf}`);

      // 내보내기 — 답글의 그림 · 영상 · 캡처 블롭이 파일에, 옮긴 Comment 는 없다
      await panel.evaluate(`window.showSaveFilePicker = async (o) => (await navigator.storage.getDirectory()).getFileHandle(o.suggestedName, { create: true });`);
      await panel.evaluate(() => {
        document.getElementById('msg')!.textContent = '';
      });
      await panel.click('#save');
      await panel.click('#save-now');
      const sm = (await until(async () => (((await msg()) ?? '').startsWith('저장 — ') ? msg() : null), 15000)) ?? '';
      const fname = /저장 — (.+?\.terr\.html)/.exec(sm)?.[1] ?? '';
      const html = fname ? await panel.evaluate(async (n) => (await (await (await navigator.storage.getDirectory()).getFileHandle(n)).getFile()).text(), fname) : '';
      const file = join(tempDir('replyexp'), 'doc.terr.html');
      writeFileSync(file, html);
      const parsed = html ? parseManna(html) : null;
      const anns = parsed?.doc.screens.flatMap((s) => s.annotations) ?? [];
      const ta = anns.find((a) => a.id === tgt.id);
      const tr = ta?.replies.find((r) => r.id === r1?.id);
      check(
        '내보낸 문서 — 옮긴 Comment 는 없고 받은 Comment 의 답글에 캡처 · 영상 · 그림',
        !anns.some((a) => a.id === src.id) && tr?.shot?.sha === shot && tr.clips?.[0]?.sha === clip && tr.images?.[0]?.sha === img && !('moved' in (ta as object)),
        JSON.stringify(tr),
      );
      check('내보낸 문서 — 답글 블롭 셋이 파일 안에', !!parsed && [shot, clip, img].every((s) => parsed.blobs.has(s)), sm);

      // 테라리움 보기(확장 없는 크롬) — 답글에 캡처 · 그림 · 영상
      const { page: viewer, errors } = await openDoc(file, '받는사람', false);
      await until(() => viewer.$(`.gal-item[data-id="${tgt.id}"]`), 10000);
      await viewer.click(`.gal-item[data-id="${tgt.id}"] .gal-main`);
      const vr = await until(() => viewer.$('.gal-view .reply .reply-media'), 6000);
      await viewer.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('.gal-view .reply-media img')].every((i) => i.complete && i.naturalWidth > 0), undefined, { timeout: 6000 }).catch(() => null);
      const vinfo = await viewer.evaluate(() => {
        const m = document.querySelector('.gal-view .reply-media');
        const box = m?.querySelector<HTMLElement>('.reply-shot-box');
        return {
          title: document.querySelector('.gal-view .reply-title')?.textContent,
          imgs: [...(m?.querySelectorAll<HTMLImageElement>('img') ?? [])].map((i) => i.naturalWidth),
          video: !!m?.querySelector('video[src]'),
          box: box ? [box.style.left, box.style.top, box.style.width, box.style.height].join(' ') : '',
        };
      });
      check('테라리움 보기 — 답글 제목 · 캡처(붉은 상자) · 그림 · 영상', !!vr && vinfo.title === '옮길 것' && vinfo.imgs.length === 2 && vinfo.imgs.every((w) => w > 0) && vinfo.video && vinfo.box === '20% 30% 30% 10%', JSON.stringify(vinfo));
      check('테라리움 보기 — 오류 없음', errors.length === 0, errors.join(' | '));
      if (SHOTS) {
        await (await viewer.$('.gal-view .reply'))?.scrollIntoViewIfNeeded();
        await shotTo(viewer, 'viewer-reply-media');
        await shotTo(viewer, 'viewer-reply-media-detail', '.gal-view .reply');
        await dumpTo(viewer, 'viewer-reply-media', '.gal-view .replies, .gal-view .reply');
      }

      // Ctrl+Z — 옮긴 Comment 가 그대로, 답글은 빠진다
      await panel.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await panel.keyboard.press('Control+z');
      const back = await until(async () => {
        const c = await get(src.id);
        return c && !c.moved ? c : null;
      }, 4000);
      check('Ctrl+Z — 옮긴 Comment 가 그대로(moved 없이 같은 값)', !!back && same(back, before.src), JSON.stringify({ back, was: before.src }));
      check('Ctrl+Z — 받은 Comment 의 답글이 빠진다', same(await get(tgt.id), before.tgt), JSON.stringify((await get(tgt.id))?.replies.map((r) => r.id)));
      check('Ctrl+Z — 카드 · 번호 · 알림이 돌아온다', !!(await until(() => panel.$(card(src.id)), 3000)) && (await no(src.id)) === n0.src && ((await msg()) ?? '') === '답글로 넣기를 되돌렸습니다', `${await no(src.id)} · ${await msg()}`);
      check('Ctrl+Z — 페이지 마커도 돌아온다', (await until(async () => ((await state())?.markers === markers0 ? true : null), 4000)) === true, `${(await state())?.markers}`);

      // 깨진 예전 데이터 — 답글의 캡처 · 그림 블롭이 저장소에 없으면 카드는 그려지고 로그에 남는다
      const lost = 'f'.repeat(64);
      const broken = await save({ title: '깨진 답글', body: '' });
      const raw = await get(broken.id);
      await e.sw.evaluate(
        (v) =>
          new Promise<void>((ok, no) => {
            const r = indexedDB.open('terrarium');
            r.onsuccess = () => {
              const tx = r.result.transaction('comments', 'readwrite');
              tx.objectStore('comments').put(v);
              tx.oncomplete = () => ok();
              tx.onerror = () => no(tx.error);
            };
            r.onerror = () => no(r.error);
          }),
        {
          ...raw,
          replies: [
            {
              id: 'old-r',
              author: '',
              at: raw!.createdAt,
              body: '예전 답글',
              images: [{ sha: lost, type: 'image/png', w: 1, h: 1 }],
              shot: { sha: lost, w: 10, h: 10 },
              clips: [
                {
                  id: 'z',
                  sha: lost,
                  type: 'video/webm',
                  ms: 1,
                  w: 1,
                  h: 1,
                  author: '',
                  at: raw!.createdAt,
                },
              ],
            },
          ],
        },
      );
      await save({ title: '다시 그리기', body: '' });
      const okOld = await until(() => panel.$(`${card(broken.id)} .reply[data-id="old-r"]`), 4000);
      check('깨진 답글 — 없는 블롭이어도 카드 · 답글 글은 그려진다', !!okOld && (await panel.textContent(`${card(broken.id)} .reply[data-id="old-r"] .body`)) === '예전 답글');
      await panel.click(`${card(broken.id)} .reply[data-id="old-r"] .shot-ico`).catch(() => undefined);
      const miss = await until(() => panel.$('.shotv.is-missing'), 3000);
      check('깨진 답글 캡처 — 보기는 "찍은 화면 파일이 없습니다" · 로그에 남는다', !!miss && panelWarns.some((w) => w.startsWith('테라리움: 캡처 보기 — 찍은 화면이 저장소에 없다')), JSON.stringify(panelWarns.slice(-3)));
      check(
        '깨진 답글 그림 · 영상 — 로그에 남는다',
        panelWarns.some((w) => w.startsWith('테라리움: ') && w.includes(lost)),
        JSON.stringify(panelWarns.slice(-5)),
      );
      await panel.keyboard.press('Escape');
      check('패널 오류 없음', errs.length === 0, errs.join(' | '));
    },
  },
  {
    name: 'ext-reply-jira',
    kind: 'ext',
    files,
    async run() {
      const jira = await startMockJira('cloud');
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => {
        server.close();
        void jira.close();
      });
      const swWarns: string[] = [];
      e.sw.on('console', (m) => m.type() === 'warning' && swWarns.push(m.text()));
      type St = {
        issues: MockIssue[];
        log: { method: string; path: string }[];
      };
      const state = async () => (await (await fetch(`${jira.url}/__mock/state`)).json()) as St;
      const issue = async (key: string) => (await state()).issues.find((i) => i.key === key);
      const setMock = (b: unknown) =>
        fetch(`${jira.url}/__mock/set`, {
          method: 'POST',
          body: JSON.stringify(b),
        });
      const lp = await e.ctx.newPage();
      await lp.goto(`${jira.url}/login`);
      const { page, origin, root } = await setup(e, SITE);
      await e.sw.evaluate(
        async (m) =>
          chrome.storage.local.set({
            jira: { groups: {}, deploy: {}, who: {}, maps: [m] },
          }),
        {
          site: origin,
          base: jira.url,
          project: 'QA',
          type: '10010',
          typeName: '버그',
          labels: [],
          hasLabels: true,
        },
      );
      const panel = await e.ctx.newPage();
      const errs: string[] = [];
      panel.on('pageerror', (x) => errs.push(x.message));
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await until(() => panel.evaluate((h) => document.getElementById('l-path')?.textContent?.startsWith(h) ?? false, new URL(SITE).host), 6000);
      const msgOf = <T>(m: Record<string, unknown>) => panel.evaluate((m) => chrome.runtime.sendMessage(m), m) as Promise<T>;
      const get = (id: string) => sw<C | undefined>(e, 'raw', id);

      const shot = await mkImg(e, 'jpeg', 800, 500, '#e8eef5');
      const img = await mkImg(e, 'png', 120, 80, '#3F7D2B');
      const clip = await mkBytes(e, 4000, 7);
      const big = await mkBytes(e, 60000, 9);
      const lost = 'e'.repeat(64);
      const save = (d: Record<string, unknown>) =>
        sw<C>(e, 'save', {
          url: SITE,
          page: root,
          pageTitle: 'P',
          body: '본문',
          ...d,
        });
      const tgt = await save({ title: '받을 이슈', body: '모으는 곳' });
      const src = await save({
        title: '옮길 [것] | !굵게!',
        body: '겹칩니다',
        shot: {
          sha: shot,
          w: 800,
          h: 500,
          box: { x: 0.2, y: 0.3, w: 0.3, h: 0.1 },
        },
        clips: [
          {
            id: 'k1',
            sha: clip,
            type: 'video/webm',
            ms: 1000,
            w: 10,
            h: 10,
            author: '',
            at: new Date().toISOString(),
          },
          {
            id: 'k2',
            sha: big,
            type: 'video/webm',
            ms: 1000,
            w: 10,
            h: 10,
            author: '',
            at: new Date().toISOString(),
          },
        ],
        images: [{ sha: img, type: 'image/png', w: 120, h: 80, name: '그림-1.png' }],
      });
      type Sent = { key?: string; error?: string };
      const st = await msgOf<Sent>({ t: 'jiraSend', id: tgt.id });
      const ss = await msgOf<Sent>({ t: 'jiraSend', id: src.id });
      check('받을 Comment · 옮길 Comment 를 Jira 로 보냈다', !!st.key && !!ss.key, JSON.stringify([st, ss]));
      const srcBefore = await issue(ss.key!);

      // 큰 영상은 413
      await setMock({ maxAttach: 40000 });
      const r = await sw<{ ok?: boolean; reply?: string; error?: string }>(e, 'moveToReply', src.id, tgt.id);
      check('답글로 넣기 — 서비스 워커', !!r.ok && !!r.reply, JSON.stringify(r));
      const pre = `r${(r.reply ?? '').replace(/-/g, '').slice(0, 8)}-`;
      const ti = await until(async () => {
        const i = await issue(st.key!);
        return i?.comments.some((c) => c.v === '2') ? i : null;
      }, 8000);
      const cm = ti?.comments.find((c) => c.v === '2');
      const names = (ti?.attachments ?? []).map((a) => a.name);
      check(
        '받을 이슈 — 캡처(PNG) · 영상 · 그림이 r<답글 id>- 이름으로 첨부',
        names.length === 3 && names.every((n) => n.startsWith(pre)) && names.some((n) => n.endsWith('.png') && n.includes('화면캡처')) && names.some((n) => n.endsWith('.webm')) && names.some((n) => n.endsWith('그림-1.png')),
        JSON.stringify(names),
      );
      const body = String(cm?.body ?? '');
      const pics = names.filter((n) => !n.endsWith('.webm'));
      const vid = names.find((n) => n.endsWith('.webm'));
      check('v2 댓글 — 그림은 !이름|thumbnail!, 영상은 [^이름]', pics.every((n) => body.includes(`!${n}|thumbnail!`)) && !!vid && body.includes(`[^${vid}]`), body);
      check('v2 댓글 — 제목(굵게, 위키 글자는 그대로) · 본문', body.startsWith('*옮길 \\[것\\] \\| \\!굵게\\!*\n\n겹칩니다'), body);
      check('v2 댓글 — 원래 Jira 이슈 키 · 주소', body.includes(`원래 Jira 이슈: [${ss.key}|`), body);
      check('v2 댓글 — 413 큰 영상은 이름과 까닭', /첨부하지 않은 파일: .*녹화-2\.webm \(너무 큼\)/.test(body), body);
      check(
        '413 — 로그에 남는다',
        swWarns.some((w) => w.startsWith('테라리움: ') && w.includes('너무 커서')),
        JSON.stringify(swWarns.slice(-4)),
      );
      const after = await issue(ss.key!);
      check(
        '옮긴 Comment 의 이슈는 그대로(첨부 · 댓글 · 요약)',
        same(after, srcBefore),
        JSON.stringify({
          before: srcBefore?.comments.length,
          after: after?.comments.length,
        }),
      );
      const tc = await until(async () => {
        const c = await get(tgt.id);
        return c?.replies.at(-1)?.jira ? c : null;
      }, 4000);
      const rm = tc?.jira?.replyMedia?.[r.reply!];
      check('Comment — 답글의 댓글 id · 올린 파일(첨부 id) · 못 올린 것을 기억', !!tc && tc.replies.at(-1)!.jira === cm?.id && rm?.up.length === 3 && rm.up.every((u) => !!u.id) && rm.skip.length === 1 && rm.skip[0]!.why === '너무 큼', JSON.stringify(rm));

      // 다음 동기화 — 다시 올리지 않는다
      const n0 = (await state()).log.length;
      const sy = await sw<{ ok?: boolean; error?: string }>(e, 'jiraSync', origin);
      const again = (await state()).log.slice(n0).filter((l) => l.method === 'POST' && (l.path.endsWith('/attachments') || l.path.endsWith('/comment')));
      check('다음 동기화 — 첨부 · 댓글을 다시 보내지 않는다', !!sy.ok && again.length === 0, JSON.stringify({ sy, again }));
      check('동기화 — 옮긴 Comment 의 이슈를 끌어오지 않는다(옮긴 것은 그대로)', !!(await get(src.id))?.moved);

      // 받을 이슈에 남이 단 댓글은 그대로 답글로 들어온다
      await setMock({
        comment: { key: st.key, author: '을', body: '확인했습니다' },
      });
      await sw(e, 'jiraSync', origin);
      const tc2 = await until(async () => {
        const c = await get(tgt.id);
        return c?.replies.some((x) => x.body === '확인했습니다') ? c : null;
      }, 4000);
      check('동기화 — Jira 댓글은 예전처럼 답글로(옮긴 답글은 한 번만)', !!tc2 && tc2.replies.filter((x) => x.id === r.reply).length === 1, JSON.stringify(tc2?.replies.map((x) => x.body)));

      // 되돌리기 — 댓글 · 첨부를 지운다, 다음 동기화에 다시 들어오지 않는다
      // 패널의 Ctrl+Z 로
      await panel.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await panel.keyboard.press('Control+z');
      const back = await until(async () => {
        const c = await get(src.id);
        return c && !c.moved ? c : null;
      }, 5000);
      check('Ctrl+Z — 옮긴 Comment 가 돌아온다(이슈 키 그대로)', !!back && back.jira?.key === ss.key);
      const ti2 = await until(async () => {
        const i = await issue(st.key!);
        return i && !i.comments.some((c) => c.id === cm?.id) && i.attachments.length === 0 ? i : null;
      }, 6000);
      check(
        'Ctrl+Z — Jira 에 넣은 댓글 · 첨부를 지운다',
        !!ti2,
        JSON.stringify({
          c: (await issue(st.key!))?.comments.map((c) => c.id),
          a: (await issue(st.key!))?.attachments.map((a) => a.name),
        }),
      );
      await sw(e, 'jiraSync', origin);
      const tc3 = await get(tgt.id);
      check('Ctrl+Z 뒤 동기화 — 지운 댓글이 다시 답글로 들어오지 않는다', !!tc3 && !tc3.replies.some((x) => x.id === r.reply || x.jira === cm?.id) && !tc3.jira?.replyMedia?.[r.reply!], JSON.stringify(tc3?.replies.map((x) => x.body)));

      // 첨부가 저장소에 없으면 — 댓글에 "저장소에 없음", 로그
      const src2 = await save({
        title: '그림 없는 것',
        body: '',
        images: [{ sha: lost, type: 'image/png', w: 1, h: 1, name: '사라진.png' }],
      });
      const r2 = await sw<{ ok?: boolean; reply?: string }>(e, 'moveToReply', src2.id, tgt.id);
      const ti3 = await until(async () => {
        const i = await issue(st.key!);
        return i?.comments.find((c) => c.v === '2' && String(c.body).includes('저장소에 없음')) ? i : null;
      }, 6000);
      check('없는 그림 — 첨부 없이 댓글에 "사라진.png (저장소에 없음)"', !!r2.ok && !!ti3 && String(ti3.comments.find((c) => c.v === '2')!.body).includes('사라진.png (저장소에 없음)'), JSON.stringify(ti3?.comments.map((c) => c.body)));
      // 댓글이 거절되면(500) — 다음 동기화 때 다시, 첨부는 다시 올리지 않는다
      await setMock({ commentStatus: 500 });
      const src3 = await save({
        title: '댓글 막힘',
        body: '',
        images: [{ sha: img, type: 'image/png', w: 120, h: 80, name: '그림-1.png' }],
      });
      const r3 = await sw<{ ok?: boolean; reply?: string }>(e, 'moveToReply', src3.id, tgt.id);
      await wait(1500);
      const a3 = (await issue(st.key!))?.attachments.filter((a) => a.name.startsWith(`r${(r3.reply ?? '').replace(/-/g, '').slice(0, 8)}-`)).length;
      await setMock({ commentStatus: 0 });
      await sw(e, 'jiraSync', origin);
      const ti4 = await until(async () => {
        const i = await issue(st.key!);
        return i?.comments.some((c) => String(c.body).includes('댓글 막힘')) ? i : null;
      }, 6000);
      const a4 = ti4?.attachments.filter((a) => a.name.startsWith(`r${(r3.reply ?? '').replace(/-/g, '').slice(0, 8)}-`)).length;
      check('댓글 500 → 다음 동기화에 댓글만(첨부는 한 번)', a3 === 1 && a4 === 1 && !!ti4, JSON.stringify({ a3, a4 }));
      check('패널 오류 없음', errs.length === 0, errs.join(' | '));
    },
  },
];
