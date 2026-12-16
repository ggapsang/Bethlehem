/* 크롬 확장 — 사이트마다 키보드 단축키 멈추기 (설정 창 "키보드 단축키", chrome.storage.local keysOff)
 *   Alt 를 제 단축키로 쓰는 사이트 — 멈추면 Alt+클릭 · Alt+드래그 · Alt 박스 · Alt 를 뗄 때 막기가 없고 사이트가 Alt 이벤트를 그대로 받는다(막히지 않음).
 *   그대로인 것: 패널 피커 단추로 고르기 · 작성 창 안의 키(글 · Ctrl+Enter) · 열린 피커의 Esc · 녹화 키 표시(가로채지 않음).
 *   같은 사이트의 다른 탭은 바로 따르고, 다른 사이트는 그대로, 새로고침 · 확장 ↻ · 크롬을 다시 켜도 남는다.
 *   설정 화면: 지금 사이트 줄 · 멈춘 다른 사이트 줄(다시 켜기) · 크롬 단축키 화면 열기. 깨진 값 · 읽기 실패는 경고하고 켠 것으로. */
import { createServer, type Server } from 'node:http';
import type { CDPSession, Page } from 'playwright-core';
import { check, launchExt, onCleanup, until, wait, type ExtCtx, type Spec } from './lib';

type State = { page: string; picker: boolean; rec: boolean; keys: boolean; hover: boolean; drag: boolean; pop: boolean; fields: string[] };
type Saved = { id: string; title?: string; body: string; page: string };
type Ev = { t: string; key: string; alt: boolean; prevented: boolean };

const HTML = `<!doctype html><html lang="ko"><meta charset="utf-8"><title>Alt 사이트</title>
<style>body{font:16px/1.5 sans-serif;margin:40px} #b{padding:16px 40px;font-size:16px} #box{width:480px;height:220px;margin-top:30px;background:#dfe8d8;padding:20px} #t{margin:0;font-size:18px}</style>
<h1 id="h">Alt 를 쓰는 사이트</h1>
<button id="b" type="button">단추</button>
<div id="box"><p id="t">글자 상자</p></div>
<script>
  // 사이트 자신의 Alt 단축키 — 받은 이벤트와 막혔는지(defaultPrevented)를 적는다 (bubble · document)
  window.__log = [];
  for (const t of ['keydown', 'keyup', 'click', 'pointerdown', 'mousedown', 'mouseup'])
    document.addEventListener(t, (e) => { if (e.altKey || e.key === 'Alt' || e.key === 'Escape' || e.key === 'q') window.__log.push({ t, key: e.key || '', alt: !!e.altKey, prevented: e.defaultPrevented }); });
</script>`;

function serveKeys(): Promise<{ port: number; server: Server }> {
  const server = createServer((req, res) => {
    if (/^\/(a|b)\.html$/.test(req.url ?? '')) return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(HTML);
    if (req.url === '/favicon.ico') return void res.writeHead(204).end();
    res.writeHead(404).end();
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ port: (server.address() as { port: number }).port, server })));
}

export const extKeysSpecs: Spec[] = [
  {
    name: 'ext-keys',
    kind: 'ext',
    files: [/^apps\/extension\/src\/(content|keys-ui|jira-ui|panel|shared|background)\.ts$/, /^apps\/extension\/src\/panel\.(css|html)$/, /^scripts\/build-extension\.ts$/, /^tests\/smoke\/ext-keys\.spec\.ts$/],
    async run() {
      const { port, server } = await serveKeys();
      onCleanup(() => server.close());
      const A = `http://127.0.0.1:${port}`;
      const B = `http://localhost:${port}`;
      let e: ExtCtx = await launchExt();

      // 콘솔 — 페이지(content script 포함) · 패널의 경고 · 오류
      const logs: { from: string; type: string; text: string }[] = [];
      const watch = (from: string, p: Page) => {
        p.on('console', (m) => (m.type() === 'warning' || m.type() === 'error') && logs.push({ from, type: m.type(), text: m.text() }));
        p.on('pageerror', (x) => logs.push({ from, type: 'pageerror', text: x.message }));
      };
      const mark = () => logs.length;
      const since = (at: number, re: RegExp, from?: string) => logs.slice(at).filter((l) => re.test(l.text) && (!from || l.from === from));
      const errorsSince = (at: number) => logs.slice(at).filter((l) => l.type !== 'warning');
      const shown = (at: number) => logs.slice(at).map((l) => `[${l.from}] ${l.text.slice(0, 120)}`).join(' / ');

      const T = <R>(fn: string, ...a: unknown[]) =>
        e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<R>;
      const tabOf = (u: string) => e.sw.evaluate(async (x) => (await chrome.tabs.query({})).find((t) => t.url === x)?.id ?? -1, u);
      const state = async (u: string) => {
        const id = await tabOf(u);
        return (await e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [id] as const)) as State | null;
      };
      const toTab = async (u: string, m: object) => {
        const id = await tabOf(u);
        return e.sw.evaluate(([t, msg]) => chrome.tabs.sendMessage(t, msg).catch(() => null), [id, m] as const);
      };
      const stored = () => e.sw.evaluate(() => chrome.storage.local.get('keysOff').then((r) => r.keysOff ?? null));
      const list = (page: string) => T<Saved[]>('list', page);
      const siteLog = (p: Page) => p.evaluate(() => (window as unknown as { __log: Ev[] }).__log.splice(0));
      const pt = (p: Page, sel: string) => p.$eval(sel, (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
      const altClick = async (p: Page, sel: string) => {
        const c = await pt(p, sel);
        await p.mouse.move(c.x - 5, c.y);
        await p.keyboard.down('Alt');
        await p.mouse.move(c.x, c.y);
        await p.mouse.click(c.x, c.y);
        await p.keyboard.up('Alt');
      };
      const hoverWithAlt = async (p: Page, u: string, sel: string) => {
        const c = await pt(p, sel);
        await p.mouse.move(c.x - 8, c.y - 4);
        await p.keyboard.down('Alt');
        await p.mouse.move(c.x, c.y, { steps: 3 });
        await wait(150);
        const s = await state(u);
        await p.keyboard.up('Alt');
        return s;
      };
      const altDrag = async (p: Page, u: string) => {
        const r = await p.$eval('#box', (el) => { const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; });
        await p.mouse.move(r.x + 40, r.y + 60);
        await p.keyboard.down('Alt');
        await p.mouse.down();
        await p.mouse.move(r.x + 160, r.y + 140, { steps: 6 });
        const mid = await state(u);
        await p.mouse.move(r.x + 260, r.y + 180, { steps: 4 });
        await p.mouse.up();
        await p.keyboard.up('Alt');
        return mid;
      };
      const popOpen = (u: string, ms = 4000) => until(async () => ((await state(u))?.fields.join(',') === 'title,body' ? true : null), ms).then((x) => !!x);

      // 탭 — A 두 개(같은 사이트), B 하나(다른 사이트)
      const A1 = `${A}/a.html`;
      const A2 = `${A}/b.html`;
      const B1 = `${B}/a.html`;
      const open = async (u: string, name: string) => {
        const p = await e.ctx.newPage();
        watch(name, p);
        await p.goto(u, { waitUntil: 'load' });
        return p;
      };
      let pa = await open(A1, 'A1');
      const pa2 = await open(A2, 'A2');
      const pb = await open(B1, 'B');
      await T('enableSite', A);
      await T('enableSite', B);
      for (const p of [pa, pa2, pb]) await p.reload({ waitUntil: 'load' });
      const ready = await until(async () => {
        const s = await Promise.all([A1, A2, B1].map(state));
        return s.every((x) => x?.keys === true) ? s : null;
      }, 10000);
      check('켠 탭 셋 — 키보드 단축키 켜짐(기본)', !!ready, JSON.stringify(ready));

      // 패널 — A1 을 앞으로
      const panel = await e.ctx.newPage();
      watch('panel', panel);
      await panel.setViewportSize({ width: 380, height: 760 });
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await pa.bringToFront();
      await until(() => panel.evaluate((h) => document.getElementById('l-path')!.textContent!.includes(h), new URL(A).host), 5000);

      // 0 켜 둔 때 — Alt+클릭은 작성 창, 사이트는 그 클릭을 받지 못하고 Alt 를 뗄 때가 막힌다(크롬 메뉴로 포커스가 가지 않게)
      await siteLog(pa);
      await altClick(pa, '#t');
      check('켜짐 — Alt+클릭이 작성 창을 연다', await popOpen(A1));
      const onLog = await siteLog(pa);
      check('켜짐 — 사이트는 Alt+클릭을 받지 않고 Alt 떼기는 막힌다(지금 동작)', !onLog.some((x) => x.t === 'click') && onLog.some((x) => x.t === 'keyup' && x.key === 'Alt' && x.prevented), JSON.stringify(onLog));
      await pa.keyboard.press('Escape');
      check('켜짐 — Esc 로 작성 창이 닫힌다', !!(await until(async () => ((await state(A1))?.pop === false ? true : null), 3000)));

      // 1 설정 창 — 지금 사이트 줄, 켜짐
      await panel.click('#settings');
      const sec = await until(() => panel.$('#jira-sheet:not([hidden]) .keys .krow.is-cur'), 3000);
      const cur = () => panel.$eval('.keys .krow.is-cur', (r) => ({ site: (r as HTMLElement).dataset.site, on: r.querySelector('.kswitch')!.getAttribute('aria-checked'), text: r.querySelector('.kstate')!.textContent, rows: document.querySelectorAll('.keys .krow').length }));
      const c0 = sec ? await cur() : null;
      check('설정 창 — 맨 위 키보드 단축키 칸, 지금 사이트 줄 켜짐', !!c0 && c0.site === A && c0.on === 'true' && c0.text === '켜짐' && c0.rows === 1, JSON.stringify(c0));
      check('설정 창 — 키보드 칸이 Jira 칸 위, 선으로 나뉜다', await panel.evaluate(() => {
        const b = document.querySelector('#jira-sheet .sheet-body')!;
        const k = b.querySelector('.keys');
        return !!k && b.firstElementChild === k && k.nextElementSibling?.classList.contains('sheet-sep') === true && !!b.querySelector('.sheet-sep ~ .sec-lbl');
      }));
      check('설정 창 — 머리에 Jira 만의 부제 없음', !(await panel.$('.sheet-sub')));

      // 2 끄기 — 진짜 단추로. 저장소 · 같은 사이트 두 탭이 바로, 다른 사이트는 그대로
      await panel.click('.keys .krow.is-cur .kswitch');
      const c1 = await until(async () => { const c = await cur(); return c.on === 'false' ? c : null; }, 3000);
      check('끄기 — 스위치 꺼짐 · "꺼짐"', !!c1 && c1.text === '꺼짐', JSON.stringify(c1));
      check('끄기 — 저장소 keysOff = [A]', JSON.stringify(await until(stored, 3000)) === JSON.stringify([A]), JSON.stringify(await stored()));
      const live = await until(async () => { const [x, y] = await Promise.all([state(A1), state(A2)]); return x?.keys === false && y?.keys === false ? true : null; }, 3000);
      check('끄기 — 같은 사이트의 열린 탭 둘 다 바로 멈춤', !!live);
      check('끄기 — 다른 사이트는 그대로 켜짐', (await state(B1))?.keys === true);

      // 3 멈춘 사이트 — Alt 박스 없음, Alt+클릭 · Alt+드래그로 창이 뜨지 않고 사이트가 Alt 이벤트를 막힘 없이 받는다
      let at = mark();
      await siteLog(pa);
      const hv = await hoverWithAlt(pa, A1, '#t');
      check('멈춤 — Alt 를 쥐고 움직여도 박스 없음', hv?.hover === false, JSON.stringify(hv));
      await siteLog(pa);
      await altClick(pa, '#t');
      await wait(700);
      let s = await state(A1);
      check('멈춤 — Alt+클릭으로 작성 창이 뜨지 않는다', s?.pop === false && s.fields.length === 0, JSON.stringify(s));
      const offLog = await siteLog(pa);
      const got = (t: string, key?: string) => offLog.filter((x) => x.t === t && (key === undefined || x.key === key));
      check('멈춤 — 사이트가 Alt keydown · keyup 을 받고 막히지 않았다', got('keydown', 'Alt').length >= 1 && got('keyup', 'Alt').length >= 1 && [...got('keydown', 'Alt'), ...got('keyup', 'Alt')].every((x) => !x.prevented), JSON.stringify(offLog));
      check('멈춤 — 사이트가 Alt+클릭(pointerdown · mousedown · click)을 받고 막히지 않았다', ['pointerdown', 'mousedown', 'click'].every((t) => got(t).some((x) => x.alt && !x.prevented)), JSON.stringify(offLog));
      const dr = await altDrag(pa, A1);
      await wait(600);
      s = await state(A1);
      const dragLog = await siteLog(pa);
      check('멈춤 — Alt+드래그는 영역 박스 · 작성 창 없음, 사이트가 받는다', dr?.drag === false && dr.hover === false && s?.pop === false && dragLog.some((x) => x.t === 'mouseup' && x.alt && !x.prevented), JSON.stringify({ dr, pop: s?.pop, dragLog }));
      // 사이트 자신의 Alt+키 단축키 — 막히지 않는다
      await pa.keyboard.press('Alt+q');
      const q = (await siteLog(pa)).filter((x) => x.key === 'q');
      check('멈춤 — 사이트의 Alt+Q 단축키가 막히지 않고 간다', q.length >= 2 && q.every((x) => x.alt && !x.prevented), JSON.stringify(q));
      // 열린 것이 없으면 Esc 도 사이트로
      await pa.keyboard.press('Escape');
      const esc0 = (await siteLog(pa)).filter((x) => x.key === 'Escape');
      check('멈춤 — 열린 것이 없을 때 Esc 는 사이트로(막히지 않음)', esc0.length >= 1 && esc0.every((x) => !x.prevented), JSON.stringify(esc0));
      check('멈춤 — 경고 · 오류 없음', since(at, /./, 'A1').length === 0, shown(at));

      // 4 같은 사이트의 둘째 탭 — 바로 따른다
      await pa2.bringToFront();
      await siteLog(pa2);
      await altClick(pa2, '#t');
      await wait(600);
      const a2Log = await siteLog(pa2);
      check('둘째 탭 — Alt+클릭으로 창이 뜨지 않고 사이트가 받는다', (await state(A2))?.pop === false && a2Log.some((x) => x.t === 'click' && x.alt && !x.prevented), JSON.stringify(a2Log));

      // 5 다른 사이트 — 그대로 Alt+클릭이 작성 창
      await pb.bringToFront();
      await altClick(pb, '#t');
      check('다른 사이트 — Alt+클릭이 그대로 작성 창을 연다', await popOpen(B1));
      await pb.keyboard.press('Escape');
      await until(async () => ((await state(B1))?.pop === false ? true : null), 3000);

      // 6 마우스는 그대로 — 패널 피커 단추로 고르고, 작성 창 안의 키(글 · Ctrl+Enter)로 저장
      await pa.bringToFront();
      await until(() => panel.evaluate((h) => document.getElementById('l-path')!.textContent!.includes(h), new URL(A).host), 5000);
      await panel.keyboard.press('Escape'); // 설정 창 닫기
      at = mark();
      await panel.click('#pick');
      check('피커 단추 — 멈춘 사이트에서도 피커가 켜진다', !!(await until(async () => ((await state(A1))?.picker ? true : null), 4000)));
      const tc = await pt(pa, '#t');
      await pa.mouse.move(tc.x - 6, tc.y);
      await pa.mouse.move(tc.x, tc.y, { steps: 2 });
      check('피커 단추 — 마우스를 대면 박스', !!(await until(async () => ((await state(A1))?.hover ? true : null), 2000)));
      await pa.mouse.click(tc.x, tc.y);
      check('피커 단추 — 클릭하면 작성 창', await popOpen(A1));
      await pa.keyboard.type('피커로 고른 것');
      await pa.keyboard.press('Control+Enter');
      const saved = await until(async () => (await list(A1)).find((c) => c.title === '피커로 고른 것'), 5000);
      check('피커 단추 — 작성 창의 글 · Ctrl+Enter 로 Comment 저장', !!saved, JSON.stringify(saved));
      check('피커 단추 — 경고 · 오류 없음', errorsSince(at).length === 0 && since(at, /테라리움:/, 'A1').length === 0, shown(at));
      await pa.keyboard.press('Escape'); // 저장 뒤 보기 창
      await until(async () => ((await state(A1))?.pop === false ? true : null), 3000);

      // 7 열린 피커는 Esc 로 닫힌다(테라리움 것이 열려 있을 때만)
      await panel.click('#pick');
      await until(async () => ((await state(A1))?.picker ? true : null), 4000);
      await siteLog(pa);
      await pa.keyboard.press('Escape');
      check('Esc — 열린 피커가 닫힌다', !!(await until(async () => ((await state(A1))?.picker === false ? true : null), 2000)));

      // 8 녹화 키 표시 — 보이기만 하고 가로채지 않는다
      await toTab(A1, { t: 'trace', on: true });
      await until(async () => ((await state(A1))?.rec ? true : null), 2000);
      await siteLog(pa);
      await altClick(pa, '#t');
      await pa.keyboard.press('Alt+q');
      await wait(300);
      const recLog = await siteLog(pa);
      check('녹화 표시 중 — 사이트가 Alt 키 · 클릭을 막힘 없이 받는다', recLog.some((x) => x.t === 'click' && x.alt && !x.prevented) && recLog.filter((x) => x.key === 'q').every((x) => !x.prevented) && recLog.filter((x) => x.key === 'q').length >= 2 && recLog.every((x) => !x.prevented), JSON.stringify(recLog));
      await toTab(A1, { t: 'trace', on: false });

      // 9 새로고침해도 멈춘 채
      await pa.reload({ waitUntil: 'load' });
      const rl = await until(async () => { const x = await state(A1); return x && x.page ? x : null; }, 5000);
      check('새로고침 — 멈춘 채', rl?.keys === false, JSON.stringify(rl));
      await altClick(pa, '#t');
      await wait(600);
      check('새로고침 — Alt+클릭으로 창이 뜨지 않는다', (await state(A1))?.pop === false);

      // 10 크롬 단축키 단추 — chrome://extensions/shortcuts 를 새 탭으로
      await panel.click('#settings');
      await until(() => panel.$('#jira-sheet:not([hidden]) .keys'), 3000);
      at = mark();
      await panel.click('.keys .kcr');
      const sc = await until(() => e.sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => (t.pendingUrl ?? t.url ?? '').startsWith('chrome://extensions/shortcuts'))?.id ?? null), 4000);
      check('크롬 단축키 — chrome://extensions/shortcuts 가 열린다', !!sc, shown(at));
      if (sc) await e.sw.evaluate((i) => chrome.tabs.remove(i), sc);
      await panel.keyboard.press('Escape');

      // 11 확장 ↻ — 다시 넣은 content script 도 멈춘 채
      {
        const ext = await e.ctx.newPage();
        await ext.goto('chrome://extensions');
        type DP = { updateProfileConfiguration(c: object): Promise<void>; reload(i: string, o: object): Promise<unknown> };
        await ext.evaluate(() => (chrome as unknown as { developerPrivate: DP }).developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
        const old = e.sw;
        const r = await ext.evaluate((i) => (chrome as unknown as { developerPrivate: DP }).developerPrivate.reload(i, { failQuietly: true }).then(() => null, (x: Error) => x.message), e.id);
        await until(() => e.ctx.serviceWorkers().find((w) => w.url().includes(e.id) && w !== old) ?? null, 10000);
        await wait(1200);
        const nw = e.ctx.serviceWorkers().filter((w) => w.url().includes(e.id) && w !== old).pop();
        if (nw) e = { ...e, sw: nw };
        await ext.close();
        const back = await until(async () => { const [x, y, z] = await Promise.all([state(A1), state(A2), state(B1)]); return x && y && z ? [x.keys, y.keys, z.keys] : null; }, 10000);
        check('확장 ↻ — 다시 넣은 탭: A 둘은 멈춘 채, B 는 켜짐', r == null && JSON.stringify(back) === '[false,false,true]', `${r} · ${JSON.stringify(back)}`);
        await pa.bringToFront();
        await siteLog(pa);
        await altClick(pa, '#t');
        await wait(600);
        check('확장 ↻ — Alt+클릭은 사이트로', (await state(A1))?.pop === false && (await siteLog(pa)).some((x) => x.t === 'click' && x.alt && !x.prevented));
      }

      // 12 크롬을 다시 켜도 — 같은 사용자 폴더로 다시 띄운다
      await e.ctx.close();
      e = await launchExt({ dir: e.dir, ud: e.ud });
      pa = await open(A1, 'A1');
      const pb2 = await open(B1, 'B');
      const re = await until(async () => { const [x, y] = await Promise.all([state(A1), state(B1)]); return x && y ? [x.keys, y.keys] : null; }, 10000);
      check('크롬 다시 켬 — A 는 멈춘 채, B 는 켜짐', JSON.stringify(re) === '[false,true]', JSON.stringify(re));

      // 13 멈춘 다른 사이트 줄에서 다시 켜기 — 지금 사이트는 B
      const panel2 = await e.ctx.newPage();
      watch('panel', panel2);
      await panel2.setViewportSize({ width: 380, height: 760 });
      await panel2.goto(`chrome-extension://${e.id}/panel.html`);
      await pb2.bringToFront();
      await until(() => panel2.evaluate((h) => document.getElementById('l-path')!.textContent!.includes(h), new URL(B).host), 5000);
      await panel2.click('#settings');
      await until(() => panel2.$('#jira-sheet:not([hidden]) .keys .krow'), 3000);
      const rows = await panel2.$$eval('.keys .krow', (rs) => rs.map((r) => ({ site: (r as HTMLElement).dataset.site, cur: r.classList.contains('is-cur'), on: r.querySelector('.kswitch')!.getAttribute('aria-checked') })));
      check('다른 사이트에서 연 설정 — 지금 사이트(B, 켜짐) · 멈춘 A 줄', JSON.stringify(rows) === JSON.stringify([{ site: B, cur: true, on: 'true' }, { site: A, cur: false, on: 'false' }]), JSON.stringify(rows));
      await panel2.click(`.keys .krow[data-site="${A}"] .kswitch`);
      const gone = await until(async () => ((await panel2.$$('.keys .krow')).length === 1 ? true : null), 3000);
      check('다시 켜기 — A 줄이 빠지고 저장소 비움', !!gone && JSON.stringify(await stored()) === '[]', JSON.stringify(await stored()));
      check('다시 켜기 — A 탭이 바로 켜짐', !!(await until(async () => ((await state(A1))?.keys ? true : null), 3000)));
      await pa.bringToFront();
      await altClick(pa, '#t');
      check('다시 켜기 — Alt+클릭이 다시 작성 창을 연다', await popOpen(A1));
      await pa.keyboard.press('Escape');
      await until(async () => ((await state(A1))?.pop === false ? true : null), 3000);

      // 14 깨진 값 — 목록이 아니면 경고하고 켠 것으로, 사이트가 아닌 칸은 버리고 나머지는 따른다
      await e.sw.evaluate((a) => chrome.storage.local.set({ keysOff: [a] }), A);
      await until(async () => ((await state(A1))?.keys === false ? true : null), 3000);
      at = mark();
      await e.sw.evaluate(() => chrome.storage.local.set({ keysOff: 'garbage' }));
      const fixed = await until(async () => ((await state(A1))?.keys === true ? true : null), 3000);
      await wait(300);
      check('깨진 값(글자) — 켠 것으로, 탭 · 패널에 경고', !!fixed && since(at, /키보드 단축키 설정\(keysOff\)이 목록이 아니다/, 'A1').length >= 1 && since(at, /키보드 단축키 설정\(keysOff\)이 목록이 아니다/, 'panel').length >= 1, shown(at));
      at = mark();
      await e.sw.evaluate((a) => chrome.storage.local.set({ keysOff: [42, a, 'nope'] }), A);
      const part = await until(async () => ((await state(A1))?.keys === false ? true : null), 3000);
      await wait(300);
      check('깨진 칸 — 버리고 경고, 남은 A 는 멈춤', !!part && since(at, /사이트 주소가 아닌 칸이 있다/, 'A1').length >= 1, shown(at));
      // 패널의 지금 사이트는 A(앞의 탭) — A 줄 하나, 꺼짐
      const prow = await panel2.$$eval('.keys .krow', (rs) => rs.map((r) => [(r as HTMLElement).dataset.site, r.classList.contains('is-cur'), r.querySelector('.kswitch')!.getAttribute('aria-checked')]));
      check('깨진 칸 — 패널도 A 만 멈춘 사이트로', JSON.stringify(prow) === JSON.stringify([[A, true, 'false']]), JSON.stringify(prow));

      // 15 읽기 실패 — content script 세계의 chrome.storage.local.get 을 막고 다시 넣는다 → 경고, 켠 것으로
      await e.sw.evaluate((a) => chrome.storage.local.set({ keysOff: [a] }), A);
      await until(async () => ((await state(A1))?.keys === false ? true : null), 3000);
      const cdp: CDPSession = await e.ctx.newCDPSession(pa);
      const ctxs: { id: number; origin: string; name: string; aux?: { type?: string } }[] = [];
      cdp.on('Runtime.executionContextCreated', (x: { context: { id: number; origin: string; name: string; auxData?: { type?: string } } }) => ctxs.push({ id: x.context.id, origin: x.context.origin, name: x.context.name, aux: x.context.auxData }));
      await cdp.send('Runtime.enable');
      await wait(300);
      const world = ctxs.filter((c) => c.aux?.type === 'isolated' && (c.origin.includes(e.id) || c.name === '테라리움')).pop();
      let patched = 'no world';
      if (world) {
        const r = (await cdp.send('Runtime.evaluate', { contextId: world.id, returnByValue: true, expression: `(() => { const s = chrome.storage.local; s.get = () => Promise.reject(new Error('스모크: 읽기 막힘')); return String(s.get).includes('스모크'); })()` })) as { result: { value?: unknown } };
        patched = String(r.result.value);
      }
      at = mark();
      const tid = await tabOf(A1);
      await e.sw.evaluate((t) => chrome.scripting.executeScript({ target: { tabId: t, frameIds: [0] }, files: ['content.js'] }), tid);
      const def = await until(async () => ((await state(A1))?.keys === true ? true : null), 4000);
      await wait(300);
      check('읽기 실패 — 경고(까닭과 함께)하고 켠 것으로', patched === 'true' && !!def && since(at, /키보드 단축키 설정을 읽지 못했다 — 켠 것으로 둔다/, 'A1').length >= 1, `patched=${patched} · ${shown(at)}`);
      await cdp.detach().catch(() => {});
      await pa.reload({ waitUntil: 'load' });
      check('읽기 실패 뒤 새로고침 — 저장된 대로 멈춤', !!(await until(async () => ((await state(A1))?.keys === false ? true : null), 5000)));
      await e.sw.evaluate(() => chrome.storage.local.set({ keysOff: [] }));

      const bad = logs.filter((l) => l.type !== 'warning');
      check('탭 · 패널 콘솔 오류 없음', bad.length === 0, bad.map((l) => `[${l.from}] ${l.text.slice(0, 140)}`).join(' / '));
    },
  },
];
