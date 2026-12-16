/* 크롬 확장 — 패널의 피커 단추는 켜고 끄는 단추
 *   누르면 켜지고(단추가 강조색으로 채워짐 · aria-pressed=true) 다시 누르면 꺼진다. Esc 로도 꺼진다.
 *   페이지에는 켜짐 표시("피커" 알약)가 없다 — 마우스를 댄 요소의 박스만.
 *   단추는 늘 페이지(content script)의 피커 상태를 따른다: Esc · 고르기 끝 · 작성 취소 · 탭 바꿈 · 이동 · 새로고침 · 사이트 끄기 · 녹화 표시 ·
 *   피커 단축키(켜고 끄기) · 확장 ↻ · 피커가 켜진 채 패널을 다시 열 때. 두 테마의 꺼짐/켜짐 그림을 남긴다. */
import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { OUT, check, launchExt, onCleanup, until, wait, type ExtCtx, type Spec } from './lib';

type State = { page: string; picker: boolean; rec: boolean; hover: boolean; pop: boolean; fields: string[]; layer?: string[] };

/** 두 테마의 단추 그림 · 피커를 켠 페이지 그림을 남길 곳 — 환경 변수 PICKER_SHOTS 로 바꿀 수 있다 */
const SHOTS = process.env.PICKER_SHOTS || join(OUT, 'ext-picker');

const HTML = (title: string) => `<!doctype html><html lang="ko"><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px/1.5 sans-serif;margin:40px} #box{width:480px;height:220px;margin-top:30px;background:#dfe8d8;padding:20px} #t{margin:0;font-size:18px}</style>
<h1 id="h">${title}</h1>
<div id="box"><p id="t">글자 상자</p></div>`;

function serve(): Promise<{ port: number; server: Server }> {
  const server = createServer((req, res) => {
    const m = /^\/(a|b|c)\.html$/.exec(req.url ?? '');
    if (m) return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(HTML(`피커 ${m[1]}`));
    if (req.url === '/favicon.ico') return void res.writeHead(204).end();
    res.writeHead(404).end();
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ port: (server.address() as { port: number }).port, server })));
}

export const extPickerSpecs: Spec[] = [
  {
    name: 'ext-picker',
    kind: 'ext',
    files: [/^apps\/extension\/src\/(content|panel|shared|background)\.ts$/, /^apps\/extension\/src\/(panel|content)\.(css|html)$/, /^apps\/extension\/manifest\.json$/, /^scripts\/build-extension\.ts$/, /^tests\/smoke\/ext-picker\.spec\.ts$/],
    async run() {
      mkdirSync(SHOTS, { recursive: true });
      const { port, server } = await serve();
      onCleanup(() => server.close());
      const A = `http://127.0.0.1:${port}`;
      const B = `http://localhost:${port}`;
      let e: ExtCtx = await launchExt();

      // 콘솔 — 페이지(content script 포함) · 패널의 경고 · 오류. 정상 흐름에서는 하나도 없어야 한다
      const logs: { from: string; type: string; text: string }[] = [];
      const watch = (from: string, p: Page) => {
        p.on('console', (m) => (m.type() === 'warning' || m.type() === 'error') && logs.push({ from, type: m.type(), text: m.text() }));
        p.on('pageerror', (x) => logs.push({ from, type: 'pageerror', text: x.message }));
      };
      const shown = (at: number) => logs.slice(at).map((l) => `[${l.from}] ${l.text.slice(0, 160)}`).join(' / ');

      const T = <R>(fn: string, ...a: unknown[]) =>
        e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<R>;
      const tabOf = (u: string) => e.sw.evaluate(async (x) => (await chrome.tabs.query({})).find((t) => t.url === x)?.id ?? -1, u);
      const tabObj = async (u: string) => e.sw.evaluate(async (id) => chrome.tabs.get(id), await tabOf(u));
      const state = async (u: string) => {
        const id = await tabOf(u);
        return (await e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }, { frameId: 0 }).catch(() => null), [id] as const)) as State | null;
      };
      const toTab = async (u: string, m: object) => {
        const id = await tabOf(u);
        return e.sw.evaluate(([t, msg]) => chrome.tabs.sendMessage(t, msg, { frameId: 0 }).catch(() => null), [id, m] as const);
      };
      const pt = (p: Page, sel: string) => p.$eval(sel, (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });

      const A1 = `${A}/a.html`;
      const A2 = `${A}/b.html`;
      const B1 = `${B}/a.html`;
      const open = async (u: string, name: string) => {
        const p = await e.ctx.newPage();
        watch(name, p);
        await p.goto(u, { waitUntil: 'load' });
        return p;
      };
      const pa = await open(A1, 'A');
      const pb = await open(B1, 'B');
      await T('enableSite', A);
      await T('enableSite', B);
      const ready = await until(async () => ((await state(A1)) && (await state(B1)) ? true : null), 10000);
      check('켠 사이트 탭 둘 — content script 가 답한다', !!ready);

      // 패널 — 탭으로 띄운다. A 를 앞으로
      let panel = await e.ctx.newPage();
      watch('panel', panel);
      await panel.setViewportSize({ width: 380, height: 760 });
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await pa.bringToFront();
      const onSite = (p: Page, origin: string) => until(() => p.evaluate((h) => document.getElementById('l-path')!.textContent!.includes(h) || null, new URL(origin).host), 5000);
      await onSite(panel, A);

      /** 단추 — aria-pressed · is-on · title · 칠한 색 */
      const btn = (p: Page = panel) =>
        p.$eval('#pick', (b) => ({ pressed: b.getAttribute('aria-pressed'), on: b.classList.contains('is-on'), title: (b as HTMLElement).title, label: b.getAttribute('aria-label'), bg: getComputedStyle(b).backgroundColor, color: getComputedStyle(b).color }));
      /** 단추와 페이지가 같은 상태가 될 때까지 — 둘 다 on 이어야 참 */
      const both = async (u: string, on: boolean, p: Page = panel, ms = 4000) =>
        !!(await until(async () => {
          const [b, s] = await Promise.all([btn(p), state(u)]);
          return b.pressed === String(on) && b.on === on && (s?.picker ?? false) === on ? true : null;
        }, ms));
      const detail = async (u: string, p: Page = panel) => JSON.stringify({ btn: await btn(p), picker: (await state(u))?.picker ?? null, msg: await p.textContent('#msg') });
      /** 마우스를 단추에서 치운다 — 패널 아래쪽 빈 곳 */
      const away = (p: Page = panel) => p.mouse.move(190, 740);
      const shot = (name: string, p: Page = panel) => p.locator('.head').screenshot({ path: join(SHOTS, name) });

      const at0 = logs.length;
      const b0 = await btn();
      check('처음 — 단추 꺼짐(aria-pressed=false), 이름 "피커"', b0.pressed === 'false' && !b0.on && b0.label === '피커', JSON.stringify(b0));
      await shot('terrarium-off.png');

      // 1 누르면 켜진다 — 단추가 채워지고 페이지에는 박스만(알약 없음)
      await panel.click('#pick');
      check('누름 — 페이지 피커 켜짐 · 단추 aria-pressed=true · is-on', await both(A1, true), await detail(A1));
      await away(); // 단추 위에 마우스가 없을 때의 색 — 올려 두면 진한 색(hover)
      const b1 = await btn();
      check('누름 — 테라리움 테마: 잎색으로 채움 · 밝은 글자, 제목은 "피커 끄기"', b1.bg === 'rgb(63, 125, 43)' && b1.color === 'rgb(244, 248, 240)' && b1.title.startsWith('피커 끄기'), JSON.stringify(b1));
      const s1 = await state(A1);
      check('누름 — 페이지 오버레이에 알약(hint) 없음: 박스 셋 · 마커 칸만', JSON.stringify(s1?.layer) === JSON.stringify(['box hover', 'box drag', 'box sel', 'marks']), JSON.stringify(s1?.layer));
      const tc = await pt(pa, '#t');
      await pa.mouse.move(tc.x - 6, tc.y);
      await pa.mouse.move(tc.x, tc.y, { steps: 2 });
      check('누름 — 마우스를 대면 박스만 그린다', !!(await until(async () => ((await state(A1))?.hover ? true : null), 2000)));
      await pa.screenshot({ path: join(SHOTS, 'page-picker-on.png') });
      await shot('terrarium-on.png');
            await panel.hover('#pick');
      const bh = await btn();
      check('누름 — 마우스를 올리면 진한 잎색(hover)', bh.bg === 'rgb(53, 106, 36)', JSON.stringify(bh));
      await away();

      // 2 다시 누르면 꺼진다
      await panel.click('#pick');
      check('다시 누름 — 페이지 피커 꺼짐 · 단추 aria-pressed=false', await both(A1, false), await detail(A1));
      check('다시 누름 — 박스도 걷힌다', (await state(A1))?.hover === false);
      const b2 = await btn();
      check('다시 누름 — 단추 원래 모습(채우지 않음), 제목 "피커"', b2.bg !== 'rgb(63, 125, 43)' && b2.title === '피커 (Alt+Shift+C)', JSON.stringify(b2));

      // 3 페이지에서 Esc — 단추도 꺼진다
      await panel.click('#pick');
      await both(A1, true);
      await pa.keyboard.press('Escape');
      check('페이지 Esc — 피커 · 단추 둘 다 꺼짐', await both(A1, false), await detail(A1));

      // 4 패널에서 Esc — 단추도 꺼진다
      await panel.click('#pick');
      await both(A1, true);
      await panel.keyboard.press('Escape');
      check('패널 Esc — 피커 · 단추 둘 다 꺼짐', await both(A1, false), await detail(A1));

      // 5 고르기 끝 — 지금처럼 고르면 피커가 꺼지고(작성 창) 단추도 따른다. 작성 취소(Esc) 뒤에도 꺼진 채
      await panel.click('#pick');
      await both(A1, true);
      await pa.mouse.click(tc.x, tc.y);
      const popped = await until(async () => ((await state(A1))?.fields.join(',') === 'title,body' ? true : null), 5000);
      check('고르기 — 작성 창이 뜨고 피커는 꺼짐 · 단추도 꺼짐', !!popped && (await both(A1, false)), await detail(A1));
      await pa.keyboard.press('Escape');
      const closed = await until(async () => ((await state(A1))?.pop === false ? true : null), 3000);
      check('작성 취소(Esc) — 창 닫힘, 피커 · 단추 꺼진 채', !!closed && (await both(A1, false)), await detail(A1));

      // 6 탭 바꿈 — 단추가 그 탭의 상태를 따른다
      await panel.click('#pick');
      await both(A1, true);
      await pb.bringToFront();
      await onSite(panel, B);
      const toB = await until(async () => ((await btn()).pressed === 'false' ? true : null), 4000);
      check('탭 바꿈 → B(꺼짐) — 단추 꺼짐, A 의 피커는 그대로 켜짐', !!toB && (await state(A1))?.picker === true && (await state(B1))?.picker === false, JSON.stringify({ btn: await btn(), a: (await state(A1))?.picker, b: (await state(B1))?.picker }));
      await pa.bringToFront();
      await onSite(panel, A);
      check('탭 바꿈 → A(켜짐) — 단추 켜짐', await both(A1, true), await detail(A1));
      // B 로 가서 단추를 누르면 B 만 켜진다
      await pb.bringToFront();
      await onSite(panel, B);
      await until(async () => ((await btn()).pressed === 'false' ? true : null), 4000);
      await panel.click('#pick');
      check('B 에서 누름 — B 켜짐 · 단추 켜짐', await both(B1, true), await detail(B1));
      await panel.click('#pick');
      check('B 에서 다시 누름 — B 꺼짐, A 는 그대로', (await both(B1, false)) && (await state(A1))?.picker === true, await detail(B1));
      await pa.bringToFront();
      await onSite(panel, A);
      await panel.click('#pick');
      check('A 로 돌아와 누름 — 끈다', await both(A1, false), await detail(A1));

      // 7 피커 단축키 — 켜고 끄기, 단추가 따른다
      await T('command', 'picker', await tabObj(A1));
      check('단축키 — 켜짐 · 단추 켜짐', await both(A1, true), await detail(A1));
      await T('command', 'picker', await tabObj(A1));
      check('단축키 다시 — 꺼짐 · 단추 꺼짐', await both(A1, false), await detail(A1));
      await panel.click('#pick');
      await both(A1, true);
      await T('command', 'picker', await tabObj(A1));
      check('단추로 켜고 단축키로 끔 — 단추 꺼짐', await both(A1, false), await detail(A1));

      // 8 피커가 켜진 채 패널을 다시 연다 — 열 때 물어서 켜짐으로
      await T('command', 'picker', await tabObj(A1));
      await both(A1, true);
      await panel.close();
      panel = await e.ctx.newPage();
      watch('panel', panel);
      await panel.setViewportSize({ width: 380, height: 760 });
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await pa.bringToFront();
      await onSite(panel, A);
      check('패널을 다시 엶 — 켜진 피커를 단추가 보인다', await both(A1, true), await detail(A1));
      await panel.click('#pick');
      check('다시 연 패널에서 누름 — 끈다', await both(A1, false), await detail(A1));

      // 9 이동 · 새로고침 — 페이지를 떠나면 피커도 꺼지고 단추가 따른다
      await panel.click('#pick');
      await both(A1, true);
      await pa.goto(A2, { waitUntil: 'load' });
      await onSite(panel, A);
      const nav = await until(async () => ((await btn()).pressed === 'false' && (await state(A2)) ? true : null), 5000);
      check('이동 — 단추 꺼짐 · 새 페이지 피커 꺼짐', !!nav && (await state(A2))?.picker === false, await detail(A2));
      await panel.click('#pick');
      check('이동한 페이지에서 누름 — 켜짐', await both(A2, true), await detail(A2));
      await pa.reload({ waitUntil: 'load' });
      const rl = await until(async () => ((await btn()).pressed === 'false' && (await state(A2)) ? true : null), 5000);
      check('새로고침 — 단추 꺼짐 · 피커 꺼짐', !!rl && (await state(A2))?.picker === false, await detail(A2));
      await pa.goto(A1, { waitUntil: 'load' });
      await until(async () => ((await state(A1)) ? true : null), 5000);

      // 10 녹화 표시가 켜지면 피커는 꺼진다 — 단추도
      await panel.click('#pick');
      await both(A1, true);
      await toTab(A1, { t: 'trace', on: true });
      check('녹화 표시 켬 — 피커 · 단추 꺼짐', await both(A1, false), await detail(A1));
      await toTab(A1, { t: 'trace', on: false });
      check('녹화 동안 경고 · 오류 없음(여기까지)', logs.length === at0, shown(at0));

      // 11 사이트 끄기 — content script 가 걷히며 꺼짐을 알린다. 꺼진 사이트에서 누르면 다시 켜고 피커를 켠다(지금 동작)
      await panel.click('#pick');
      await both(A1, true);
      await T('disableSite', A);
      const dis = await until(async () => ((await btn()).pressed === 'false' && !(await state(A1)) ? true : null), 5000);
      check('사이트 끄기 — content script 걷힘 · 단추 꺼짐', !!dis, await detail(A1));
      await panel.click('#pick');
      check('꺼진 사이트에서 누름 — 켜고 피커 켬 · 단추 켜짐', await both(A1, true, panel, 6000), await detail(A1));
      await panel.click('#pick');
      check('다시 누름 — 끈다', await both(A1, false), await detail(A1));

      // 12 웹 페이지가 아닌 탭 — 단추는 누를 수 없고 꺼짐
      const blank = await e.ctx.newPage();
      await blank.goto('about:blank');
      await blank.bringToFront();
      const nw = await until(async () => (await panel.$eval('#pick', (b) => (b as HTMLButtonElement).disabled)) || null, 4000);
      check('웹 페이지가 아닌 탭 — 단추 꺼짐 · 누를 수 없음', !!nw && (await btn()).pressed === 'false', JSON.stringify(await btn()));
      await blank.close();
      await pa.bringToFront();
      await onSite(panel, A);

      // 13 기본 테마 — 꺼짐 · 켜짐 그림, 주황으로 채움
      await panel.click('#theme');
      await until(() => panel.evaluate(() => !document.documentElement.dataset.theme || null), 2000);
      await away();
      await shot('default-off.png');
      const d0 = await btn();
      await panel.click('#pick');
      check('기본 테마 — 누르면 켜짐', await both(A1, true), await detail(A1));
      await away();
      const d1 = await btn();
      check('기본 테마 — 켜면 주황으로 채움 · 흰 글자, 끄면 원래', d1.bg === 'rgb(248, 101, 23)' && d1.color === 'rgb(255, 255, 255)' && d0.bg !== d1.bg, JSON.stringify({ d0, d1 }));
      await shot('default-on.png');
      await panel.click('#pick');
      check('기본 테마 — 다시 누르면 꺼짐', await both(A1, false), await detail(A1));
      await panel.click('#theme');
      await until(() => panel.evaluate(() => document.documentElement.dataset.theme === 'terrarium' || null), 2000);

      check('여기까지 — 패널 · 페이지 경고 · 오류 없음', logs.length === at0, shown(at0));

      // 14 확장 ↻ — 피커가 켜져 있던 탭에 새 content script(꺼짐), 새로 연 패널도 꺼짐
      {
        await panel.click('#pick');
        await both(A1, true);
        const ext = await e.ctx.newPage();
        await ext.goto('chrome://extensions');
        type DP = { updateProfileConfiguration(c: object): Promise<void>; reload(i: string, o: object): Promise<unknown> };
        await ext.evaluate(() => (chrome as unknown as { developerPrivate: DP }).developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
        const old = e.sw;
        const r = await ext.evaluate((i) => (chrome as unknown as { developerPrivate: DP }).developerPrivate.reload(i, { failQuietly: true }).then(() => null, (x: Error) => x.message), e.id);
        await until(() => e.ctx.serviceWorkers().find((w) => w.url().includes(e.id) && w !== old) ?? null, 10000);
        await wait(1200);
        const fresh = e.ctx.serviceWorkers().filter((w) => w.url().includes(e.id) && w !== old).pop();
        if (fresh) e = { ...e, sw: fresh };
        await ext.close();
        const back = await until(async () => { const s = await state(A1); return s ? s : null; }, 10000);
        check('확장 ↻ — 새 content script, 피커 꺼짐 · 겹 하나', r == null && back?.picker === false && (await pa.evaluate(() => document.querySelectorAll('terrarium-ext').length)) === 1, `${r} · ${JSON.stringify(back?.picker)}`);
        if (!panel.isClosed()) await panel.close();
        const p2 = await e.ctx.newPage();
        watch('panel', p2);
        await p2.setViewportSize({ width: 380, height: 760 });
        await p2.goto(`chrome-extension://${e.id}/panel.html`);
        await pa.bringToFront();
        await onSite(p2, A);
        check('확장 ↻ 뒤 연 패널 — 단추 꺼짐', await both(A1, false, p2), await detail(A1, p2));
        await p2.click('#pick');
        check('확장 ↻ 뒤 — 누르면 켜짐', await both(A1, true, p2), await detail(A1, p2));
        await p2.click('#pick');
        check('확장 ↻ 뒤 — 다시 누르면 꺼짐', await both(A1, false, p2), await detail(A1, p2));
      }
    },
  },
];
