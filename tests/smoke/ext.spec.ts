/* 크롬 확장 스모크 — 확장을 올린 크롬으로 테스트 사이트에서 (docs/EXTENSION_PLAN.md 0단계) */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { parseManna } from '../../packages/core/src';
import type { Page } from 'playwright-core';
import { check, launchExt, openDoc, tempDir, until, wait, type ExtCtx, type Spec } from './lib';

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

type State = { page: string; comments: number; markers: number; picker: boolean; rec: boolean; pop: boolean; fields: string[]; buttons: { text: string; x: number; y: number }[] };
type Saved = { id: string; title?: string; body: string; author: string; project: string; manual?: boolean; history: unknown[]; anchor?: { fp: { tag: string }; region?: unknown }; shot?: { sha: string; w: number; h: number; box?: { x: number; y: number; w: number; h: number } }; clips?: { sha: string; ms: number; w: number; h: number }[] };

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

      // Alt+클릭 → 작성 창 (제목 · 본문 · 이름) → Ctrl+Enter
      await page.mouse.move(t.x, t.y);
      await page.keyboard.down('Alt');
      await page.mouse.click(t.x, t.y);
      await page.keyboard.up('Alt');
      check('켠 사이트 — Alt+클릭은 사이트로 가지 않는다', (await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks)) === 0);
      check('작성 창이 뜬다', !!(await until(async () => (await state(e, id))?.pop, 5000)));
      const f1 = (await state(e, id))?.fields.join(',');
      check('작성 창 — 제목 · 본문 · 이름(맨 뒤) 순서', f1 === 'title,body,name:', f1);
      await page.keyboard.type('확장 첫 Comment');
      await page.keyboard.press('Tab');
      await page.keyboard.type('wasd 를 쳐도 사이트로 가지 않는다');
      await page.keyboard.press('Tab');
      await page.keyboard.type('검증봇');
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
      const f2 = (await state(e, id))?.fields.join(',');
      check('두 번째부터 이름이 채워져 있다', f2 === 'title,body,name:검증봇', f2);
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
  {
    // 사이드 패널 — 기본 이름 · 편집 · Esc · 프로젝트(규칙 · 옮기기) · 자유 노트 · 테라리움 파일 내보내기
    name: 'ext-panel',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => server.close());
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(1500);
      const origin = new URL(SITE).origin;
      const host = new URL(SITE).host;
      const id = await tabId(e, origin);
      await sw(e, 'enableSite', origin, id);
      await until(() => state(e, id), 5000);
      const t = await target(page);
      if (!t) return check('고를 요소', false, '화면 위쪽에 글이 있는 작은 요소가 없다');
      // 패널은 탭으로 띄운다 — 사이트 탭을 앞에 두면 패널은 그 탭을 본다(Playwright 는 뒤 탭도 누른다)
      const panel = await e.ctx.newPage();
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      const panelErrors: string[] = [];
      panel.on('pageerror', (x) => panelErrors.push(x.message));
      await until(() => panel.evaluate(() => document.getElementById('page')!.textContent!.startsWith('http')), 5000);

      // 기본 이름 — 패널에서 정하면 작성 창 맨 뒤 이름 칸에 들어 있다
      await panel.fill('#user', '패널봇');
      await panel.press('#user', 'Tab');
      check('패널 — 기본 이름 저장', !!(await until(async () => (await sw<{ user: string }>(e, 'settings')).user === '패널봇', 3000)));
      const pick = async (x: number, y: number) => {
        await page.mouse.move(x, y);
        await page.keyboard.down('Alt');
        await page.mouse.click(x, y);
        await page.keyboard.up('Alt');
        return until(async () => (await state(e, id))?.pop, 5000);
      };
      await pick(t.x, t.y);
      const f = (await state(e, id))?.fields.join(',');
      check('작성 창 — 패널의 기본 이름이 맨 뒤 칸에', f === 'title,body,name:패널봇', f);
      await page.keyboard.type('첫 Comment');
      await page.keyboard.press('Tab');
      await page.keyboard.type('처음 쓴 글');
      await page.keyboard.press('Control+Enter');
      const rootPage = origin + new URL(SITE).pathname;
      const a = await until(async () => (await sw<Saved[]>(e, 'list', rootPage))[0], 5000);
      check('저장 — 기본 이름으로', a?.author === '패널봇', a?.author);
      if (!a) return;

      // 페이지에서 편집 — 마커 창의 '편집' → 고쳐 저장, 고친 기록이 남는다
      await e.sw.evaluate(([tid, cid]) => chrome.tabs.sendMessage(tid, { t: 'select', id: cid }), [id, a.id] as const);
      const editBtn = await until(async () => (await state(e, id))?.buttons.find((b) => b.text === '편집'), 3000);
      check('페이지 창 — 편집 단추', !!editBtn);
      if (editBtn) {
        await page.mouse.click(editBtn.x, editBtn.y);
        await until(async () => (await state(e, id))?.fields.join(',') === 'title,body', 3000);
        await page.keyboard.press('Control+A');
        await page.keyboard.type('페이지에서 고친 글');
        await page.keyboard.press('Control+Enter');
        const a2 = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.body === '페이지에서 고친 글'), 4000);
        check('페이지에서 편집 — 본문이 바뀌고 기록이 남는다', !!a2 && a2.history.length === 1 && a2.title === '첫 Comment', JSON.stringify(a2?.history));
      }
      await page.keyboard.press('Escape');

      // 패널에서 편집
      const card = `.card[data-id="${a.id}"]`;
      await panel.click(`${card} button:has-text("편집")`);
      await panel.fill(`${card} textarea`, '패널에서 고친 글');
      await panel.click(`${card} button:has-text("저장")`);
      const a3 = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.body === '패널에서 고친 글'), 4000);
      check('패널에서 편집 — 본문이 바뀌고 기록이 쌓인다', !!a3 && a3.history.length === 2, JSON.stringify(a3?.history.length));
      check('패널 카드에 고친 글이 보인다', !!(await until(() => panel.$(`${card} .body:has-text("패널에서 고친 글")`), 3000)));

      // Esc 한 번 — 패널에서 켠 피커를 패널에서도, 페이지에서도 한 번에 끈다
      await panel.click('#pick');
      check('패널 피커 단추 — 피커가 켜진다', !!(await until(async () => (await state(e, id))?.picker, 3000)));
      await panel.keyboard.press('Escape');
      check('패널에서 Esc 한 번 — 피커가 꺼진다', !!(await until(async () => (await state(e, id))?.picker === false, 3000)));
      await panel.click('#pick');
      await until(async () => (await state(e, id))?.picker, 3000);
      await page.keyboard.press('Escape');
      check('페이지에서 Esc 한 번 — 피커가 꺼진다', (await state(e, id))?.picker === false);

      // 프로젝트 — 처음 단 Comment 로 사이트 이름 프로젝트가 저절로 생긴다
      const s1 = await sw<{ projects: { id: string; name: string; rules: string[] }[] }>(e, 'settings');
      const auto = s1.projects[0];
      check('프로젝트가 저절로 — 사이트 이름 · 규칙은 사이트 전체', s1.projects.length === 1 && auto.name === host && auto.rules[0] === `${host}/` && a.project === auto.id, JSON.stringify(s1.projects));

      // 새 프로젝트 — 규칙 '/index.html'. 그 페이지에서 단 Comment 와 노트는 거기로
      await panel.click('#p-new');
      await panel.fill('#p-name', '인덱스 화면');
      await panel.fill('#p-rules', `${host}/index.html`);
      await panel.click('#p-form button[type=submit]');
      const s2 = await until(async () => {
        const x = await sw<{ projects: { id: string; name: string }[] }>(e, 'settings');
        return x.projects.length === 2 ? x : null;
      }, 3000);
      const mine = s2?.projects.find((p) => p.name === '인덱스 화면');
      check('새 프로젝트 — 패널에서 만든다', !!mine);
      if (!mine) return;
      await page.goto(SITE + 'index.html', { waitUntil: 'load' });
      await wait(1200);
      await until(() => state(e, id), 5000);
      check('패널 — 이 페이지가 어느 프로젝트로 가는지 보인다', !!(await until(() => panel.evaluate(() => document.getElementById('p-info')!.textContent!.includes('인덱스 화면')), 4000)), (await panel.textContent('#p-info')) ?? '');
      const t2 = (await target(page)) ?? t;
      await pick(t2.x, t2.y);
      await page.keyboard.type('인덱스 Comment');
      await page.keyboard.press('Control+Enter');
      const idxPage = origin + '/index.html';
      const b = await until(async () => (await sw<Saved[]>(e, 'list', idxPage))[0], 5000);
      check('주소 규칙 — 그 페이지의 Comment 는 새 프로젝트로', b?.project === mine.id, b?.project);
      await page.keyboard.press('Escape');

      // 자유 노트 — 이 페이지
      await panel.fill('#note', '인덱스 화면 정리\n- 표 머리 줄 높이');
      await panel.press('#note', 'Tab');
      const note = await until(async () => sw<{ body: string } | undefined>(e, 'note', idxPage), 3000);
      check('자유 노트 — 페이지마다 저장', note?.body.startsWith('인덱스 화면 정리') === true, note?.body);

      // 옮기기 — 사이트 프로젝트의 첫 Comment 를 카드에서 새 프로젝트로
      await panel.selectOption('#project', auto.id);
      await panel.click('.tab[data-view="project"]');
      await until(() => panel.$(card), 3000);
      await panel.selectOption(`${card} select.move`, mine.id);
      const moved = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === a.id && c.project === mine.id), 3000);
      check('카드에서 프로젝트 옮기기 — 손으로 넣은 것으로', !!moved?.manual);

      // 프로젝트 전체 보기 — 페이지마다 묶여 보인다
      await panel.selectOption('#project', mine.id);
      const heads = await until(async () => {
        const n = await panel.$$eval('.group-head', (x) => x.length);
        return n === 2 ? n : null;
      }, 3000);
      check('프로젝트 보기 — 페이지 둘(옮긴 것 · 규칙으로 든 것)', heads === 2, String(heads));

      // 내보내기 — 이 프로젝트 하나 = 테라리움 파일 하나
      const [dl] = await Promise.all([panel.waitForEvent('download', { timeout: 15000 }), panel.click('#p-export')]);
      const file = join(tempDir('extexp'), dl.suggestedFilename());
      await dl.saveAs(file);
      check('내보낸 파일 이름 = 프로젝트 이름', dl.suggestedFilename() === '인덱스 화면.terr.html', dl.suggestedFilename());
      const { doc, blobs } = parseManna(readFileSync(file, 'utf8'));
      const anns = doc.screens.flatMap((x) => x.annotations);
      check('내보낸 문서 — 화면 둘(URL 화면) · Comment 둘 · 노트', doc.meta.title === '인덱스 화면' && doc.screens.length === 2 && doc.screens.every((x) => x.versions[0].source?.mode === 'site') && anns.length === 2 && doc.screens.some((x) => x.notes.startsWith('인덱스 화면 정리')), JSON.stringify(doc.screens.map((x) => [x.title, x.annotations.length, x.notes.slice(0, 6)])));
      check('내보낸 문서 — 달 때 찍은 화면이 들어 있다 · 확장 전용 필드는 빠진다', anns.every((x) => x.shot && blobs.has(x.shot.sha)) && anns.every((x) => !('project' in x) && !('page' in x)), String(blobs.size));
      // 확장 없는 크롬으로 열면 — 프로그램 문서와 같이 캡처 모음으로 보인다
      const { page: viewer, errors } = await openDoc(file, '받는사람', false);
      const items = await until(async () => {
        const n = (await viewer.$$('.gallery .gal-item')).length;
        return n ? n : null;
      }, 10000);
      check('확장 없는 크롬에서 열린다 — 캡처 모음', !!items && errors.length === 0, `${items} · ${errors.join(' | ')}`);
      check('패널 오류 없음', panelErrors.length === 0, panelErrors.join(' | '));
    },
  },
];
