/* 크롬 확장 실패 경로 스모크 — 페이지 위 작성 · 보기 창(content.ts) · 그림 붙이기(attach.ts) · 되돌리기(undo.ts · undo-key.ts)
 *   service worker 는 처리 중 예외를 { error } 로 답한다(거절이 아니다). 그 응답을 성공으로 알지 않는지, 쓴 글이 남는지,
 *   까닭이 '테라리움: …' 경고로 남는지(페이지 · 패널 콘솔), 나쁜 것 하나만 건너뛰고 기능은 계속 되는지 본다.
 *   고장은 service worker 의 IndexedDB 에 심는다(__faults) — 실제 저장소 실패와 같은 길로 { error } 가 온다.
 *   케이스: 찍기 거절 문구 · 저장 실패(글 그대로 → 다시 저장) · 두 번 저장(더블클릭 · Ctrl+Enter 반복) · 고치기 실패 ·
 *   목록 실패(마커 그대로, 경고 한 번) · 늦게 온 목록 · Alt+더블클릭 · 보던 것이 바뀜 · 완료 · 지워짐 · 편집 중 지워짐 ·
 *   SPA 주소 바뀜 · 20MB 넘는 그림 · 그림 아닌 파일 · 그림 저장 실패 · 그림 불러오기 실패(담아 두지 않음) · 되돌리기 실패 · 녹화 중 새로고침 */
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { serve } from './ext.spec';
import { check, launchExt, tempDir, until, wait, type ExtCtx, type Spec } from './lib';

type State = {
  page: string;
  comments: number;
  markers: number;
  rec: boolean;
  pop: boolean;
  pops: number;
  fields: string[];
  values?: string[];
  buttons: { text: string; x: number; y: number }[];
  imgs: number;
  srcs?: string[];
  viewTitle?: string | null;
  selected?: string | null;
};
type Saved = { id: string; title?: string; body: string; page: string; images?: { sha: string }[]; done?: unknown };

const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<T>;
const tabId = (e: ExtCtx, url: string) => e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, url);
const state = (e: ExtCtx, id: number) => e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [id] as const) as Promise<State | null>;
const toTab = (e: ExtCtx, id: number, m: object) => e.sw.evaluate(([t, msg]) => chrome.tabs.sendMessage(t, msg).catch(() => null), [id, m] as const);

/** service worker 의 IndexedDB 에 고장을 심는다 — '함수:저장소' 마다 { fail } (바로 예외) · { slow: ms } (답을 늦게) · once(한 번만).
 *  이름 붙인 함수를 쓰지 않으려 글자로 넘긴다 (tsx 가 붙이는 __name 이 service worker 에는 없다) */
const FAULTS = `(() => {
  if (globalThis.__faults) return true;
  const F = (globalThis.__faults = {});
  const list = [[IDBObjectStore.prototype, 'put'], [IDBObjectStore.prototype, 'get'], [IDBObjectStore.prototype, 'getAll'], [IDBIndex.prototype, 'getAll']];
  for (const [proto, m] of list) {
    const orig = proto[m];
    proto[m] = function (...a) {
      const store = this.objectStore ? this.objectStore.name : this.name;
      const key = m + ':' + store;
      const f = F[key];
      if (!f) return orig.apply(this, a);
      if (f.once) delete F[key];
      if (f.fail) throw new Error('시험 고장 — ' + key);
      const r = orig.apply(this, a);
      const fake = { onsuccess: null, onerror: null, get result() { return r.result; }, get error() { return r.error; } };
      r.onsuccess = (ev) => setTimeout(() => fake.onsuccess && fake.onsuccess(ev), f.slow);
      r.onerror = (ev) => setTimeout(() => fake.onerror && fake.onerror(ev), f.slow);
      return fake;
    };
  }
  return true;
})()`;
const fault = (e: ExtCtx, key: string, f: { fail?: boolean; slow?: number; once?: boolean } | null) =>
  e.sw.evaluate(([k, v]) => {
    const F = (globalThis as unknown as { __faults: Record<string, unknown> }).__faults;
    if (v) F[k] = v;
    else delete F[k];
  }, [key, f] as const);

const PNG = resolve('tests/smoke/fixtures/spa/assets/icon.png');
const REFUSED = "Either the '<all_urls>' or 'activeTab' permission is required.";

/** 닫힌 shadow root 안의 파일 칸에 파일을 넣는다 — Playwright 는 닫힌 shadow 를 못 보므로 CDP 로 (ext.spec 과 같다) */
async function setShadowFile(e: ExtCtx, page: Page, path: string): Promise<boolean> {
  const cdp = await e.ctx.newCDPSession(page);
  type Node = { nodeName: string; backendNodeId: number; attributes?: string[]; children?: Node[]; shadowRoots?: Node[] };
  const { root } = (await cdp.send('DOM.getDocument', { depth: -1, pierce: true })) as { root: Node };
  let hit: Node | null = null;
  const walk = (n: Node, inShadow: boolean) => {
    const a = n.attributes ?? [];
    if (inShadow && n.nodeName === 'INPUT' && a[a.indexOf('type') + 1] === 'file') hit = n;
    for (const c of n.children ?? []) walk(c, inShadow);
    for (const c of n.shadowRoots ?? []) walk(c, true);
  };
  walk(root, false);
  if (!hit) return false;
  await cdp.send('DOM.setFileInputFiles', { files: [path], backendNodeId: (hit as Node).backendNodeId });
  await cdp.detach();
  return true;
}

async function target(page: Page): Promise<{ x: number; y: number } | null> {
  return page.evaluate(() => {
    for (const el of Array.from(document.body.querySelectorAll('*'))) {
      const r = el.getBoundingClientRect();
      const t = (el.textContent ?? '').trim();
      if (el.children.length || t.length < 2 || t.length > 30 || r.width * r.height < 400 || r.width * r.height > 40000) continue;
      if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) continue;
      if (document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== el) continue;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return null;
  });
}

export const extCasesSpecs: Spec[] = [
  {
    name: 'ext-cases',
    kind: 'ext',
    files: [/^apps\/extension\/src\/(content|attach|undo|undo-key|background|shared|db|panel)\.ts$/, /^scripts\/build-extension\.ts$/, /^tests\/smoke\/ext-cases\.spec\.ts$/],
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => server.close());
      // 콘솔 — 페이지(content script 포함) · 패널 · service worker 의 경고 · 오류를 모두 모은다
      const logs: { from: string; type: string; text: string }[] = [];
      const watch = (from: string, p: Page) => {
        p.on('console', (m) => (m.type() === 'warning' || m.type() === 'error') && logs.push({ from, type: m.type(), text: m.text() }));
        p.on('pageerror', (x) => logs.push({ from, type: 'pageerror', text: x.message }));
      };
      (e.sw as unknown as { on?: (ev: string, fn: (m: { type(): string; text(): string }) => void) => void }).on?.('console', (m) => {
        if (m.type() === 'warning' || m.type() === 'error') logs.push({ from: 'sw', type: m.type(), text: m.text() });
      });
      const mark = () => logs.length;
      const since = (at: number, from: string, re: RegExp) => logs.slice(at).filter((l) => l.from === from && re.test(l.text));
      const shownLogs = (at: number) => logs.slice(at).map((l) => `[${l.from}] ${l.text.slice(0, 140)}`).join(' / ');

      const page = await e.ctx.newPage();
      watch('page', page);
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(800);
      const origin = new URL(SITE).origin;
      const root = origin + new URL(SITE).pathname;
      const id = await tabId(e, origin);
      await sw(e, 'enableSite', origin, id);
      await until(() => state(e, id), 5000);
      await e.sw.evaluate(FAULTS);
      const t = await target(page);
      if (!t) return check('고를 요소', false, '화면 위쪽에 글이 있는 작은 요소가 없다');

      const list = () => sw<Saved[]>(e, 'list', root);
      const st = async () => (await state(e, id))!;
      const openCompose = async () => {
        await page.keyboard.press('Escape');
        await page.mouse.move(t.x, t.y);
        await page.keyboard.down('Alt');
        await page.mouse.click(t.x, t.y);
        await page.keyboard.up('Alt');
        return !!(await until(async () => (await state(e, id))?.fields.join(',') === 'title,body', 5000));
      };
      const btn = async (text: string) => (await st()).buttons.find((b) => b.text === text);

      // 1 찍기 거절 — 크롬 문구가 경고에 그대로, Comment 는 페이지를 직접 그린 화면으로 저장 (shot.ts — 자세한 것은 ext-shot)
      await e.sw.evaluate((m) => {
        (globalThis as unknown as { __cap: unknown }).__cap = chrome.tabs.captureVisibleTab;
        (chrome.tabs as unknown as { captureVisibleTab: unknown }).captureVisibleTab = () => Promise.reject(new Error(m));
      }, REFUSED);
      let at = mark();
      check('찍기 거절 — 작성 창은 뜬다', await openCompose());
      await page.keyboard.type('찍기 거절');
      await page.keyboard.press('Control+Enter');
      const refused = await until(async () => (await list()).find((c) => c.title === '찍기 거절'), 15000);
      check('찍기 거절 — Comment 는 저장된다', !!refused);
      check('찍기 거절 — 경고에 크롬 문구(까닭) · 페이지를 그려 붙였다', since(at, 'page', /화면을 찍지 못해\(captureVisibleTab\) 페이지를 직접 그려 붙인다/).some((l) => l.text.includes(REFUSED)), shownLogs(at));
      check('찍기 거절 — 그린 화면이 붙는다', !!(refused as Saved & { shot?: { sha?: string } } | undefined)?.shot?.sha, JSON.stringify((refused as { shot?: unknown } | undefined)?.shot));
      await e.sw.evaluate(() => {
        (chrome.tabs as unknown as { captureVisibleTab: unknown }).captureVisibleTab = (globalThis as unknown as { __cap: unknown }).__cap;
      });

      // 2 저장 실패 — { error } 가 와도 창 · 쓴 글이 그대로, 경고, 다시 누르면 저장
      await openCompose();
      await page.keyboard.type('실패 뒤 저장');
      await page.keyboard.press('Tab');
      await page.keyboard.type('지켜야 할 본문');
      const n0 = (await list()).length;
      await fault(e, 'put:comments', { fail: true });
      at = mark();
      await page.keyboard.press('Control+Enter');
      await until(() => since(at, 'page', /Comment 를 저장하지 못했다/).length || null, 3000);
      await wait(300);
      let s = await st();
      check('저장 실패 — 작성 창이 열려 있고 쓴 글 그대로', s.pop && s.values?.join('|') === '실패 뒤 저장|지켜야 할 본문', JSON.stringify(s.values));
      check('저장 실패 — 경고 한 번 (까닭 · 초안 값과 함께)', since(at, 'page', /Comment 를 저장하지 못했다/).length === 1, shownLogs(at));
      check('저장 실패 — 저장된 것 없음', (await list()).length === n0);
      const add = await btn('추가');
      if (add) await page.mouse.click(add.x, add.y);
      await until(() => (since(at, 'page', /Comment 를 저장하지 못했다/).length === 2 ? true : null), 3000);
      check('저장 실패 — 다시 눌러도 막히면 또 경고, 글 그대로', since(at, 'page', /Comment 를 저장하지 못했다/).length === 2 && (await st()).values?.[1] === '지켜야 할 본문', shownLogs(at));
      await fault(e, 'put:comments', null);
      await page.keyboard.press('Control+Enter');
      const kept = await until(async () => (await list()).find((c) => c.title === '실패 뒤 저장'), 5000);
      check('저장 실패 뒤 다시 저장 — 쓴 글 그대로 한 번 저장', !!kept && kept.body === '지켜야 할 본문' && (await list()).length === n0 + 1, JSON.stringify(kept));
      check('저장 뒤 — 새 Comment 보기 창', (await until(async () => ((await st()).selected === kept?.id ? true : null), 3000)) === true);

      // 3 두 번 저장 — 저장이 느릴 때 추가 더블클릭 · Ctrl+Enter 키 반복 → 하나만
      await openCompose();
      await page.keyboard.type('두 번');
      await fault(e, 'put:comments', { slow: 800 });
      const ok = await btn('추가');
      await page.keyboard.down('Control');
      await page.keyboard.down('Enter');
      await page.keyboard.down('Enter'); // 키 반복 (repeat)
      await page.keyboard.up('Enter');
      await page.keyboard.up('Control');
      if (ok) await page.mouse.dblclick(ok.x, ok.y);
      await until(async () => (await list()).find((c) => c.title === '두 번'), 5000);
      await wait(1500);
      await fault(e, 'put:comments', null);
      const twice = (await list()).filter((c) => c.title === '두 번');
      check('두 번 저장 — Comment 하나만', twice.length === 1, String(twice.length));

      // 4 고치기 실패 — 편집 창 · 고친 글 그대로, 경고. 풀리면 고친 글로 저장
      await toTab(e, id, { t: 'select', id: twice[0]!.id });
      const editBtn = await until(() => btn('편집'), 3000);
      if (editBtn) await page.mouse.click(editBtn.x, editBtn.y);
      await until(async () => (await st()).fields.join(',') === 'title,body', 3000);
      await page.keyboard.type('고친 본문');
      await fault(e, 'put:comments', { fail: true });
      at = mark();
      await page.keyboard.press('Control+Enter');
      await until(() => since(at, 'page', /Comment 를 고치지 못했다/).length || null, 3000);
      s = await st();
      check('고치기 실패 — 편집 창 · 고친 글 그대로, 경고', s.pop && s.values?.[1] === '고친 본문' && since(at, 'page', /Comment 를 고치지 못했다/).length === 1, JSON.stringify({ v: s.values, logs: shownLogs(at) }));
      await fault(e, 'put:comments', null);
      await page.keyboard.press('Control+Enter');
      const fixed = await until(async () => (await list()).find((c) => c.id === twice[0]!.id && c.body === '고친 본문'), 5000);
      check('고치기 실패 뒤 다시 — 고친 글로 저장 · 보기 창으로', !!fixed && (await until(async () => ((await st()).viewTitle === '두 번' ? true : null), 3000)) === true);

      // 5 목록 실패 — 마커 · 목록 그대로, 경고는 부른 만큼만(0.5초마다 되풀이되는 오류가 없다)
      await page.keyboard.press('Escape');
      const before = await until(async () => { const x = await st(); return x.markers >= 1 && x.comments === (await list()).length ? x : null; }, 5000);
      await fault(e, 'getAll:comments', { fail: true });
      at = mark();
      await toTab(e, id, { t: 'refresh' });
      await wait(2000);
      s = await st();
      check('목록 실패 — 마커 · Comment 수 그대로', !!before && s.markers === before.markers && s.comments === before.comments, JSON.stringify({ before: before && [before.markers, before.comments], now: [s.markers, s.comments] }));
      check('목록 실패 — 경고 한 번, 다른 오류 없음', since(at, 'page', /Comment 목록을 받지 못했다/).length === 1 && !logs.slice(at).some((l) => l.from === 'page' && l.type !== 'warning'), shownLogs(at));
      await fault(e, 'getAll:comments', null);

      // 6 늦게 온 목록 — 앞의 느린 응답이 새 목록을 덮지 않는다
      const nBefore = (await list()).length;
      await fault(e, 'getAll:comments', { slow: 1500, once: true });
      await toTab(e, id, { t: 'refresh' });
      await wait(200);
      const panel = await e.ctx.newPage();
      watch('panel', panel);
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await panel.evaluate(([u, p]) => chrome.runtime.sendMessage({ t: 'save', draft: { url: u, page: p, title: '새것', body: '' } }), [SITE, root] as const);
      await until(async () => ((await st()).comments === nBefore + 1 ? true : null), 3000);
      await wait(2200);
      check('늦게 온 목록 — 새 목록 그대로(앞의 응답을 버린다)', (await st()).comments === nBefore + 1, String((await st()).comments));

      // 7 Alt+더블클릭 — 작성 창 하나, Comment 하나
      await page.keyboard.press('Escape');
      await page.mouse.move(t.x, t.y);
      await page.keyboard.down('Alt');
      await page.mouse.dblclick(t.x, t.y);
      await page.keyboard.up('Alt');
      await until(async () => (await state(e, id))?.fields.join(',') === 'title,body', 5000);
      await wait(800);
      s = await st();
      check('Alt+더블클릭 — 창 하나', s.pops === 1 && s.fields.join(',') === 'title,body', JSON.stringify({ pops: s.pops, f: s.fields }));
      await page.keyboard.type('더블');
      await page.keyboard.press('Control+Enter');
      await until(async () => (await list()).find((c) => c.title === '더블'), 5000);
      await wait(600);
      check('Alt+더블클릭 — Comment 하나 · 남은 창 없음(보기 창 하나)', (await list()).filter((c) => c.title === '더블').length === 1 && (await st()).pops === 1, String((await st()).pops));

      // 8 보던 Comment 가 다른 곳(패널)에서 바뀜 · 완료 · 지워짐
      const pmsg = (m: object) => panel.evaluate((x) => chrome.runtime.sendMessage(x), m);
      const [a, b, c] = (await list()).filter((x) => ['찍기 거절', '새것', '더블'].includes(x.title ?? ''));
      await toTab(e, id, { t: 'select', id: a!.id });
      await until(async () => ((await st()).viewTitle === a!.title ? true : null), 3000);
      await pmsg({ t: 'update', id: a!.id, title: '패널에서 고친 제목' });
      check('보던 것이 바뀜 — 보기 창이 새 제목으로', (await until(async () => ((await st()).viewTitle === '패널에서 고친 제목' ? true : null), 3000)) === true, String((await st()).viewTitle));
      await pmsg({ t: 'done', id: a!.id, on: true });
      check('보던 것을 완료(완료 보기 아님) — 보기 창이 닫힌다', (await until(async () => ((await st()).pop === false ? true : null), 3000)) === true);
      await toTab(e, id, { t: 'select', id: b!.id });
      await until(async () => ((await st()).selected === b!.id ? true : null), 3000);
      at = mark();
      await pmsg({ t: 'remove', id: b!.id });
      check('보던 것이 지워짐 — 보기 창이 닫힌다', (await until(async () => ((await st()).pop === false ? true : null), 3000)) === true);
      check('보던 것이 지워짐 — 경고', since(at, 'page', /보던 Comment 가 목록에 없다/).length === 1, shownLogs(at));
      // 편집 중에 지워짐 — 쓴 글을 지키려 창은 그대로, 저장하면 고치지 못했다고 경고
      await toTab(e, id, { t: 'select', id: c!.id });
      const eb = await until(() => btn('편집'), 3000);
      if (eb) await page.mouse.click(eb.x, eb.y);
      await until(async () => (await st()).fields.join(',') === 'title,body', 3000);
      await page.keyboard.type(' 편집 중');
      at = mark();
      await pmsg({ t: 'remove', id: c!.id });
      await until(() => since(at, 'page', /편집 중인 Comment 가 목록에 없다/).length || null, 3000);
      s = await st();
      check('편집 중에 지워짐 — 편집 창 · 쓴 글 그대로, 경고', s.pop && !!s.values?.[1]?.endsWith('편집 중') && since(at, 'page', /편집 중인 Comment 가 목록에 없다/).length >= 1, JSON.stringify({ v: s.values, logs: shownLogs(at) }));
      await page.keyboard.press('Control+Enter');
      await until(() => since(at, 'page', /Comment 를 고치지 못했다/).length || null, 3000);
      check('편집 중에 지워진 것을 저장 — 고치지 못했다 경고, 글 그대로', since(at, 'page', /Comment 를 고치지 못했다/).length === 1 && !!(await st()).values?.[1]?.endsWith('편집 중'), shownLogs(at));
      await page.keyboard.press('Escape');

      // 9 SPA 주소 바뀜 — 쓰는 중인 창은 그대로, 고른 때의 링크에 단다
      await openCompose();
      await page.keyboard.type('SPA 글');
      at = mark();
      await page.evaluate(() => history.pushState({}, '', '/spa-other'));
      await wait(1200);
      s = await st();
      check('SPA 주소 바뀜 — 작성 창 · 쓴 글 그대로, 경고', s.pop && s.values?.[0] === 'SPA 글' && since(at, 'page', /주소가 바뀌었지만/).length === 1, JSON.stringify({ v: s.values, logs: shownLogs(at) }));
      await page.keyboard.press('Control+Enter');
      const spa = await until(async () => (await sw<Saved[]>(e, 'all')).find((x) => x.title === 'SPA 글'), 5000);
      check('SPA 주소 바뀜 — 고른 때의 링크에 저장', spa?.page === root, spa?.page ?? '');
      await page.evaluate((p) => history.pushState({}, '', p), new URL(SITE).pathname);
      await until(async () => ((await st()).page === root ? true : null), 3000);

      // 10 그림 — 20MB 넘는 것 · 그림 아닌 것은 파일마다 경고하고 건너뛴다, 저장 실패도 그 파일만
      const dir = tempDir('ext-cases');
      const big = join(dir, 'big.png');
      writeFileSync(big, Buffer.alloc(21 * 1024 * 1024));
      const txt = join(dir, 'note.txt');
      writeFileSync(txt, '그림 아님');
      await openCompose();
      await page.keyboard.type('그림 붙이기');
      at = mark();
      await setShadowFile(e, page, big);
      await until(() => since(at, 'page', /20MB 를 넘는다/).length || null, 3000);
      check('20MB 넘는 그림 — 경고(이름 · 크기), 붙지 않는다', since(at, 'page', /20MB 를 넘는다/).length === 1 && (await st()).imgs === 0, shownLogs(at));
      at = mark();
      await setShadowFile(e, page, txt);
      await until(() => since(at, 'page', /그림 파일이 아니다/).length || null, 3000);
      check('그림 아닌 파일 — 경고, 붙지 않는다', since(at, 'page', /그림 파일이 아니다/).length === 1 && (await st()).imgs === 0, shownLogs(at));
      await fault(e, 'put:blobs', { fail: true });
      at = mark();
      await setShadowFile(e, page, PNG);
      await until(() => since(at, 'page', /그림을 저장하지 못했다/).length || null, 3000);
      check('그림 저장 실패 — 경고, 붙지 않는다, 쓴 글 그대로', since(at, 'page', /그림을 저장하지 못했다/).length === 1 && (await st()).imgs === 0 && (await st()).values?.[0] === '그림 붙이기', shownLogs(at));
      await fault(e, 'put:blobs', null);
      await setShadowFile(e, page, PNG);
      check('그림 저장이 풀리면 — 붙는다', !!(await until(async () => ((await st()).imgs === 1 ? true : null), 3000)));
      await page.keyboard.press('Control+Enter');
      const withImg = await until(async () => (await list()).find((x) => x.title === '그림 붙이기' && x.images?.length === 1), 5000);
      check('그림 붙인 Comment 저장', !!withImg);

      // 11 그림 불러오기 실패 — 경고, 실패를 담아 두지 않아 다시 열면 보인다
      await page.reload({ waitUntil: 'load' }); // 방금 붙인 미리보기를 담아 둔 것을 비운다
      await until(async () => ((await state(e, id))?.comments ?? 0) > 0 || null, 5000);
      await fault(e, 'get:blobs', { fail: true });
      at = mark();
      await toTab(e, id, { t: 'select', id: withImg!.id });
      await until(() => since(at, 'page', /그림을 불러오지 못했다/).length || null, 3000);
      s = await st();
      check('그림 불러오기 실패 — 경고, 깨진 주소를 넣지 않는다', since(at, 'page', /그림을 불러오지 못했다/).length === 1 && s.imgs === 1 && s.srcs?.[0] === '', JSON.stringify({ srcs: s.srcs, logs: shownLogs(at) }));
      await fault(e, 'get:blobs', null);
      await page.keyboard.press('Escape');
      await toTab(e, id, { t: 'select', id: withImg!.id });
      const src = await until(async () => { const x = (await st()).srcs?.[0]; return x?.startsWith('data:image/png') ? x : null; }, 3000);
      check('그림 불러오기 실패 뒤 다시 열면 — 보인다', !!src, String((await st()).srcs));
      await page.keyboard.press('Escape');

      // 12 되돌리기 실패 — 경고(패널), 되돌릴 것은 그대로 남아 다시 누르면 된다
      const victim = (await list()).find((x) => x.title === '실패 뒤 저장')!;
      await pmsg({ t: 'remove', id: victim.id });
      await until(async () => !(await sw(e, 'get', victim.id)) || null, 3000);
      const undoLen = () => e.sw.evaluate(() => chrome.storage.session.get('undo').then((r) => (r.undo as unknown[] | undefined)?.length ?? 0));
      const len0 = await undoLen();
      await fault(e, 'put:comments', { fail: true });
      at = mark();
      // 패널은 앞으로 가져오지 않는다 — 패널이 보는 사이트는 앞에 있는 탭(페이지)이다 (ext-undo 와 같다)
      await panel.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await panel.keyboard.press('Control+z');
      await until(() => since(at, 'panel', /되돌리지 못했다 — 되돌릴 것은 그대로 남아 있다/).length || null, 3000);
      await wait(300);
      // 패널(undo-key.ts)과 service worker(undo.ts)가 하나씩 — service worker 의 콘솔은 Playwright 가 패널 쪽으로도 넘겨줄 수 있어 출처를 가리지 않는다
      check('되돌리기 실패 — 패널 경고(까닭과 함께)', since(at, 'panel', /되돌리지 못했다 — 되돌릴 것은 그대로 남아 있다 .*시험 고장/).length === 1, shownLogs(at));
      check('되돌리기 실패 — service worker 경고', logs.slice(at).some((l) => /되돌리지 못했다 — 되돌릴 것은 그대로 남긴다 .*시험 고장/.test(l.text)), shownLogs(at));
      check('되돌리기 실패 — 되돌릴 것이 그대로 남는다', (await undoLen()) === len0 && !(await sw(e, 'get', victim.id)), `${len0} → ${await undoLen()}`);
      check('되돌리기 실패 — 알림 줄에 되돌렸다고 하지 않는다', (await panel.textContent('#msg')) !== '삭제를 되돌렸습니다');
      await fault(e, 'put:comments', null);
      await panel.keyboard.press('Control+z');
      check('되돌리기 실패 뒤 다시 — 돌아온다', !!(await until(() => sw(e, 'get', victim.id), 3000)));
      check('되돌리기 실패 뒤 다시 — "삭제를 되돌렸습니다"', (await until(async () => ((await panel.textContent('#msg')) === '삭제를 되돌렸습니다' ? true : null), 3000)) === true);

      // 13 녹화 중 새로고침 — 새로 들어온 페이지에도 조작 표시가 켜진다
      const r = await sw<{ on?: boolean; error?: string }>(e, 'toggleRec', id);
      check('녹화 시작', !!r.on, r.error ?? '');
      if (r.on) {
        await until(async () => (await state(e, id))?.rec || null, 3000);
        await page.reload({ waitUntil: 'load' });
        check('녹화 중 새로고침 — 조작 표시가 다시 켜진다', !!(await until(async () => (await state(e, id))?.rec || null, 5000)));
        await sw(e, 'toggleRec', id);
        check('녹화를 멈추면 꺼진다', !!(await until(async () => ((await state(e, id))?.rec === false ? true : null), 5000)));
      }

      const errs = logs.filter((l) => l.type === 'pageerror' || (l.type === 'error' && !/Failed to load resource|favicon/.test(l.text)));
      check('잡히지 않은 오류 없음(페이지 · 패널)', !errs.length, errs.map((l) => `[${l.from}] ${l.text.slice(0, 160)}`).join(' / '));
    },
  },
];
