/* 크롬 확장 — 녹화 입력 표시 스모크 (디자인 "녹화 입력 표시 · C 가운데 알약", 반투명)
 * 실제로 녹화한 영상(탭 녹화 · 헤드리스)에서 단계마다 마지막 프레임을 꺼내 본다 — 페이지 왼쪽 위 8칸이 단계 번호.
 *   ext-recinput : 밝은 · 어두운 페이지 — 알약(반투명: 아래 줄무늬가 비친다) · 친 글자 키캡 · 한글 IME · Ctrl+Shift+S(누르는 동안 초록) ·
 *                  수정키만 · 왼쪽/오른쪽/가운데 클릭 · 휠 ↓/↑ · 끌기 · 누른 자리 고리 · 비밀번호 가림 · 처음부터 커서 ·
 *                  프레임(같은 출처 · 다른 출처 · 녹화 중 생긴 프레임) 좌표 · 사이트가 window 캡처에서 멈춤(stopImmediatePropagation) ·
 *                  켜지 않은 사이트 · 녹화 중 다른 페이지(같은 사이트 · 켜지 않은 사이트) · 사이트 이벤트는 막지 않는다 ·
 *                  넣을 수 없는 페이지 → 기록 · 화면 공유 녹화(바꾸기 뺌 · 녹화하는 탭에 표시)
 * 프레임 그림은 OUT_DIR(TERR_RECINPUT_OUT, 없으면 out/smoke/recinput) 에 남긴다 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Page, Worker } from 'playwright-core';
import { serve } from './ext.spec';
import { check, launchExt, onCleanup, OUT, until, wait, type Spec } from './lib';

const files = [/^apps\/extension\/src\/(trace|background|display|content|shared|log)\.(ts|css)$/, /^scripts\/build-extension\.ts$/, /^tests\/smoke\/ext-recinput\.spec\.ts$/, /^tests\/smoke\/fixtures\/recinput\//];
const FIX = 'tests/smoke/fixtures/recinput';
const OUT_DIR = resolve(process.env.TERR_RECINPUT_OUT || join(OUT, 'recinput'));

type Box = { x: number; y: number; w: number; h: number } | null;
type Key = { kind: string; text: string; mods: string[]; key: string; n: number; held: string[]; isNew: boolean; opacity: number; rect: Box; caps: Box[] };
type TS = {
  on: boolean; vw: number; vh: number; dpr: number; kids: number; pill: Box; pillBg: string; keys: Key[];
  mouse: { l: boolean; r: boolean; w: boolean; label: string; cue: string; rect: Box } | null;
  cursor: { x: number; y: number } | null; ring: { x: number; y: number } | null; dot: { x: number; y: number } | null; path: string | null;
  tag: { x: number; y: number; l: boolean; r: boolean; w: boolean } | null;
};
type Saved = { id: string; title?: string; url: string; clips?: { sha: string; ms: number; w: number; h: number }[] };

const T = <R>(w: Worker, fn: string, ...a: unknown[]) =>
  w.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<R>;
const tabOf = (w: Worker, url: string) => w.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id ?? -1, url);
const traceState = (w: Worker, id: number) => w.evaluate((t) => chrome.tabs.sendMessage(t, { t: 'traceState' }, { frameId: 0 }).catch(() => null), id) as Promise<TS | null>;
const contentState = (w: Worker, id: number) => w.evaluate((t) => chrome.tabs.sendMessage(t, { t: 'state' }, { frameId: 0 }).catch(() => null), id) as Promise<{ rec: boolean } | null>;
const clipsOf = async (w: Worker) => (await T<Saved[]>(w, 'all')).filter((c) => c.clips?.length);
const hookWarns = (w: Worker) =>
  w.evaluate(() => {
    const g = self as unknown as { __warns?: string[] };
    if (g.__warns) return;
    g.__warns = [];
    const orig = console.warn.bind(console);
    console.warn = (...a: unknown[]) => {
      g.__warns!.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
      orig(...a);
    };
  });
const takeWarns = (w: Worker) => w.evaluate(() => ((self as unknown as { __warns?: string[] }).__warns ?? []).splice(0));

/** 영상 → 단계마다 마지막 프레임(캔버스) — 확장 페이지에서 IndexedDB 의 영상을 재생하며 왼쪽 위 8칸을 읽는다 */
async function decode(dec: Page, sha: string, vw: number, back: Page): Promise<{ steps: number[]; w: number; h: number; frames: number }> {
  // 앞 탭이어야 프레임마다 그린다(뒤 탭은 requestVideoFrameCallback 이 거의 오지 않는다). 끝나면 녹화할 탭을 다시 앞으로
  await dec.bringToFront();
  try {
    return await decodeNow(dec, sha, vw);
  } finally {
    await back.bringToFront();
  }
}
function decodeNow(dec: Page, sha: string, vw: number): Promise<{ steps: number[]; w: number; h: number; frames: number }> {
  return dec.evaluate(
    async ([s, cssW]) => {
      const blob = await new Promise<Blob>((ok, no) => {
        const r = indexedDB.open('terrarium');
        r.onsuccess = () => {
          const q = r.result.transaction('blobs').objectStore('blobs').get(s);
          q.onsuccess = () => (q.result ? ok(q.result.data as Blob) : no(new Error('영상 없음')));
          q.onerror = () => no(q.error);
        };
        r.onerror = () => no(r.error);
      });
      const v = document.createElement('video');
      v.muted = true;
      v.src = URL.createObjectURL(blob);
      await new Promise((ok) => (v.onloadedmetadata = ok));
      const W = v.videoWidth;
      const H = v.videoHeight;
      const sx = W / cssW;
      const scratch = document.createElement('canvas');
      scratch.width = W;
      scratch.height = H;
      const sg = scratch.getContext('2d', { willReadFrequently: true })!;
      const frames: Record<number, HTMLCanvasElement> = {};
      (window as unknown as { __frames: typeof frames; __sx: number }).__frames = frames;
      (window as unknown as { __sx: number }).__sx = sx;
      let n = 0;
      await new Promise<void>((done) => {
        const onFrame = () => {
          n++;
          sg.drawImage(v, 0, 0);
          const d = sg.getImageData(0, 0, Math.ceil(260 * sx), Math.ceil(40 * sx)).data;
          let code = 0;
          for (let i = 0; i < 8; i++) {
            const x = Math.round((24 + i * 28) * sx);
            const y = Math.round(24 * sx);
            const k = (y * Math.ceil(260 * sx) + x) * 4;
            if (d[k] + d[k + 1] + d[k + 2] > 384) code |= 1 << i;
          }
          if (code) {
            const c = (frames[code] ??= Object.assign(document.createElement('canvas'), { width: W, height: H }));
            c.getContext('2d')!.drawImage(scratch, 0, 0);
          }
          if (!v.ended) v.requestVideoFrameCallback(onFrame);
        };
        v.requestVideoFrameCallback(onFrame);
        v.onended = () => setTimeout(done, 100);
        v.playbackRate = 1;
        void v.play();
        setTimeout(done, 180_000);
      });
      return { steps: Object.keys(frames).map(Number).sort((a, b) => a - b), w: W, h: H, frames: n };
    },
    [sha, vw] as const,
  );
}
/** 그 단계 프레임의 한 점(CSS 좌표) — 3×3 평균 rgb */
const px = (dec: Page, step: number, x: number, y: number) =>
  dec.evaluate(
    ([s, cx, cy]) => {
      const g = window as unknown as { __frames: Record<number, HTMLCanvasElement>; __sx: number };
      const c = g.__frames[s];
      if (!c) return null;
      const d = c.getContext('2d')!.getImageData(Math.round(cx * g.__sx) - 1, Math.round(cy * g.__sx) - 1, 3, 3).data;
      const m = [0, 0, 0];
      for (let i = 0; i < 9; i++) for (let j = 0; j < 3; j++) m[j] += d[i * 4 + j] / 9;
      return m.map(Math.round);
    },
    [step, x, y] as const,
  );
/** 세로 한 줄의 밝기(CSS 좌표) */
const col = (dec: Page, step: number, x: number, y0: number, y1: number) =>
  dec.evaluate(
    ([s, cx, a, b]) => {
      const g = window as unknown as { __frames: Record<number, HTMLCanvasElement>; __sx: number };
      const c = g.__frames[s];
      if (!c) return [];
      const X = Math.round(cx * g.__sx);
      const Y0 = Math.round(a * g.__sx);
      const Y1 = Math.round(b * g.__sx);
      const d = c.getContext('2d')!.getImageData(X, Y0, 1, Y1 - Y0).data;
      const out: number[] = [];
      for (let i = 0; i < Y1 - Y0; i++) out.push(Math.round(0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]));
      return out;
    },
    [step, x, y0, y1] as const,
  );
const png = (dec: Page, step: number) => dec.evaluate((s) => (window as unknown as { __frames: Record<number, HTMLCanvasElement> }).__frames[s]?.toDataURL('image/png') ?? null, step);
const green = (c: number[] | null) => !!c && c[1] > 130 && c[1] - c[2] > 45 && c[1] - c[0] > 12;
const lum = (c: number[] | null) => (c ? 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] : 0);
const amp = (a: number[]) => (a.length ? Math.max(...a) - Math.min(...a) : 0);
const near = (p: { x: number; y: number } | null | undefined, x: number, y: number, d = 3) => !!p && Math.abs(p.x - x) <= d && Math.abs(p.y - y) <= d;
const newest = (s: TS | null) => s?.keys[s.keys.length - 1] ?? null;
const allText = (s: TS | null) => (s?.keys ?? []).map((k) => k.text).join(' | ');

/** 알약이 반투명인가 — 알약 왼쪽 여백 세로 줄의 줄무늬 진폭 ÷ 알약 바로 위(같은 줄무늬) 진폭. 불투명이면 0, 투명하면 1 */
async function translucency(dec: Page, step: number, pill: Box): Promise<{ inside: number; outside: number; ratio: number }> {
  if (!pill) return { inside: 0, outside: 0, ratio: 0 };
  const x = pill.x + 10;
  const inside = amp(await col(dec, step, x, pill.y + 22, pill.y + 54));
  const outside = amp(await col(dec, step, x, pill.y - 36, pill.y - 4));
  return { inside, outside, ratio: outside ? inside / outside : 0, x, pill } as { inside: number; outside: number; ratio: number };
}
/** 마우스 그림(viewBox 40×60)의 부분 — 왼쪽 단추(11,16) · 오른쪽 단추(29,16) · 휠(20,14) */
const part = (r: Box, fx: number, fy: number) => ({ x: r!.x + (r!.w * fx) / 40, y: r!.y + (r!.h * fy) / 60 });
async function mouseLit(dec: Page, step: number, s: TS | null): Promise<{ l: boolean; r: boolean; w: boolean } | null> {
  const r = s?.mouse?.rect;
  if (!r) return null;
  const at = async (fx: number, fy: number) => {
    const p = part(r, fx, fy);
    return green(await px(dec, step, p.x, p.y));
  };
  return { l: await at(9, 18), r: await at(31, 18), w: await at(20, 14) };
}
/** 고리 — 중심에서 20px(테두리) 네 곳 중 셋 이상이 초록 */
async function ringSeen(dec: Page, step: number, x: number, y: number): Promise<boolean> {
  let n = 0;
  for (const [dx, dy] of [[20, 0], [-20, 0], [0, 20], [0, -20]]) if (green(await px(dec, step, x + dx, y + dy))) n++;
  return n >= 3;
}

export const extRecInputSpecs: Spec[] = [
  {
    name: 'ext-recinput',
    kind: 'ext',
    files,
    async run() {
      mkdirSync(OUT_DIR, { recursive: true });
      const A = await serve(FIX);
      const B = await serve(FIX); // 다른 출처 — 켜지 않은 사이트
      onCleanup(() => (A.server.close(), B.server.close()));
      const e = await launchExt();
      const sw = e.sw;
      await hookWarns(sw);
      const originA = new URL(A.url).origin;
      const dec = await e.ctx.newPage();
      await dec.goto(`chrome-extension://${e.id}/panel.html`);
      await dec.evaluate('window.__name = (f) => f'); // tsx 가 이름 붙인 함수에 붙이는 __name — 페이지에는 없다
      let clipN = 0;

      /** 사이트를 켠 뒤 연 페이지 — trace.js 가 document_start 로 먼저 들어와 있다 */
      const page = await e.ctx.newPage();
      await page.goto(A.url + 'index.html', { waitUntil: 'load' });
      const idA = await tabOf(sw, A.url + 'index.html');
      await T(sw, 'enableSite', originA, idA);
      await until(() => contentState(sw, idA), 5000);

      type Snap = { step: number; name: string; s: TS | null };
      const setStep = async (p: Page, n: number) => {
        await p.evaluate((x) => (window as unknown as { setStep: (n: number) => void }).setStep(x), n);
        await wait(120);
      };
      const record = async (p: Page, id: number, body: (snap: (name: string) => Promise<TS | null>, step: (n: number) => Promise<void>) => Promise<void>) => {
        const snaps: Snap[] = [];
        let cur = 0;
        const r = await T<{ on?: boolean; error?: string; w?: number; h?: number }>(sw, 'toggleRec', id);
        check(`녹화 시작 (${p.url().slice(0, 60)})`, !!r.on, JSON.stringify(r));
        await wait(500);
        await body(
          async (name) => {
            const s = await traceState(sw, id);
            snaps.push({ step: cur, name, s });
            return s;
          },
          async (n) => {
            cur = n;
            await setStep(p, n);
          },
        );
        await wait(400);
        const stop = await T<{ on?: boolean; error?: string }>(sw, 'toggleRec', id);
        const clip = await until(async () => {
          const l = await clipsOf(sw);
          return l.length > clipN ? l[l.length - 1] : null;
        }, 10000);
        clipN = (await clipsOf(sw)).length;
        check('녹화 멈춤 — 클립 저장', stop.on === false && !!clip?.clips?.[0], JSON.stringify({ stop, clip: clip?.clips?.[0] }));
        return { snaps, clip: clip?.clips?.[0] ?? null, start: r };
      };
      const save = async (prefix: string, snaps: Snap[]) => {
        for (const sn of snaps) {
          const d = await png(dec, sn.step);
          if (d) writeFileSync(join(OUT_DIR, `${prefix}-${String(sn.step).padStart(2, '0')}-${sn.name}.png`), Buffer.from(d.split(',')[1], 'base64'));
        }
      };

      /* ── 1 · 2 밝은 · 어두운 페이지 — 모든 상태 ─────────────────────── */
      const cdp = await e.ctx.newCDPSession(page);
      for (const theme of ['light', 'dark'] as const) {
        const url = theme === 'light' ? `${A.url}index.html?frames&xo=${encodeURIComponent(B.url)}` : `${A.url}index.html?dark`;
        await page.goto(url, { waitUntil: 'load' });
        await wait(theme === 'light' ? 900 : 300);
        await page.mouse.move(700, 250); // 녹화 전 마지막 자리 — 켜자마자 커서가 여기에
        const { snaps, clip } = await record(page, idA, async (snap, step) => {
          await step(1);
          await wait(800);
          await snap('idle');
          await step(2);
          await page.click('#t');
          await wait(900);
          await page.keyboard.type('hello', { delay: 50 });
          await wait(300);
          await snap('type');
          await step(3);
          await page.click('#k');
          await wait(2100);
          await cdp.send('Input.imeSetComposition', { text: '안녕', selectionStart: 2, selectionEnd: 2 });
          await wait(400);
          await snap('ime-compose');
          await step(4);
          await cdp.send('Input.insertText', { text: '안녕하세요' });
          await wait(400);
          await snap('ime-commit');
          await step(5);
          await page.keyboard.down('Control');
          await page.keyboard.down('Shift');
          await page.keyboard.press('KeyS');
          await wait(500);
          await snap('ctrl-shift-s-held');
          await step(6);
          await page.keyboard.up('Shift');
          await page.keyboard.up('Control');
          await wait(500);
          await snap('ctrl-shift-s');
          await step(7);
          await page.keyboard.down('Control');
          await wait(500);
          await snap('ctrl-held');
          await step(8);
          await page.keyboard.up('Control');
          await wait(500);
          await snap('ctrl-only');
          await step(9);
          await page.mouse.move(400, 400);
          await page.mouse.down();
          await wait(600);
          await snap('left');
          await step(10);
          await page.mouse.up();
          await page.mouse.move(500, 420);
          await wait(1000);
          await page.mouse.down({ button: 'right' });
          await wait(600);
          await snap('right');
          await step(11);
          await page.mouse.up({ button: 'right' });
          await page.mouse.move(600, 440);
          await wait(1000);
          await page.mouse.down({ button: 'middle' });
          await wait(600);
          await snap('middle');
          await step(12);
          await page.mouse.up({ button: 'middle' });
          // 윈도의 가운데 클릭 = 자동 스크롤 — 다음 클릭을 크롬이 먹는다(실제와 같다). Esc 로 끝낸다
          await page.keyboard.press('Escape');
          await page.mouse.move(450, 450);
          await wait(1000);
          for (let i = 0; i < 3; i++) {
            await page.mouse.wheel(0, 100);
            await wait(80);
          }
          await wait(150);
          await snap('wheel-down');
          await step(13);
          await wait(1000);
          for (let i = 0; i < 2; i++) {
            await page.mouse.wheel(0, -100);
            await wait(80);
          }
          await wait(150);
          await snap('wheel-up');
          await step(14);
          await wait(1000);
          await page.mouse.move(300, 450);
          await page.mouse.down();
          await page.mouse.move(700, 520, { steps: 12 });
          await wait(400);
          await snap('drag');
          await step(15);
          await page.mouse.up();
          await wait(1000);
          await page.click('#pw');
          await wait(2100);
          await page.keyboard.type('secret', { delay: 50 });
          await wait(300);
          await snap('password');
          if (theme === 'light') {
            // 같은 출처 프레임(f1) · 다른 출처 프레임(f2) · 녹화 중 생긴 다른 출처 프레임(f3) — 프레임 안 입력 칸 가운데를 누른다
            for (const [i, f, top, word] of [[16, 'f1', 120, 'inframe'], [18, 'f2', 330, 'cross'], [20, 'f3', 540, 'dyn']] as const) {
              await step(i);
              await wait(1000);
              if (f === 'f3') {
                await page.evaluate((src) => (window as unknown as { addFrame: (i: string, s: string) => Promise<unknown> }).addFrame('f3', src + 'frame.html?dyn'), B.url);
                await wait(1500);
              }
              const x = 1154;
              const y = top + 8 + 65;
              await page.mouse.move(x, y, { steps: 3 });
              await page.mouse.down();
              await wait(600);
              await snap(`${f}-click`);
              await step(i + 1);
              await page.mouse.up();
              await wait(900);
              await page.keyboard.type(word, { delay: 50 });
              await wait(300);
              await snap(`${f}-type`);
            }
          }
        });
        if (!clip) continue;
        const d = await decode(dec, clip.sha, 1600, page);
        check(`${theme} — 영상에서 단계 프레임을 꺼냈다`, snaps.every((s) => d.steps.includes(s.step)), JSON.stringify({ steps: d.steps, want: snaps.map((s) => s.step), frames: d.frames, size: [d.w, d.h] }));
        check(`${theme} — 영상 크기 = 페이지 화면(기기 픽셀, 검은 띠 없음)`, clip.w === 1600 && clip.h === 960 && d.w === 1600 && d.h === 960, JSON.stringify({ clip: [clip.w, clip.h], video: [d.w, d.h] }));
        await save(theme, snaps);
        const S = (name: string) => snaps.find((x) => x.name === name)!;

        // 대기 — 알약이 처음부터, 반투명, 커서는 녹화 전 자리에
        const idle = S('idle');
        const tr = await translucency(dec, idle.step, idle.s?.pill ?? null);
        check(`${theme} 대기 — 알약이 처음부터 보이고 키 없음 · 마우스 불 꺼짐`, !!idle.s?.on && !!idle.s.pill && idle.s.keys.length === 0 && !idle.s.mouse?.label && !idle.s.mouse?.l, JSON.stringify(idle.s));
        check(`${theme} 대기 — 커서가 녹화 시작부터(움직이기 전) 마지막 자리에`, near(idle.s?.cursor, 700, 250), JSON.stringify(idle.s?.cursor));
        check(`${theme} 대기 — 알약이 반투명(아래 줄무늬가 비친다, 불투명 칠과 다르다)`, tr.inside >= 6 && tr.ratio > 0.2 && tr.ratio < 0.85, JSON.stringify({ ...tr, bg: idle.s?.pillBg }));
        const lit0 = await mouseLit(dec, idle.step, idle.s);
        check(`${theme} 대기 — 영상: 마우스 불 꺼짐`, !!lit0 && !lit0.l && !lit0.r && !lit0.w, JSON.stringify(lit0));

        // 글자 — 키캡 묶음
        const ty = S('type');
        const k1 = newest(ty.s);
        check(`${theme} 타이핑 — 친 글자가 한 키캡 묶음(방금 것 강조)`, k1?.kind === 'txt' && k1.text === 'hello' && k1.isNew, allText(ty.s));
        const cap1 = k1?.caps[0];
        const capPx = cap1 ? await px(dec, ty.step, cap1.x + cap1.w / 2, cap1.y + 5) : null;
        const pillPx = ty.s?.pill ? await px(dec, ty.step, ty.s.pill.x + 10, ty.s.pill.y + 38) : null;
        check(`${theme} 타이핑 — 영상: 키캡이 밝게(알약보다) 보인다`, lum(capPx) > 150 && lum(capPx) - lum(pillPx) > 40, JSON.stringify({ capPx, pillPx }));

        const ime1 = S('ime-compose');
        check(`${theme} 한글 IME — 조합 중인 글자가 보인다`, allText(ime1.s).includes('안녕'), allText(ime1.s));
        const ime2 = S('ime-commit');
        check(`${theme} 한글 IME — 끝낸 글자(안녕하세요)가 키캡에, 두 번 세지 않음`, allText(ime2.s).includes('안녕하세요') && !allText(ime2.s).includes('안녕안녕'), allText(ime2.s));

        const c1 = S('ctrl-shift-s-held');
        const kc = newest(c1.s);
        check(`${theme} Ctrl+Shift+S — 누르는 동안 [Ctrl]+[Shift]+[S], 수정키는 초록`, kc?.text === 'Ctrl+Shift+S' && kc.held.join() === 'Ctrl,Shift', JSON.stringify(kc));
        const held0 = kc?.caps[0];
        check(`${theme} Ctrl+Shift+S — 영상: 누르고 있는 Ctrl 키캡이 초록`, !!held0 && green(await px(dec, c1.step, held0.x + 6, held0.y + held0.h / 2)), JSON.stringify(held0 ? await px(dec, c1.step, held0.x + 6, held0.y + held0.h / 2) : null));
        const c2 = S('ctrl-shift-s');
        check(`${theme} Ctrl+Shift+S — 뗀 뒤 그대로 남고 초록이 꺼진다`, newest(c2.s)?.text === 'Ctrl+Shift+S' && newest(c2.s)?.held.length === 0, JSON.stringify(newest(c2.s)));
        const m1 = S('ctrl-held');
        check(`${theme} 수정키만 — Ctrl 을 누르고 있으면 초록 [Ctrl]`, newest(m1.s)?.text === 'Ctrl' && newest(m1.s)?.held.join() === 'Ctrl', JSON.stringify(newest(m1.s)));
        const m2 = S('ctrl-only');
        const ks = m2.s?.keys ?? [];
        check(`${theme} 수정키만 — 뗀 뒤 [Ctrl] 이 기록에 남는다`, newest(m2.s)?.text === 'Ctrl' && newest(m2.s)?.held.length === 0, allText(m2.s));
        check(`${theme} 기록 — 최근 5개까지, 지난 것일수록 흐리게`, ks.length >= 3 && ks.length <= 5 && ks.every((k, i) => i === 0 || k.opacity >= ks[i - 1].opacity) && ks[ks.length - 1].opacity === 1, JSON.stringify(ks.map((k) => [k.text, k.opacity])));

        for (const [name, want, x, y, label] of [['left', 'l', 400, 400, '왼쪽 클릭'], ['right', 'r', 500, 420, '오른쪽 클릭'], ['middle', 'w', 600, 440, '가운데 클릭']] as const) {
          const sn = S(name);
          const m = sn.s?.mouse;
          check(`${theme} ${label} — 그 부분만 불 · 이름`, !!m && m.label === label && m.l === (want === 'l') && m.r === (want === 'r') && m.w === (want === 'w'), JSON.stringify(m));
          check(`${theme} ${label} — 누른 자리에 고리 · 작은 마우스`, near(sn.s?.ring, x, y) && !!sn.s?.tag && sn.s.tag[want], JSON.stringify({ ring: sn.s?.ring, tag: sn.s?.tag }));
          const lit = await mouseLit(dec, sn.step, sn.s);
          check(`${theme} ${label} — 영상: 알약 마우스의 그 부분만 초록`, !!lit && lit.l === (want === 'l') && lit.r === (want === 'r') && lit.w === (want === 'w'), JSON.stringify(lit));
          check(`${theme} ${label} — 영상: 누른 자리 고리`, await ringSeen(dec, sn.step, x, y));
        }
        for (const [name, cue, label] of [['wheel-down', 'wd', '휠 ↓ 3'], ['wheel-up', 'wu', '휠 ↑ 2']] as const) {
          const sn = S(name);
          const m = sn.s?.mouse;
          check(`${theme} ${label} — 휠에 불 · 방향 · 칸 수`, !!m && m.label === label && m.cue === cue && m.w && !m.l && !m.r, JSON.stringify(m));
          const lit = await mouseLit(dec, sn.step, sn.s);
          check(`${theme} ${label} — 영상: 휠만 초록`, !!lit && lit.w && !lit.l && !lit.r, JSON.stringify(lit));
        }
        const dr = S('drag');
        const downs = await page.evaluate(() => (window as unknown as { __log: { t: string; x: number; y: number; b: number }[] }).__log.filter((x) => /down|up/.test(x.t)).slice(-8));
        check(`${theme} 끌기 — 왼쪽 단추 + 끌기 · 시작점 · 고리 · 길`, dr.s?.mouse?.label === '끌기' && dr.s.mouse.cue === 'drag' && dr.s.mouse.l && near(dr.s.dot, 300, 450) && near(dr.s.ring, 700, 520) && !!dr.s.path, JSON.stringify({ m: dr.s?.mouse, dot: dr.s?.dot, ring: dr.s?.ring, path: dr.s?.path, downs }));
        let onPath = 0;
        for (let t = 0.15; t < 0.9; t += 0.05) if (green(await px(dec, dr.step, 300 + 400 * t, 450 + 70 * t))) onPath++;
        check(`${theme} 끌기 — 영상: 시작점 · 끝 고리 · 길이 보인다`, green(await px(dec, dr.step, 300, 450)) && (await ringSeen(dec, dr.step, 700, 520)) && onPath >= 4, JSON.stringify({ onPath }));
        const pw = S('password');
        check(`${theme} 비밀번호 칸 — 글자는 • 로`, newest(pw.s)?.text === '••••••' && !allText(pw.s).includes('secret'), allText(pw.s));
        // 어두운 · 밝은 페이지 모두 반투명
        const trd = await translucency(dec, pw.step, pw.s?.pill ?? null);
        check(`${theme} 키가 있는 알약 — 반투명`, trd.inside >= 6 && trd.ratio > 0.2 && trd.ratio < 0.85, JSON.stringify(trd));

        if (theme === 'light') {
          for (const [f, top, word] of [['f1', 120, 'inframe'], ['f2', 330, 'cross'], ['f3', 540, 'dyn']] as const) {
            const what = f === 'f1' ? '같은 출처 프레임' : f === 'f2' ? '다른 출처 프레임' : '녹화 중 생긴 다른 출처 프레임';
            const cl = S(`${f}-click`);
            const y = top + 8 + 65;
            check(`${what} — 누른 자리 고리가 맨 위 좌표(프레임 테두리 · 여백 포함)에`, near(cl.s?.ring, 1154, y, 2) && !!cl.s?.mouse?.l, JSON.stringify({ ring: cl.s?.ring, want: [1154, y], m: cl.s?.mouse }));
            check(`${what} — 영상: 고리`, await ringSeen(dec, cl.step, 1154, y));
            const tp = S(`${f}-type`);
            check(`${what} — 친 글자`, newest(tp.s)?.text === word, allText(tp.s));
          }
          // 사이트는 모든 이벤트를 받았고, 아무것도 막히지 않았다
          const log = await page.evaluate(() => (window as unknown as { __log: { t: string; prevented: boolean }[] }).__log);
          const types = new Set(log.map((x) => x.t));
          check('사이트 — 키 · 클릭 · 오른쪽 · 휠 · 입력을 받고 아무것도 막히지 않았다', ['keydown', 'keyup', 'pointerdown', 'mousedown', 'click', 'contextmenu', 'auxclick', 'wheel', 'input', 'compositionend'].every((t) => types.has(t)) && log.every((x) => !x.prevented), JSON.stringify({ types: [...types], prevented: log.filter((x) => x.prevented) }));
          const flog = await page.frames().find((f) => f.url().startsWith(A.url + 'frame.html'))?.evaluate(() => (window as unknown as { __log: { t: string; prevented: boolean }[] }).__log);
          check('프레임 안 사이트 — 이벤트를 받고 막히지 않았다', !!flog && flog.some((x) => x.t === 'keydown') && flog.every((x) => !x.prevented), JSON.stringify(flog));
        }
      }
      const w12 = await takeWarns(sw);
      check('밝은 · 어두운 — 경고 없음', !w12.some((x) => /테라리움:/.test(x)), w12.join(' | '));

      /* ── 3 사이트가 window 캡처에서 멈춘다(stopImmediatePropagation, 문서를 읽는 동안 단 것) ── */
      {
        await page.bringToFront();
        await page.goto(A.url + 'index.html?block', { waitUntil: 'load' });
        await page.mouse.move(640, 260);
        const { snaps, clip } = await record(page, idA, async (snap, step) => {
          await step(1);
          await page.click('#t');
          await wait(900);
          await page.keyboard.type('abc', { delay: 50 });
          await page.mouse.move(420, 420);
          await page.mouse.down();
          await wait(500);
          await snap('block-click');
          await step(2);
          await page.mouse.up();
          await wait(900);
          await page.mouse.wheel(0, 100);
          await wait(200);
          await snap('block-wheel');
        });
        const blocked = await page.evaluate(() => (window as unknown as { __blocked: Record<string, number> }).__blocked);
        const b1 = snaps[0].s;
        check('멈추는 사이트 — 그래도 친 글자 · 클릭이 보인다', allText(b1).includes('abc') && !!b1?.mouse?.l && near(b1.ring, 420, 420), JSON.stringify({ keys: allText(b1), m: b1?.mouse, ring: b1?.ring }));
        check('멈추는 사이트 — 휠도 보인다', snaps[1].s?.mouse?.label === '휠 ↓ 1', JSON.stringify(snaps[1].s?.mouse));
        check('멈추는 사이트 — 사이트는 제 듣기로 모두 받았다(막지 않음)', ['keydown', 'pointerdown', 'mousedown', 'wheel', 'input'].every((t) => (blocked[t] ?? 0) > 0), JSON.stringify(blocked));
        if (clip) {
          const d = await decode(dec, clip.sha, 1600, page);
          await save('block', snaps);
          check('멈추는 사이트 — 영상: 고리 · 왼쪽 단추', d.steps.includes(1) && (await ringSeen(dec, 1, 420, 420)) && !!(await mouseLit(dec, 1, b1))?.l);
        }
      }

      /* ── 4 켜지 않은 사이트 — 녹화를 시작할 때 넣는다 ─────────────── */
      const pb = await e.ctx.newPage();
      await pb.goto(B.url + 'index.html', { waitUntil: 'load' });
      const idB = await tabOf(sw, B.url + 'index.html');
      check('켜지 않은 사이트 — content script 없음(테스트 조건)', !(await contentState(sw, idB)), JSON.stringify(await contentState(sw, idB)));
      {
        await takeWarns(sw);
        const { snaps, clip } = await record(pb, idB, async (snap, step) => {
          await step(1);
          await wait(700);
          await snap('plain-idle');
          await step(2);
          await pb.click('#t');
          await wait(900);
          await pb.keyboard.type('plain', { delay: 50 });
          await wait(300);
          await snap('plain-type');
        });
        check('켜지 않은 사이트 — 알약이 처음부터', !!snaps[0].s?.on && !!snaps[0].s.pill, JSON.stringify(snaps[0].s));
        check('켜지 않은 사이트 — 친 글자', newest(snaps[1].s)?.text === 'plain', allText(snaps[1].s));
        check('켜지 않은 사이트 — 영상 크기 = 페이지 화면(1600×960, 검은 띠 없음)', clip?.w === 1600 && clip.h === 960, JSON.stringify(clip));
        if (clip) {
          await decode(dec, clip.sha, 1600, pb);
          await save('plain', snaps);
          const tr = await translucency(dec, 1, snaps[0].s?.pill ?? null);
          check('켜지 않은 사이트 — 영상: 반투명 알약', tr.inside >= 6 && tr.ratio > 0.2 && tr.ratio < 0.85, JSON.stringify(tr));
        }
        const w4 = await takeWarns(sw);
        check('켜지 않은 사이트 — 경고 없음', !w4.some((x) => /테라리움:/.test(x)), w4.join(' | '));
      }

      /* ── 5 녹화 중 다른 페이지 — 같은 사이트 · 켜지 않은 사이트 ─────── */
      {
        await page.bringToFront();
        await page.goto(A.url + 'index.html', { waitUntil: 'load' });
        const { snaps, clip } = await record(page, idA, async (snap, step) => {
          await step(1);
          await page.click('#t');
          await page.keyboard.type('one', { delay: 40 });
          await wait(1000); // 누른 동작 표시가 사라진 뒤 — 알약 폭이 그대로인 때
          await snap('nav-one');
          await page.goto(A.url + 'index.html?p2', { waitUntil: 'load' });
          await step(2);
          check('녹화 중 같은 사이트 다른 페이지 — 입력 표시 · 마커 숨김', !!(await until(async () => (await traceState(sw, idA))?.on, 5000)) && !!(await until(async () => (await contentState(sw, idA))?.rec, 5000)));
          await page.click('#t');
          await page.keyboard.type('two', { delay: 40 });
          await wait(1000); // 누른 동작 표시가 사라진 뒤 — 알약 폭이 그대로인 때
          await snap('nav-two');
          await page.goto(B.url + 'index.html?p3', { waitUntil: 'load' });
          await step(3);
          check('녹화 중 켜지 않은 사이트로 — 입력 표시', !!(await until(async () => (await traceState(sw, idA))?.on, 5000)), JSON.stringify(await traceState(sw, idA)));
          await page.click('#t');
          await page.keyboard.type('three', { delay: 40 });
          await wait(1000); // 누른 동작 표시가 사라진 뒤 — 알약 폭이 그대로인 때
          await snap('nav-three');
        });
        check('녹화 중 다른 페이지 — 새 페이지의 친 글자', newest(snaps[1].s)?.text === 'two' && newest(snaps[2].s)?.text === 'three', `${allText(snaps[1].s)} / ${allText(snaps[2].s)}`);
        if (clip) {
          const d = await decode(dec, clip.sha, 1600, page);
          await save('nav', snaps);
          for (const sn of snaps.slice(1)) {
            const tr = await translucency(dec, sn.step, sn.s?.pill ?? null);
            check(`녹화 중 다른 페이지(${sn.name}) — 영상: 알약`, d.steps.includes(sn.step) && tr.inside >= 6 && tr.ratio > 0.2 && tr.ratio < 0.85, JSON.stringify(tr));
          }
        }
      }

      /* ── 6 넣을 수 없는 페이지 — 원인을 남긴다(조용히 넘어가지 않는다) ── */
      {
        const cp = await e.ctx.newPage();
        await cp.goto('chrome://version').catch(() => null);
        const cid = await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.startsWith('chrome://version'))?.id ?? -1);
        await takeWarns(sw);
        const r = await T<{ on?: boolean; error?: string }>(sw, 'toggleRec', cid);
        const w6 = await takeWarns(sw);
        if (r.on) {
          check('chrome:// 녹화 — 입력 표시를 넣지 못한 원인을 남긴다', w6.some((x) => /녹화 입력 표시 — 페이지에 넣지 못했다/.test(x) && /chrome:\/\/version/.test(x)), w6.join(' | '));
          check('chrome:// 녹화 — 녹화 크기를 읽지 못한 것도 남긴다', w6.some((x) => /녹화 크기 — 페이지 화면 크기를 읽지 못해/.test(x)), w6.join(' | '));
          await T(sw, 'toggleRec', cid);
          clipN = (await clipsOf(sw)).length;
        } else check('chrome:// 녹화 — 크롬이 담기를 거절하면 원인을 남긴다', !!r.error && w6.some((x) => /녹화/.test(x)), JSON.stringify({ r, w6 }));
        await cp.close();
      }
      console.log(`    프레임 그림: ${OUT_DIR}`);
    },
  },
  {
    // 패널의 화면 공유 녹화 — 크롬이 담는 탭의 id 를 알려 주지 않으므로 담는 탭 바꾸기를 뺀다(surfaceSwitching: exclude), 녹화하는 탭에 입력 표시
    name: 'ext-recinput-display',
    kind: 'ext',
    files,
    async run() {
      const A = await serve(FIX);
      onCleanup(() => A.server.close());
      const TITLE = 'TerrRecInputTarget';
      const e = await launchExt(undefined, { allowlist: false, args: [`--auto-select-tab-capture-source-by-title=${TITLE}`] });
      const sw = e.sw;
      await hookWarns(sw);
      const page = await e.ctx.newPage();
      await page.goto(A.url + 'index.html', { waitUntil: 'load' });
      const id = await tabOf(sw, A.url + 'index.html');
      await T(sw, 'enableSite', new URL(A.url).origin, id);
      await page.reload({ waitUntil: 'load' });
      await page.evaluate((t) => (document.title = t), TITLE);
      const panel = await e.ctx.newPage();
      const logs: string[] = [];
      panel.on('console', (m) => logs.push(`${m.type()} ${m.text()}`));
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await until(() => panel.evaluate(() => !document.getElementById('link')!.hidden), 5000);
      await panel.evaluate(() => {
        const md = navigator.mediaDevices;
        const orig = md.getDisplayMedia.bind(md);
        md.getDisplayMedia = (o?: DisplayMediaStreamOptions) => {
          (window as unknown as { __gdm: unknown }).__gdm = { surfaceSwitching: (o as { surfaceSwitching?: string })?.surfaceSwitching, controller: !!(o as { controller?: unknown })?.controller };
          return orig(o);
        };
      });
      await panel.click('#rec');
      const on = await until(async () => {
        const r = (await sw.evaluate(async () => (await chrome.storage.session.get('rec')).rec ?? null)) as { on?: boolean; mode?: string; tabId?: number } | null;
        return r?.on ? r : null;
      }, 8000);
      check('화면 공유 녹화 — 녹화하는 탭 = 고른 탭', on?.mode === 'display' && on.tabId === id, JSON.stringify(on));
      const gdm = await panel.evaluate(() => (window as unknown as { __gdm: unknown }).__gdm);
      check('화면 공유 — 담는 탭 바꾸기를 뺀다 · 고른 탭을 앞으로(CaptureController)', JSON.stringify(gdm) === '{"surfaceSwitching":"exclude","controller":true}', JSON.stringify(gdm));
      check('화면 공유 — 녹화하는 탭을 어떻게 정했는지 남긴다', !!(await until(() => logs.find((x) => /화면 공유 — 녹화하는 탭/.test(x)), 3000)), logs.join(' | '));
      check('화면 공유 — 그 탭에 입력 표시', !!(await until(async () => (await traceState(sw, id))?.on, 4000)));
      await page.click('#t');
      await page.keyboard.type('disp', { delay: 40 });
      await wait(300);
      const s = await traceState(sw, id);
      check('화면 공유 — 친 글자가 보인다', newest(s)?.text === 'disp', allText(s));
      await panel.click('#rec');
      check('화면 공유 멈춤 — 입력 표시 꺼짐', !!(await until(async () => (await traceState(sw, id))?.on === false, 5000)));
      const w = await takeWarns(sw);
      check('화면 공유 — 경고 없음', !w.some((x) => /테라리움:/.test(x)) && !logs.some((x) => /^warning .*테라리움:/.test(x)), [...w, ...logs.filter((x) => x.startsWith('warning'))].join(' | '));
    },
  },
];
