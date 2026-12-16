/* 크롬 확장 스모크 — 확장을 올린 크롬으로 테스트 사이트에서 (docs/EXTENSION_PLAN.md 0단계) */
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { parseManna } from '../../packages/core/src';
import type { Page } from 'playwright-core';
import { check, launchExt, onCleanup, openDoc, tempDir, until, wait, type ExtCtx, type Spec } from './lib';

/** 사이트 대신 — example/proto(OHT 모니터링: 캔버스 · 실시간 표 · 탭)를 로컬 http 로 띄운다.
 *  사내 사이트(KAIROS · semicon-xms)는 이 PC 에서 띄운 자동화 크롬이 열지 못하거나(ERR_BLOCKED_BY_CLIENT) 내려가 있을 때가 있어, 늘 되는 것으로 */
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };
/** spa — 없는 경로도 index.html 로 (경로만 바뀌는 사이트처럼) */
export function serve(dir: string, spa = false): Promise<{ url: string; server: Server }> {
  const root = resolve(dir);
  const server = createServer((req, res) => {
    const p = normalize(join(root, decodeURIComponent((req.url ?? '/').split('?')[0])));
    const f = p.startsWith(root) && existsSync(p) && statSync(p).isDirectory() ? join(p, 'index.html') : spa && p.startsWith(root) && !existsSync(p) ? join(root, 'index.html') : p;
    if (!f.startsWith(root) || !existsSync(f)) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[extname(f).toLowerCase()] ?? 'application/octet-stream' });
    createReadStream(f).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, server })));
}
const files = [/^packages\/core\/src\/types\.ts$/,/^apps\/extension\//, /^scripts\/build-extension\.ts$/, /^packages\/core\/src\/fingerprint\.ts$/, /^packages\/manna\/src\/stage\/record\.ts$/, /^tests\/smoke\/ext\.spec\.ts$/];

type State = { page: string; comments: number; markers: number; picker: boolean; rec: boolean; pop: boolean; fields: string[]; buttons: { text: string; x: number; y: number }[]; imgs: number };
type Saved = { id: string; title?: string; body: string; author: string; group?: string; history: unknown[]; anchor?: { fp: { tag: string }; region?: unknown }; shot?: { sha: string; w: number; h: number; box?: { x: number; y: number; w: number; h: number } }; clips?: { sha: string; ms: number; w: number; h: number }[]; images?: { sha: string; type: string; w: number; h: number; name?: string }[]; done?: { by: string; at: string } };

/** 서비스 워커에서 — 아이콘 · 단축키를 누를 수 없으므로 같은 함수를 직접 부른다 */
const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<T>;
const tabId = (e: ExtCtx, url: string) => e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, url);
const state = (e: ExtCtx, id: number) => e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [id] as const) as Promise<State | null>;

const PNG = resolve('tests/smoke/fixtures/spa/assets/icon.png');

/** 닫힌 shadow root 안의 파일 칸에 파일을 넣는다 — Playwright 는 닫힌 shadow 를 못 보므로 CDP 로 */
async function setShadowFile(e: ExtCtx, page: Page, path: string): Promise<boolean> {
  const cdp = await e.ctx.newCDPSession(page);
  const { root } = (await cdp.send('DOM.getDocument', { depth: -1, pierce: true })) as { root: Node };
  type Node = { nodeName: string; backendNodeId: number; attributes?: string[]; children?: Node[]; shadowRoots?: Node[] };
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

      // Alt+클릭 → 작성 창 (제목 · 본문) → Ctrl+Enter
      await page.mouse.move(t.x, t.y);
      await page.keyboard.down('Alt');
      await page.mouse.click(t.x, t.y);
      await page.keyboard.up('Alt');
      check('켠 사이트 — Alt+클릭은 사이트로 가지 않는다', (await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks)) === 0);
      check('작성 창이 뜬다', !!(await until(async () => (await state(e, id))?.pop, 5000)));
      const f1 = (await state(e, id))?.fields.join(',');
      check('작성 창 — 제목 · 본문만 (이름 칸 없음)', f1 === 'title,body', f1);
      await page.keyboard.type('확장 첫 Comment');
      await page.keyboard.press('Tab');
      await page.keyboard.type('wasd 를 쳐도 사이트로 가지 않는다');
      await page.keyboard.press('Control+Enter');
      const saved = await until(async () => (await sw<Saved[]>(e, 'list', origin + new URL(SITE).pathname))[0], 5000);
      check('저장 — 제목 · 본문, 이름은 비어 있다', saved?.title === '확장 첫 Comment' && saved.body.startsWith('wasd') && saved.author === '', JSON.stringify({ t: saved?.title, a: saved?.author }));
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
      check('영역 작성 창 — 제목 · 본문', f2 === 'title,body', f2);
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
    // 사이드 패널 — 지금 링크만 · 편집 · Esc · ＋ Comment(화면 전체) · 그룹(그룹 안에 그룹) · 옮기기 · 저장(버전 · 작성자 · 저장 · 다른 이름으로)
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
      const rootPage = origin + new URL(SITE).pathname;
      check('패널 — 지금 링크가 보인다(제목 · 주소)', !!(await until(() => panel.evaluate((p) => document.getElementById('l-path')!.textContent === p, `${host}/`), 5000)), (await panel.textContent('#l-path')) ?? '');
      const head = await panel.evaluate(() => [...document.querySelectorAll('header .btn')].map((b) => b.textContent!.trim() || b.getAttribute('aria-label')).join(','));
      check('패널 머리 — 피커 · 녹화 · 저장은 아이콘(글 없음)', head === '피커,녹화,저장' && !!(await panel.$('#pick svg')) && !!(await panel.$('#rec svg')), head);
      check('패널 — 사이트 줄 · 프로젝트 · 기본 이름이 없다', !(await panel.$('#site, #project, #user, #pin, .tabs')));

      // 테마 — 기본은 테라리움. 머리의 아이콘(글 없음)을 누르면 예전 색(plain), 다시 누르면 테라리움. 다시 열어도 기억한다
      const look = () => panel.evaluate(() => ({ t: document.documentElement.dataset.theme ?? '', bg: getComputedStyle(document.body).backgroundColor }));
      const stored = async () => (await e.sw.evaluate(() => chrome.storage.local.get('theme'))).theme as string | undefined;
      const first = await look();
      check('테마 — 처음은 테라리움(바탕 #EEF2EA)', first.t === 'terrarium' && first.bg === 'rgb(238, 242, 234)', JSON.stringify(first));
      check('테마 — 머리 오른쪽 두 색 동그라미(그 뒤는 설정 톱니), 글 없이 제목만', await panel.$eval('#theme', (b) => b.textContent!.trim() === '' && b.getAttribute('title') === '테마' && !!b.querySelector('.sw i') && b.nextElementSibling?.id === 'settings' && b.parentElement!.lastElementChild === b.nextElementSibling && b.previousElementSibling?.classList.contains('grow') === true && b.previousElementSibling.previousElementSibling?.classList.contains('save-wrap') === true));
      check('머리 — 앱 아이콘이 없다(크롬 패널 제목에 있다)', !(await panel.$('header img')));
      check('머리 — "테라리움" 글자가 없다(크롬 패널 제목과 겹친다)', !(await panel.$('header strong')) && !((await panel.textContent('header')) ?? '').includes('테라리움'));
      await panel.click('#theme');
      const plain = await look();
      check('테마 — 누르면 예전 색', plain.t === '' && plain.bg !== first.bg && (await stored()) === 'plain', JSON.stringify(plain));
      await panel.reload();
      await page.bringToFront();
      const kept = await until(async () => ((await look()).t === '' ? look() : null), 3000);
      check('테마 — 다시 열어도 기억한다', kept?.bg === plain.bg, JSON.stringify(kept));
      await until(() => panel.evaluate((p) => document.getElementById('l-path')!.textContent === p, `${host}/`), 5000);
      await panel.click('#theme');
      const back = await look();
      check('테마 — 다시 누르면 테라리움', back.t === 'terrarium' && back.bg === first.bg && (await stored()) === 'terrarium', JSON.stringify(back));

      const pick = async (x: number, y: number) => {
        await page.mouse.move(x, y);
        await page.keyboard.down('Alt');
        await page.mouse.click(x, y);
        await page.keyboard.up('Alt');
        return until(async () => (await state(e, id))?.pop, 5000);
      };
      await pick(t.x, t.y);
      await page.keyboard.type('첫 Comment');
      await page.keyboard.press('Tab');
      await page.keyboard.type('처음 쓴 글');
      await page.keyboard.press('Control+Enter');
      const a = await until(async () => (await sw<Saved[]>(e, 'list', rootPage))[0], 5000);
      check('저장 — 이름 없이', a?.author === '', a?.author);
      if (!a) return;

      // 페이지에서 편집 — 마커 창의 '편집' → 고쳐 저장, 고친 기록이 남는다
      await e.sw.evaluate(([tid, cid]) => chrome.tabs.sendMessage(tid, { t: 'select', id: cid }), [id, a.id] as const);
      const editBtn = await until(async () => (await state(e, id))?.buttons.find((b) => b.text === '편집'), 3000);
      check('페이지 창 — 편집 단추', !!editBtn);
      check('페이지 창 — 달 때 찍은 화면은 보이지 않는다(저장 · 내보내기에만)', !!a.shot?.sha && (await state(e, id))?.imgs === 0, String((await state(e, id))?.imgs));
      check('패널 카드 — 찍은 화면이 보이지 않는다', !(await panel.$(`.card[data-id="${a.id}"] .shot, .card[data-id="${a.id}"] img`)));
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
      const actsIcons = await panel.$$eval(`${card} .acts > *`, (x) => x.map((b) => `${b.className}:${(b as HTMLElement).getAttribute('aria-label')}:${b.textContent!.trim()}:${!!b.querySelector('svg')}`).join('|'));
      check('카드 줄 — 편집 · 답글 · 답글로 넣기 · 캡처 보기(찍은 화면이 있을 때) · Jira로 보내기 · 지우기는 아이콘(글 없음), 그룹은 폴더 단추', /^btn ico edit-ico:편집::true\|btn ico reply-ico:답글::true\|btn ico toreply-ico:답글로 넣기::true\|(btn ico shot-ico:캡처 보기::true\|)?btn grp-pick none:그룹 없음:그룹 없음:true\|btn ico jira:Jira로 보내기::true\|btn ico del-ico:지우기::true$/.test(actsIcons) && !(await panel.$(`${card} select`)), actsIcons);
      await panel.click(`${card} .edit-ico`);
      await panel.fill(`${card} textarea`, '패널에서 고친 글');
      await panel.click(`${card} button:has-text("저장")`);
      const a3 = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.body === '패널에서 고친 글'), 4000);
      check('패널에서 편집 — 본문이 바뀌고 기록이 쌓인다', !!a3 && a3.history.length === 2, JSON.stringify(a3?.history.length));
      check('패널 카드에 고친 글이 보인다', !!(await until(() => panel.$(`${card} .body:has-text("패널에서 고친 글")`), 3000)));

      // Esc 한 번 — 패널에서 켠 피커를 패널에서도, 페이지에서도 한 번에 끈다
      await panel.click('#pick');
      check('패널 피커 단추 — 피커가 켜진다', !!(await until(async () => (await state(e, id))?.picker, 3000)), `${await panel.textContent('#msg')} · ${JSON.stringify(await state(e, id))} · ${await panel.evaluate(() => JSON.stringify({ t: document.activeElement?.id, vis: document.visibilityState }))}`);
      // 켜진 채로 남는다 — 이미 켠 사이트에서 누르면 content script 를 다시 넣지 않는다(다시 넣으면 앞의 것을 거두며 방금 켠 피커가 꺼졌다)
      await wait(1200);
      check('패널 피커 단추 — 켜진 채로 남는다(다시 넣어 꺼지지 않음)', (await state(e, id))?.picker === true && (await page.evaluate(() => document.querySelectorAll('terrarium-ext').length)) === 1, `${await panel.textContent('#msg')} · ${JSON.stringify(await state(e, id))}`);
      await panel.keyboard.press('Escape');
      check('패널에서 Esc 한 번 — 피커가 꺼진다', !!(await until(async () => (await state(e, id))?.picker === false, 3000)));
      await panel.click('#pick');
      await until(async () => (await state(e, id))?.picker, 3000);
      await page.keyboard.press('Escape');
      check('페이지에서 Esc 한 번 — 피커가 꺼진다', (await state(e, id))?.picker === false);

      // ＋ Comment — 피커 없이 화면 전체에. 화면을 찍지 않는다(비어 있는 Comment), 마커는 없다
      await panel.click('#c-add');
      await panel.press('#c-title', 'Escape');
      check('＋ Comment — Esc 로 닫힌다', await panel.$eval('#c-form', (f) => (f as HTMLElement).hidden));
      await panel.click('#c-add');
      await panel.fill('#c-title', '화면 전체');
      await panel.fill('#c-body', '전체 배치 지적');
      // 이미지 — ＋ Comment 창의 '이미지' 로 파일을 붙인다
      await panel.setInputFiles('#c-form input[type=file]', PNG);
      check('＋ Comment — 붙인 이미지가 썸네일로', !!(await until(() => panel.$('#c-form .terr-att-thumb img'), 5000)));
      await panel.press('#c-body', 'Control+Enter');
      const whole = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.title === '화면 전체'), 5000);
      check('＋ Comment — 대상 없이 저장 · 화면을 찍지 않는다', !!whole && !whole.anchor && !whole.shot && whole.author === '', JSON.stringify(whole?.shot));
      check('＋ Comment — 카드에 찍은 화면이 없다', !(await panel.$(`.card[data-id="${whole?.id}"] .shot`)));
      check('＋ Comment — 대상 없이 저장 · 카드에 따로 붙는 표시 없음', !whole?.anchor && !!(await until(() => panel.$(`.card[data-id="${whole?.id}"]`), 3000)) && !(await panel.$(`.card[data-id="${whole?.id}"] .tag`)));
      check('＋ Comment — 이미지가 저장된다', whole?.images?.length === 1 && whole.images[0].type === 'image/png' && whole.images[0].w > 0, JSON.stringify(whole?.images));
      const wcard = `.card[data-id="${whole?.id}"]`;
      check('패널 카드에 이미지가 보인다', !!(await until(() => panel.$eval(`${wcard} .terr-att-view img`, (i) => (i as HTMLImageElement).naturalWidth > 0).catch(() => false), 5000)));

      // 페이지 창에서 편집 — 이미지를 하나 더 (content script → service worker 로 저장)
      if (whole) {
        await page.bringToFront();
        await e.sw.evaluate(([tid, cid]) => chrome.tabs.sendMessage(tid, { t: 'select', id: cid }), [id, whole.id] as const);
        const eb = await until(async () => (await state(e, id))?.buttons.find((b) => b.text === '편집'), 3000);
        if (eb) await page.mouse.click(eb.x, eb.y);
        await until(async () => (await state(e, id))?.buttons.some((b) => b.text === '이미지'), 3000);
        const SVG = join(tempDir('extimg'), 'dot.svg');
        writeFileSync(SVG, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#3F7D2B"/></svg>');
        check('페이지 편집 창 — 파일 칸이 있다', await setShadowFile(e, page, SVG));
        // 썸네일이 둘(× 단추 둘)이 되면 저장
        await until(async () => ((await state(e, id))?.buttons.filter((b) => b.text === '×').length ?? 0) >= 3, 5000);
        const sv = (await state(e, id))?.buttons.find((b) => b.text === '저장');
        if (sv) await page.mouse.click(sv.x, sv.y);
        const w2 = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === whole.id && c.images?.length === 2), 5000);
        check('페이지에서 이미지 추가 — 둘이 되고 기록이 남는다', !!w2 && w2.images![1].type === 'image/svg+xml' && w2.history.length === 1, JSON.stringify(w2?.images?.map((x) => x.type)));
        await page.keyboard.press('Escape');

        // 패널에서 편집 — 첫 이미지를 × 로 뺀다
        await panel.click(`${wcard} .edit-ico`);
        await panel.click(`${wcard} .terr-att-thumb .terr-att-x`);
        await panel.click(`${wcard} button:has-text("저장")`);
        const w3 = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === whole.id && c.images?.length === 1), 5000);
        check('패널에서 이미지 빼기 — 하나 남는다', !!w3 && w3.images![0].type === 'image/svg+xml' && w3.history.length === 2, JSON.stringify(w3?.images));
        whole.images = w3?.images;
      }
      await page.reload({ waitUntil: 'load' });
      const st = await until(async () => {
        const x = await state(e, id);
        return x && x.comments === 2 && x.markers >= 1 ? x : null;
      }, 8000);
      check('＋ Comment — 페이지에 마커는 없다', st?.markers === 1, JSON.stringify(st));

      // 영상 카드 — 그룹을 만들어도 video 요소를 다시 만들지 않는다 (다시 불러오며 돌지 않게)
      const vsha = 'f'.repeat(64);
      await e.sw.evaluate((sha) => (self as unknown as { __terr: { putBlob: (b: unknown) => Promise<void> } }).__terr.putBlob({ sha, type: 'video/webm', data: new Blob([new Uint8Array([26, 69, 223, 163])], { type: 'video/webm' }) }), vsha);
      const vc = await sw<Saved>(e, 'save', { url: SITE, page: rootPage, title: '녹화', body: '', clips: [{ id: 'clip1', sha: vsha, type: 'video/webm', ms: 1200, w: 320, h: 200, author: '', at: new Date().toISOString() }] });
      const vsel = `.card[data-id="${vc.id}"] video`;
      check('영상 카드 — video 가 보인다', !!(await until(() => panel.$(vsel), 5000)));
      await panel.evaluate((q) => ((window as unknown as { __v: Element | null }).__v = document.querySelector(q)), vsel);

      await panel.click('#g-add');
      await panel.fill('.name-in', '상태 표');
      await panel.press('.name-in', 'Enter');
      const g1 = await until(async () => (await sw<{ groups: { id: string; name: string; page: string; parent?: string }[] }>(e, 'settings')).groups.find((g) => g.name === '상태 표'), 3000);
      check('+ 그룹 — 이 사이트에 생긴다', !!g1 && g1.page === origin && !g1.parent, JSON.stringify(g1));
      if (!g1) return;
      await panel.click(`.group[data-id="${g1.id}"] .add`);
      await panel.fill('.name-in', '지적');
      await panel.press('.name-in', 'Enter');
      const g2 = await until(async () => (await sw<{ groups: { id: string; name: string; parent?: string }[] }>(e, 'settings')).groups.find((g) => g.name === '지적'), 3000);
      check('그룹 안에 그룹', g2?.parent === g1.id, JSON.stringify(g2));
      if (!g2) return;
      await until(() => panel.$(`.group[data-id="${g1.id}"] .group[data-id="${g2.id}"]`), 3000);
      check('그룹을 만들어도 같은 video 요소', await panel.evaluate((q) => { const v = document.querySelector(q); return !!v && v === (window as unknown as { __v: Element | null }).__v; }, vsel));
      await panel.evaluate((cid) => chrome.runtime.sendMessage({ t: 'remove', id: cid }), vc.id);
      await until(async () => !(await panel.$(vsel)), 3000);

      // 옮기기 — 카드의 그룹 단추(폴더 + 이름)를 누르면 메뉴: 그룹 없음 · 그룹 나무(들여쓰기) · 새 그룹
      const gp = `${card} .grp-pick`;
      const menuItems = () => panel.$$eval('.gmenu .gm-i', (x) => x.map((b) => `${b.textContent!.trim()}${b.classList.contains('on') ? '*' : ''}@${parseInt((b as HTMLElement).style.paddingLeft)}`).join('|'));
      await panel.click(gp);
      const opened = await until(() => panel.$('.gmenu'), 2000);
      const items0 = opened ? await menuItems() : '';
      check('그룹 메뉴 — 열린다 · 그룹 없음(지금) · 상태 표 · 그 안의 지적(들여쓰기) · 새 그룹', items0 === '—그룹 없음*@8|상태 표@8|지적@22|+새 그룹@8' && (await panel.getAttribute(gp, 'aria-expanded')) === 'true', items0);
      const box = await panel.evaluate((q) => {
        const m = document.querySelector('.gmenu')!.getBoundingClientRect();
        const b = document.querySelector(q)!.getBoundingClientRect();
        return { inView: m.top >= 0 && m.bottom <= innerHeight && m.left >= 0 && m.right <= document.documentElement.clientWidth, below: m.top >= b.bottom, above: m.bottom <= b.top, top: m.top, b: b.bottom, fixed: getComputedStyle(document.querySelector('.gmenu')!).position, parent: document.querySelector('.gmenu')!.parentElement!.tagName };
      }, gp);
      check('그룹 메뉴 — 단추 아래(자리가 없으면 위)에 · 화면 안 · body 에 붙은 fixed', box.inView && (box.below || box.above) && box.fixed === 'fixed' && box.parent === 'BODY', JSON.stringify(box));
      await panel.keyboard.press('Escape');
      check('그룹 메뉴 — Esc 로 닫힌다', !!(await until(async () => !(await panel.$('.gmenu')), 2000)) && (await panel.getAttribute(gp, 'aria-expanded')) === 'false');
      await panel.click(gp);
      await until(() => panel.$('.gmenu'), 2000);
      await panel.click('#l-title');
      check('그룹 메뉴 — 밖을 누르면 닫힌다', !!(await until(async () => !(await panel.$('.gmenu')), 2000)));
      await panel.click(gp);
      await panel.click('.gmenu .gm-i:has-text("지적")');
      const moved = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === a.id && c.group === g2.id), 3000);
      check('그룹 메뉴 — 하위 그룹으로 옮긴다', !!moved);
      check('옮긴 카드가 하위 그룹 안에 보인다 · 단추는 마지막 이름 · 제목은 전체 경로', !!(await until(() => panel.$(`.group[data-id="${g2.id}"] ${card}`), 3000)) && (await panel.textContent(`${card} .grp-pick .gp-n`)) === '지적' && (await panel.getAttribute(gp, 'title')) === '그룹: 상태 표 › 지적', `${await panel.textContent(`${card} .grp-pick`)} · ${await panel.getAttribute(gp, 'title')}`);
      await panel.click(gp);
      const items1 = (await until(() => panel.$('.gmenu'), 2000)) ? await menuItems() : '';
      check('그룹 메뉴 — 지금 그룹이 밝게 · ✓', items1 === '—그룹 없음@8|상태 표@8|지적*@22|+새 그룹@8' && !!(await panel.$('.gmenu .gm-i.on .gm-chk')), items1);
      await panel.click('.gmenu .gm-i.none');
      const out0 = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === a.id && !c.group), 3000);
      check('그룹 메뉴 — 그룹 없음으로 꺼낸다', !!out0 && !!(await until(() => panel.$(`#list > ${card} .grp-pick.none`), 3000)));
      // + 새 그룹 — 맨 위 이름 칸에 넣으면 그 그룹이 생기고 카드가 그리로
      await panel.click(gp);
      await panel.click('.gmenu .gm-new');
      await until(() => panel.$('.name-in'), 2000);
      await panel.fill('.name-in', '메뉴로 만든 그룹');
      await panel.press('.name-in', 'Enter');
      const gNew = await until(async () => (await sw<{ groups: { id: string; name: string }[] }>(e, 'settings')).groups.find((g) => g.name === '메뉴로 만든 그룹'), 3000);
      const in3 = gNew && (await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === a.id && c.group === gNew.id), 3000));
      check('그룹 메뉴 — + 새 그룹: 만들고 그리로 옮긴다', !!in3, JSON.stringify(gNew));
      if (gNew) {
        await panel.evaluate((gid) => chrome.runtime.sendMessage({ t: 'removeGroup', id: gid }), gNew.id);
        await until(async () => !(await panel.$(`.group[data-id="${gNew.id}"]`)), 3000);
      }
      // 아래 자리가 없으면 위로 — 패널을 낮게 줄이고 맨 아래 카드의 메뉴를 연다
      {
        const vp = panel.viewportSize();
        await panel.setViewportSize({ width: 360, height: 260 });
        const last = await panel.evaluate(() => { const b = [...document.querySelectorAll('.grp-pick')].pop() as HTMLElement; b.scrollIntoView({ block: 'end' }); return (b.closest('.card') as HTMLElement).dataset.id; });
        await panel.click(`.card[data-id="${last}"] .grp-pick`);
        const up = await until(() => panel.evaluate((q) => {
          const m = document.querySelector('.gmenu')?.getBoundingClientRect();
          const b = document.querySelector(q)!.getBoundingClientRect();
          return m && m.bottom <= b.top + 1 && m.top >= 0 ? { m: m.top, b: b.top } : null;
        }, `.card[data-id="${last}"] .grp-pick`), 2000);
        check('그룹 메뉴 — 아래 자리가 없으면 위로 연다', !!up, JSON.stringify(up));
        await panel.keyboard.press('Escape');
        if (vp) await panel.setViewportSize(vp);
      }
      await panel.click(gp);
      await panel.click('.gmenu .gm-i:has-text("지적")');
      await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === a.id && c.group === g2.id), 3000);
      check('다시 하위 그룹으로', !!(await until(() => panel.$(`.group[data-id="${g2.id}"] ${card}`), 3000)));

      // 끌어 놓기 — 카드를 그룹 머리에 놓으면 그 그룹으로, 카드 위에 놓으면 보이는 차례만 바뀐다(번호는 그대로)
      if (whole) {
        const wc = `.card[data-id="${whole.id}"]`;
        const grip = { x: 4, y: 4 };
        await panel.dragAndDrop(wc, `.group[data-id="${g1.id}"] > .group-head`, { sourcePosition: grip });
        const d1 = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === whole.id && c.group === g1.id), 3000);
        check('끌어 놓기 — 그룹 머리에 놓으면 그 그룹으로', !!d1 && !!(await until(() => panel.$(`.group[data-id="${g1.id}"] > .group-body > ${wc}`), 3000)));
        await panel.dragAndDrop(wc, `.group[data-id="${g2.id}"] > .group-head`, { sourcePosition: grip });
        await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === whole.id && c.group === g2.id), 3000);
        const seen = () => panel.evaluate((q) => [...document.querySelectorAll(q)].map((c) => `${(c as HTMLElement).dataset.id}:${c.querySelector('.no')?.textContent}`), `.group[data-id="${g2.id}"] > .group-body > .card`);
        const before = await until(async () => { const v = await seen(); return v.length === 2 ? v : null; }, 3000);
        check('하위 그룹 끝에 붙는다', before?.[1]?.startsWith(whole.id) === true, JSON.stringify(before));
        await panel.dragAndDrop(wc, card, { sourcePosition: grip, targetPosition: { x: 10, y: 3 } });
        const after = await until(async () => { const v = await seen(); return v[0]?.startsWith(whole.id) ? v : null; }, 3000);
        check('끌어 놓기 — 카드 위에 놓으면 보이는 차례가 바뀐다 · 번호는 그대로', !!after && !!before && after[0] === before[1] && after[1] === before[0], JSON.stringify(after));
        await panel.reload();
        await page.bringToFront();
        const kept = await until(async () => { const v = await seen().catch(() => []); return v.length === 2 ? v : null; }, 5000);
        check('보이는 차례 — 다시 열어도 기억한다', JSON.stringify(kept) === JSON.stringify(after), JSON.stringify(kept));
      }
      // 완료 — 체크하면 숨긴다(번호는 그대로, 마커도 숨김). 완료 보기면 흐리게 보인다. 페이지 창에서 풀 수 있다
      {
        const no = await panel.textContent(`${card} .no`);
        const marks0 = (await state(e, id))?.markers ?? -1;
        await panel.click(`${card} .done-check`);
        const dn = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === a.id && !!c.done), 3000);
        check('완료 — 저장 · 기록', !!dn && (dn.history as { field: string }[]).some((h) => h.field === 'done'), JSON.stringify(dn?.done));
        check('완료 — 카드가 숨는다 · 완료 보기가 생긴다', !!(await until(async () => !(await panel.$(card)) && !!(await panel.$('#done-toggle:not([hidden])')), 3000)));
        check('완료 — 페이지 마커도 숨는다', !!(await until(async () => ((await state(e, id))?.markers ?? 9) === marks0 - 1, 3000)), `${marks0} → ${(await state(e, id))?.markers}`);
        await panel.click('#done-toggle');
        check('완료 보기 — 흐리게 · 번호 그대로', !!(await until(() => panel.$(`${card}.is-done`), 3000)) && (await panel.textContent(`${card} .no`)) === no, `${no}`);
        check('완료 보기 — 마커도 다시(흐리게)', !!(await until(async () => ((await state(e, id))?.markers ?? -1) === marks0, 3000)));
        await e.sw.evaluate(([tid, cid]) => chrome.tabs.sendMessage(tid, { t: 'select', id: cid }), [id, a.id] as const);
        const ck = await until(async () => (await state(e, id))?.buttons.find((b) => b.text === '완료'), 3000);
        if (ck) await page.mouse.click(ck.x, ck.y);
        const undone = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === a.id && !c.done), 3000);
        check('페이지 창에서 완료 풀기', !!ck && !!undone);
        check('풀면 카드가 그대로 · 완료 보기는 숨는다', !!(await until(async () => !!(await panel.$(`${card}:not(.is-done)`)) && !!(await panel.$('#done-toggle[hidden]')), 3000)));
        await page.keyboard.press('Escape');
        await page.bringToFront();
      }
      await panel.click(`.group[data-id="${g1.id}"] > .group-head .name`);
      check('그룹 접기', !!(await until(() => panel.$(`.group.is-closed[data-id="${g1.id}"]`), 3000)));
      await panel.click(`.group[data-id="${g1.id}"] > .group-head .name`);
      // 그룹 머리 — ▾ 글자 대신 연초록 칸 안의 쉐브론. 칸을 눌러도 접고 편다 (aria-expanded · 접기/펴기)
      {
        const gt = `.group[data-id="${g1.id}"] > .group-head > .tagb.sq`;
        const gInfo = () => panel.$eval(gt, (b) => `${b.getAttribute('aria-expanded')}:${(b as HTMLElement).title}:${!!b.querySelector('svg.chev')}:${b.closest('.group')!.classList.contains('is-closed')}`);
        // 바로 앞 .name 두 번 누르기가 더블클릭(이름 바꾸기)으로 읽히면 접힌 채 남는다 — 펴 둔 상태에서 시작
        await panel.waitForTimeout(600);
        if ((await gInfo().catch(() => '')).endsWith(':true')) await panel.click(gt);
        const g0 = await until(async () => { const v = (await panel.$(gt)) ? await gInfo() : null; return v?.endsWith(':false') ? v : null; }, 3000);
        check('그룹 머리 — 쉐브론 칸(글자 ▾ 없음)', g0 === 'true:접기:true:false' && !(await panel.$('.group-head .caret')) && !(await panel.evaluate(() => [...document.querySelectorAll('.group-head')].some((h) => /[▾▸]/.test(h.textContent ?? '')))), `${g0}`);
        await panel.click(gt);
        check('그룹 쉐브론 — 누르면 접힌다', !!(await until(async () => (await gInfo()) === 'false:펴기:true:true', 3000)), await gInfo());
        await panel.click(gt);
        check('그룹 쉐브론 — 다시 누르면 펴진다', !!(await until(async () => (await gInfo()) === 'true:접기:true:false', 3000)), await gInfo());
      }

      // 접기 — 카드 하나, 메모 칸, 모두 접기 · 펴기. 링크마다 기억한다
      const wsel = `.card[data-id="${whole?.id}"]`;
      // 카드 머리 — [쉐브론 + 번호 태그] 제목 … 완료 체크(오른쪽 끝). 따로 있던 접기 단추 · 번호 원은 없다
      const headInfo = () => panel.$eval(`${wsel} > .card-head`, (h) => {
        const kids = [...h.children].map((k) => k.className.split(' ')[0]);
        const t = h.querySelector('.tagb')!;
        const ck = h.querySelector('.done-check')!.getBoundingClientRect();
        const hr = h.getBoundingClientRect();
        return { kids: kids.join(','), exp: t.getAttribute('aria-expanded'), title: (t as HTMLElement).title, no: t.querySelector('.no')?.textContent, chev: !!t.querySelector('svg.chev'), right: Math.round(hr.right - ck.right), old: !!h.querySelector('.fold') };
      });
      const h0 = await headInfo();
      check('카드 머리 — 번호 태그(쉐브론 + 번호) · 제목 · 완료 체크는 오른쪽 끝', h0.kids === 'tagb,title,grow,btn' && h0.exp === 'true' && h0.title === '접기' && !!h0.no && h0.chev && h0.right <= 1 && !h0.old, JSON.stringify(h0));
      await panel.click(`${wsel} .tagb`);
      check('카드 접기 — 번호 태그를 누르면 한 줄(제목만)', !!(await until(() => panel.$(`${wsel}.is-folded`), 3000)) && !(await panel.$(`${wsel} .acts`)) && (await panel.textContent(`${wsel} .title`)) === '화면 전체');
      const h1 = await headInfo();
      check('접힌 태그 — aria-expanded=false · 펴기 · 번호 그대로', h1.exp === 'false' && h1.title === '펴기' && h1.no === h0.no && (await panel.$(`${wsel} .tagb.is-shut`)) !== null, JSON.stringify(h1));
      check('접은 것 — 사이트에 저장된다', !!(await until(async () => Object.values(((await e.sw.evaluate(() => chrome.storage.local.get('folded'))).folded ?? {}) as Record<string, string[]>).flat().includes(whole!.id), 3000)));
      await panel.click(`${wsel} .tagb`);
      check('카드 펴기 — 번호 태그를 다시 누르면', !!(await until(() => panel.$(`${wsel}:not(.is-folded) .acts`), 3000)));
      // 머리 줄의 나머지(제목)를 누르면 지금처럼 페이지에서 그 Comment 를 연다 — 접히지 않는다
      await panel.click(`${wsel} > .card-head .title`);
      check('카드 머리(제목) 누르기 — 페이지에서 그 Comment 를 연다 · 접지 않는다', !!(await until(async () => (await state(e, id))?.pop, 3000)) && !(await panel.$(`${wsel}.is-folded`)));
      await page.keyboard.press('Escape');
      await page.bringToFront();
      await panel.click('.memo-add');
      await until(() => panel.$('.memo-editor'), 3000);
      await panel.click('.memo-fold');
      check('메모 접기 — 탭 줄만', !!(await until(() => panel.$('.memo.is-folded'), 3000)) && !(await panel.$('.memo-editor')) && !!(await panel.$('.memo-tab')));
      await panel.click('.memo-fold');
      check('메모 펴기', !!(await until(() => panel.$('.memo:not(.is-folded) .memo-editor'), 3000)));
      await panel.click('#fold-all');
      const allFolded = () => panel.evaluate(() => [...document.querySelectorAll('.card')].every((c) => c.classList.contains('is-folded')) && !!document.querySelector('.memo.is-folded'));
      check('모두 접기 — 카드 · 메모', !!(await until(allFolded, 3000)));
      await panel.reload();
      await page.bringToFront();
      check('접은 것 — 다시 열어도 기억한다', !!(await until(async () => (await panel.$$('.card')).length > 0 && (await allFolded()), 5000)));
      await panel.click('#fold-all');
      check('모두 펴기', !!(await until(() => panel.evaluate(() => [...document.querySelectorAll('.card')].every((c) => !c.classList.contains('is-folded')) && !document.querySelector('.memo.is-folded')), 3000)));

      // 그룹 끌기 — 가운데에 놓으면 그 안으로, 위 · 아래 가장자리면 차례만, 그룹 줄에 놓으면 맨 위로 꺼낸다. 제 안으로는 못 간다
      await panel.click('#g-add');
      await panel.fill('.name-in', '보류');
      await panel.press('.name-in', 'Enter');
      type G = { id: string; name: string; page: string; parent?: string };
      const gs = async () => (await sw<{ groups: G[] }>(e, 'settings')).groups.filter((g) => new URL(g.page).origin === origin);
      const g3 = await until(async () => (await gs()).find((g) => g.name === '보류'), 3000);
      check('그룹 하나 더 — 맨 위에', !!g3 && !g3.parent);
      if (g3) {
        const head = (gid: string) => `.group[data-id="${gid}"] > .group-head`;
        const grip = { x: 4, y: 4 };
        const mid = async (gid: string) => ({ x: 40, y: (await (await panel.$(head(gid)))!.boundingBox())!.height / 2 });
        const top = () => panel.evaluate(() => [...document.querySelectorAll('#list > .group')].map((g) => (g as HTMLElement).dataset.id));
        await panel.dragAndDrop(head(g3.id), head(g2.id), { sourcePosition: grip, targetPosition: await mid(g2.id) });
        check('그룹 끌기 — 가운데에 놓으면 그 안으로', !!(await until(async () => (await gs()).find((g) => g.id === g3.id)?.parent === g2.id, 3000)));
        await until(() => panel.$(`.group[data-id="${g2.id}"] .group[data-id="${g3.id}"]`), 3000);
        await panel.dragAndDrop(head(g1.id), head(g3.id), { sourcePosition: grip, targetPosition: await mid(g3.id) });
        await panel.waitForTimeout(500);
        check('그룹 끌기 — 제 안(하위)으로는 못 간다', !(await gs()).find((g) => g.id === g1.id)?.parent);
        await panel.dragAndDrop(head(g3.id), '#g-add', { sourcePosition: grip });
        check('그룹 끌기 — 그룹 줄에 놓으면 맨 위 끝으로 꺼낸다', !!(await until(async () => { const g = (await gs()).find((x) => x.id === g3.id); return !!g && !g.parent && JSON.stringify(await top()) === JSON.stringify([g1.id, g3.id]); }, 3000)), JSON.stringify(await top()));
        await panel.dragAndDrop(head(g3.id), head(g1.id), { sourcePosition: grip, targetPosition: { x: 40, y: 1 } });
        check('그룹 끌기 — 위 가장자리에 놓으면 그 앞으로(차례)', !!(await until(async () => JSON.stringify(await top()) === JSON.stringify([g3.id, g1.id]), 3000)), JSON.stringify(await top()));
        await panel.reload();
        await page.bringToFront();
        check('그룹 차례 — 다시 열어도 기억한다', !!(await until(async () => JSON.stringify(await top().catch(() => [])) === JSON.stringify([g3.id, g1.id]), 5000)));
      }

      // 섞인 차례 — 담는 곳마다 카드와 그룹이 한 줄. 그룹을 Comment 아래로, Comment 를 그룹 사이 · 그룹 안으로. 번호는 그대로
      if (g3) {
        const c1 = await sw<Saved>(e, 'save', { url: SITE, page: rootPage, title: '섞기1', body: '' });
        const c2 = await sw<Saved>(e, 'save', { url: SITE, page: rootPage, title: '섞기2', body: '' });
        const cs = (cid: string) => `.card[data-id="${cid}"]`;
        const hs = (gid: string) => `.group[data-id="${gid}"] > .group-head`;
        await until(() => panel.$(cs(c2.id)), 3000);
        const seqOf = (sel: string) => panel.evaluate((q) => [...document.querySelectorAll(q)].map((x) => (x.classList.contains('group') ? 'g:' : 'c:') + (x as HTMLElement).dataset.id), sel);
        const rootSeq = () => seqOf('#list > .group, #list > .card');
        const inG1 = () => seqOf(`.group[data-id="${g1.id}"] > .group-body > .group, .group[data-id="${g1.id}"] > .group-body > .card`);
        const nums = () => panel.evaluate(() => [...document.querySelectorAll('.card')].map((c) => `${(c as HTMLElement).dataset.id}:${c.querySelector('.no')?.textContent}`).sort().join('|'));
        const n0 = await nums();
        const grip = { x: 4, y: 4 };
        const hOf = async (q: string) => (await (await panel.$(q))!.boundingBox())!.height;
        const next = (v: string[], a: string, b: string) => v.indexOf(a) >= 0 && v.indexOf(b) === v.indexOf(a) + 1;
        await panel.dragAndDrop(hs(g3.id), cs(c2.id), { sourcePosition: grip, targetPosition: { x: 20, y: (await hOf(cs(c2.id))) / 2 + 3 } });
        check('섞기 — 그룹을 그룹 없는 Comment 아래로', !!(await until(async () => next(await rootSeq(), 'c:' + c2.id, 'g:' + g3.id), 3000)), JSON.stringify(await rootSeq()));
        await panel.dragAndDrop(cs(c1.id), hs(g1.id), { sourcePosition: grip, targetPosition: { x: 40, y: (await hOf(hs(g1.id))) - 2 } });
        check('섞기 — Comment 를 맨 위 그룹 사이(그룹 뒤)로', !!(await until(async () => next(await rootSeq(), 'g:' + g1.id, 'c:' + c1.id), 3000)), JSON.stringify(await rootSeq()));
        await panel.dragAndDrop(cs(c2.id), hs(g2.id), { sourcePosition: grip, targetPosition: { x: 40, y: 1 } });
        const c2in = await until(async () => (await sw<Saved[]>(e, 'list', rootPage)).find((c) => c.id === c2.id && c.group === g1.id), 3000);
        check('섞기 — 다른 그룹 안의 그룹 위로 (그 그룹에 든다)', !!c2in && !!(await until(async () => next(await inG1(), 'c:' + c2.id, 'g:' + g2.id), 3000)), JSON.stringify(await inG1()));
        await panel.dragAndDrop(cs(c1.id), hs(g1.id), { sourcePosition: grip, targetPosition: { x: 40, y: (await hOf(hs(g1.id))) / 2 } });
        await until(async () => (await inG1()).includes('c:' + c1.id), 3000);
        await panel.dragAndDrop(hs(g3.id), cs(c1.id), { sourcePosition: grip, targetPosition: { x: 20, y: 3 } });
        const g3in = await until(async () => (await sw<{ groups: { id: string; parent?: string }[] }>(e, 'settings')).groups.find((g) => g.id === g3.id && g.parent === g1.id), 3000);
        check('섞기 — 그룹을 그룹 안 카드 사이로', !!g3in && !!(await until(async () => next(await inG1(), 'g:' + g3.id, 'c:' + c1.id), 3000)), JSON.stringify(await inG1()));
        check('섞기 — 번호는 그대로', (await nums()) === n0, `${n0} → ${await nums()}`);
        const r0 = JSON.stringify(await rootSeq());
        const i0 = JSON.stringify(await inG1());
        await panel.reload();
        await page.bringToFront();
        check('섞인 차례 — 다시 열어도 기억한다', !!(await until(async () => JSON.stringify(await rootSeq().catch(() => [])) === r0 && JSON.stringify(await inG1().catch(() => [])) === i0, 5000)), `${r0} ${i0}`);
        // 예전 차례(링크 열쇠, 카드 차례만)는 그룹 먼저 · 카드는 그 차례로 옮겨 온다
        await e.sw.evaluate(async ([p, o, a, b]) => {
          const r = await chrome.storage.local.get('layout');
          const lay: Record<string, unknown> = { ...((r.layout as Record<string, unknown> | undefined) ?? {}) };
          delete lay[p];
          delete lay[o];
          await chrome.storage.local.set({ layout: lay, order: { [p]: [a, b] } });
        }, [rootPage, origin, c2.id, c1.id] as const);
        await panel.reload();
        await page.bringToFront();
        const mig = await until(async () => { const v = await inG1().catch(() => [] as string[]); return v.length >= 4 ? v : null; }, 5000);
        const firstC = mig ? mig.findIndex((x) => x.startsWith('c:')) : -1;
        check('예전 차례 — 그룹 먼저, 카드는 예전 차례', !!mig && mig.slice(0, firstC).every((x) => x.startsWith('g:')) && mig.slice(firstC).every((x) => x.startsWith('c:')) && mig.indexOf('c:' + c2.id) < mig.indexOf('c:' + c1.id), JSON.stringify(mig));
        for (const c of [c1, c2]) await panel.evaluate((cid) => chrome.runtime.sendMessage({ t: 'remove', id: cid }), c.id);
        await until(async () => !(await panel.$(cs(c1.id))) && !(await panel.$(cs(c2.id))), 3000);
      }

      // 다른 링크(같은 사이트) — 사이트의 것이 그대로 보이고, 다른 경로에 단 카드는 그 경로를 작게
      await page.goto(SITE + 'index.html', { waitUntil: 'load' });
      const other = await until(() => panel.evaluate((c) => document.getElementById('l-path')!.textContent!.endsWith('/') && !!document.querySelector(c) && document.querySelector(`${c} .card-path`)?.textContent === '/', card), 5000);
      check('다른 링크(같은 사이트) — 같은 목록, 카드에 단 경로', !!other);
      await page.goto(SITE, { waitUntil: 'load' });
      await until(() => panel.$(card), 5000);

      // 저장 — 지금 링크 하나 = 테라리움 파일 하나. 디스켓 단추 → 버전 · 작성자 · 저장(Ctrl+S) · 다른 이름으로 저장(Ctrl+Shift+S)
      // 메모 차례(탭을 끌어 바꾼 차례) = 노트 탭 차례 — 첫 메모가 첫 노트
      await e.sw.evaluate(async (o) => {
        const r = await chrome.storage.local.get('memos');
        const all = { ...((r.memos as Record<string, unknown[]> | undefined) ?? {}) };
        const at = new Date().toISOString();
        for (const k of Object.keys(all)) if (new URL(k).origin === o) delete all[k];
        all[o] = ['셋', '하나', '둘'].map((t, i) => ({ id: 'mm' + i, title: t, body: t + ' 본문', updatedAt: at }));
        await chrome.storage.local.set({ memos: all });
      }, origin);
      const title = (await page.title()).trim();
      // 파일 고르기(showSaveFilePicker)는 headless 로 누를 수 없다 — 패널의 OPFS 에 진짜 FileSystemFileHandle 을 만들어 돌려주는 가짜로.
      // 고른 횟수 · 옵션은 localStorage 에 (다시 열어도 센다). pickMode: cancel = 닫기, fail = 쓰기가 실패하는 핸들
      const STUB = `window.showSaveFilePicker = async (o) => {
        localStorage.setItem('picks', String(Number(localStorage.getItem('picks') || 0) + 1));
        localStorage.setItem('pickOpts', JSON.stringify(o));
        const mode = localStorage.getItem('pickMode') || '';
        if (mode === 'cancel') throw new DOMException('The user aborted a request.', 'AbortError');
        const h = await (await navigator.storage.getDirectory()).getFileHandle(o.suggestedName, { create: true });
        if (mode === 'fail') return { name: h.name, queryPermission: async () => 'granted', createWritable: async () => { throw new Error('디스크 가득'); } };
        return h;
      };`;
      await panel.addInitScript({ content: STUB });
      await panel.evaluate(STUB);
      const picks = () => panel.evaluate(() => Number(localStorage.getItem('picks') || 0));
      const pickOpts = () => panel.evaluate(() => JSON.parse(localStorage.getItem('pickOpts') || '{}') as { suggestedName?: string; types?: { accept: Record<string, string[]> }[] });
      const opfs = (n: string) => panel.evaluate(async (x) => (await (await (await navigator.storage.getDirectory()).getFileHandle(x)).getFile()).text(), n);
      const msg = async () => (await panel.textContent('#msg')) ?? '';
      /** 결과 줄을 비우고 저장한 뒤 새 결과 줄 */
      const saveBy = async (act: () => Promise<unknown>) => {
        await panel.evaluate(() => { document.getElementById('msg')!.textContent = ''; });
        await act();
        return (await until(async () => (await msg()) || null, 15000)) ?? '';
      };
      check('저장 단추 — 디스켓 아이콘 하나(제목 · 이름 "저장")', await panel.$eval('#save', (b) => b.textContent!.trim() === '' && b.getAttribute('title') === '저장' && b.getAttribute('aria-label') === '저장' && !!b.querySelector('svg')));
      await panel.click('#save');
      const menu = await panel.$$eval('#save-pop [role=menuitem]', (els) => els.map((x) => x.textContent!.replace(/\s+/g, '')).join('|'));
      check('저장 메뉴 — 저장 Ctrl+S · 다른 이름으로 저장 Ctrl+Shift+S · 버전 · 작성자', menu === '저장Ctrl+S|다른이름으로저장Ctrl+Shift+S' && !!(await panel.$('#save-pop #ex-ver')) && !!(await panel.$('#save-pop #ex-author')), menu);
      const authorBar = await panel.$eval('#ex-author', (x) => ({ lbl: x.closest('label')!.querySelector('.lbl')!.textContent, boxes: document.querySelectorAll('#save-pop input[type=checkbox]').length, on: !(x as HTMLInputElement).disabled, v: (x as HTMLInputElement).value }));
      check('저장 메뉴 — 작성자 칸(체크 상자 없음 · 처음엔 비어 있다)', authorBar.lbl === '작성자' && authorBar.boxes === 0 && authorBar.on && authorBar.v === '', JSON.stringify(authorBar));
      const lblX = await panel.$$eval('#save-pop .bar .field', (els) => els.map((x) => Math.round(x.getBoundingClientRect().left)));
      check('저장 메뉴 — 버전 · 작성자 칸의 왼쪽이 맞다', lblX.length === 2 && lblX[0] === lblX[1], JSON.stringify(lblX));
      const ver = await panel.inputValue('#ex-ver');
      check('저장 — 첫 버전 0.1 (프로그램 새 문서와 같다)', ver === '0.1', ver);
      // 고른 파일이 없으면 저장도 파일을 묻는다
      const f1 = `${title}_v0.1.terr.html`;
      const m1 = await saveBy(() => panel.click('#save-now'));
      const o1 = await pickOpts();
      check('저장 — 처음엔 파일을 묻는다(이름 = 제목_v버전, .terr.html)', (await picks()) === 1 && o1.suggestedName === f1 && JSON.stringify(o1.types?.[0]?.accept) === '{"text/html":[".terr.html"]}', JSON.stringify(o1));
      check('저장 결과 줄 — 저장한 파일 이름', m1.startsWith(`저장 — ${f1} · Comment 2`), m1);
      check('저장 — 메뉴가 닫힌다', await panel.$eval('#save-pop', (x) => (x as HTMLElement).hidden));
      const file = join(tempDir('extexp'), f1);
      writeFileSync(file, await opfs(f1));
      const { doc, blobs } = parseManna(readFileSync(file, 'utf8'));
      const anns = doc.screens.flatMap((x) => x.annotations);
      check('저장한 문서 — URL 화면 하나 · Comment 둘 · 버전 · 제목', doc.screens.length === 1 && doc.screens[0].versions[0].source?.mode === 'site' && anns.length === 2 && doc.meta.version === '0.1' && doc.meta.title === title, JSON.stringify({ s: doc.screens.length, n: anns.length, v: doc.meta.version, t: doc.meta.title }));
      const dg = doc.meta.groups ?? [];
      const sc = doc.screens[0];
      check('저장한 문서 — 메모 차례 = 노트 탭 차례', sc.notesTitle === '셋' && sc.notes === '셋 본문' && (sc.moreNotes ?? []).map((n) => n.title).join() === '하나,둘', JSON.stringify({ t: sc.notesTitle, more: sc.moreNotes?.map((n) => n.title) }));
      check('저장한 문서 — 그룹 · Comment 의 그룹', dg.length === 3 && anns.find((x) => x.id === a.id)?.group === g2.id && dg.some((g) => g.id === g2.id), JSON.stringify(dg));
      check('저장한 문서 — 그룹 차례 = 보이는 차례(위 그룹 다음 그 안)', !!g3 && dg.map((g) => g.id).join() === [g1.id, g2.id, g3.id].join() && dg[1]?.name === '상태 표 › 지적', JSON.stringify(dg.map((g) => g.name)));
      check('저장한 문서 — 화면 전체 Comment 는 대상 없이', anns.some((x) => x.title === '화면 전체' && !x.anchor));
      const wi = anns.find((x) => x.title === '화면 전체')?.images ?? [];
      check('저장한 문서 — 붙인 이미지와 그 파일이 들어 있다', wi.length === 1 && wi[0].sha === whole?.images?.[0]?.sha && blobs.has(wi[0].sha), JSON.stringify(wi));
      check('저장한 문서 — 고른 Comment 는 찍은 화면이 있고 화면 전체 Comment 는 없다 · 확장 전용 필드는 빠진다 · 이름 없음', anns.every((x) => (x.anchor ? !!x.shot && blobs.has(x.shot.sha) : !x.shot)) && anns.every((x) => !('page' in x) && !('url' in x) && x.author === ''), String(blobs.size));

      // 버전 · 작성자를 치고 — 저장은 고른 파일에 덮어쓴다(다시 묻지 않는다)
      await panel.click('#save');
      const ver2 = await panel.inputValue('#ex-ver');
      check('저장 — 버전 칸은 지난번 버전 그대로(저절로 올리지 않는다)', ver2 === '0.1', ver2);
      check('저장 메뉴 — 고른 파일 이름', (await panel.textContent('#save-file')) === f1 && !(await panel.$eval('#save-file', (x) => (x as HTMLElement).hidden)), (await panel.textContent('#save-file')) ?? '');
      await panel.fill('#ex-ver', 'v0.2');
      await panel.fill('#ex-author', '홍길동');
      const m2 = await saveBy(() => panel.click('#save-now'));
      const d2 = parseManna(await opfs(f1)).doc;
      const anns2 = d2.screens.flatMap((x) => x.annotations);
      check('저장 — 같은 파일에 덮어쓴다(다시 묻지 않는다)', (await picks()) === 1 && m2.startsWith(`저장 — ${f1}`), `${await picks()} · ${m2}`);
      check('저장 — 친 버전(앞의 v 뗌) · 작성자 = 쓴 사람이 빈 Comment · 변경 내역', d2.meta.version === '0.2' && anns2.length === 2 && anns2.every((x) => x.author === '홍길동') && d2.participants.some((p) => p.name === '홍길동') && d2.changelog.at(-1)?.author === '홍길동', JSON.stringify({ v: d2.meta.version, a: anns2.map((x) => x.author), c: d2.changelog.at(-1)?.author }));

      // 다른 이름으로 — 다시 묻는다, 이름은 지금 버전으로
      await panel.click('#save');
      const ver3 = await panel.inputValue('#ex-ver');
      const f3 = `${title}_v0.2.terr.html`;
      const m3 = await saveBy(() => panel.click('#save-as'));
      const o3 = await pickOpts();
      check('다른 이름으로 저장 — 다시 묻는다(제목_v0.2)', ver3 === '0.2' && (await picks()) === 2 && o3.suggestedName === f3 && m3.startsWith(`저장 — ${f3}`) && parseManna(await opfs(f3)).doc.meta.version === '0.2', `${ver3} · ${await picks()} · ${o3.suggestedName} · ${m3}`);
      // Ctrl+S — 메뉴를 열지 않아도, 마지막으로 고른 파일에
      const m4 = await saveBy(() => panel.keyboard.press('Control+s'));
      check('Ctrl+S — 메뉴 없이 고른 파일에 저장', (await picks()) === 2 && m4.startsWith(`저장 — ${f3}`), m4);
      // 패널을 다시 열어도 고른 파일을 기억한다 (IndexedDB terrarium-files)
      await panel.reload();
      await page.bringToFront();
      await until(() => panel.evaluate((p) => document.getElementById('l-path')!.textContent === p, `${host}/`), 5000);
      await panel.click('#save');
      const keptFile = (await until(async () => (await panel.textContent('#save-file')) || null, 3000)) ?? '';
      check('다시 열어도 — 작성자 칸은 친 값 그대로', (await panel.inputValue('#ex-author')) === '홍길동', await panel.inputValue('#ex-author'));
      const m5 = await saveBy(() => panel.click('#save-now'));
      check('다시 열어도 — 고른 파일을 기억해 다시 묻지 않는다', keptFile === f3 && (await picks()) === 2 && m5.startsWith(`저장 — ${f3}`), `${keptFile} · ${await picks()} · ${m5}`);

      // 고르기를 닫으면 — 조용히 (결과 줄 없음 · 내려받지 않음)
      let dlSeen = 0;
      panel.on('download', () => dlSeen++);
      await panel.evaluate(() => localStorage.setItem('pickMode', 'cancel'));
      await panel.click('#save');
      await panel.evaluate(() => { document.getElementById('msg')!.textContent = ''; });
      await panel.click('#save-as');
      await until(async () => (await picks()) === 3, 5000);
      await wait(800);
      check('다른 이름으로 — 고르기를 닫으면 조용히', (await msg()) === '' && dlSeen === 0 && (await picks()) === 3, `${await msg()} · ${dlSeen}`);
      // 파일에 쓰다 실패하면 — 내려받기로, 오류 줄과 함께. 그 파일은 잊는다
      await panel.evaluate(() => localStorage.setItem('pickMode', 'fail'));
      const [dl] = await Promise.all([panel.waitForEvent('download', { timeout: 15000 }), panel.click('#save-as')]);
      const m6 = (await until(async () => (await msg()) || null, 5000)) ?? '';
      check('쓰기 실패 — 내려받기로 · 오류 줄', dl.suggestedFilename() === f3 && m6.includes('파일에 쓰지 못했습니다 — 디스크 가득') && m6.includes(`내려받음 — ${f3}`) && (await panel.$eval('#msg', (x) => x.classList.contains('is-err'))), `${dl.suggestedFilename()} · ${m6}`);
      await panel.evaluate(() => localStorage.setItem('pickMode', ''));
      // 작성자를 비우면 — 넣지 않는다, 비운 것을 기억한다
      const m7 = await saveBy(async () => { await panel.click('#save'); await panel.fill('#ex-author', ''); await panel.click('#save-now'); });
      check('쓰기 실패한 파일은 잊는다 — 다음 저장은 다시 묻는다', (await picks()) === 5 && m7.startsWith(`저장 — ${f3}`), `${await picks()} · ${m7}`);
      const d7 = parseManna(await opfs(f3)).doc;
      const sig7 = await e.sw.evaluate(async () => (await chrome.storage.local.get('sig')).sig);
      check('작성자 비움 — 빈 Comment · 변경 내역에 넣지 않는다 · 비운 것을 기억', d7.screens.flatMap((x) => x.annotations).every((x) => x.author === '') && d7.changelog.at(-1)?.author === '' && sig7 === '', JSON.stringify({ a: d7.screens.flatMap((x) => x.annotations).map((x) => x.author), c: d7.changelog.at(-1)?.author, sig7 }));
      // 파일 고르기가 없는 크롬 — 내려받기 (오류 없이)
      await panel.evaluate(() => { (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = undefined; });
      await panel.evaluate(() => { document.getElementById('msg')!.textContent = ''; });
      const [dl2] = await Promise.all([panel.waitForEvent('download', { timeout: 15000 }), panel.keyboard.press('Control+s')]);
      const m8 = (await until(async () => (await msg()) || null, 5000)) ?? '';
      check('파일 고르기가 없으면 — 내려받기', dl2.suggestedFilename() === f3 && m8.startsWith(`내려받음 — ${f3}`) && !(await panel.$eval('#msg', (x) => x.classList.contains('is-err'))), `${dl2.suggestedFilename()} · ${m8}`);

      // 확장 없는 크롬으로 열면 — 프로그램 문서와 같이 캡처 모음으로 보인다
      const { page: viewer, errors } = await openDoc(file, '받는사람', false);
      const items = await until(async () => {
        const n = (await viewer.$$('.gallery .gal-item')).length;
        return n ? n : null;
      }, 10000);
      check('확장 없는 크롬에서 열린다 — 캡처 모음(화면 전체 Comment 도)', items === 2 && errors.length === 0, `${items} · ${errors.join(' | ')}`);
      check('패널 오류 없음', panelErrors.length === 0, panelErrors.join(' | '));
    },
  },
  {
    // 서비스 워커 오류 — chrome://extensions 의 '오류' 목록(developerPrivate)이 비어 있어야 한다.
    // 새 사이트를 켤 때 켜기와 permissions.onAdded 가 함께 syncScripts 를 불러 "Duplicate script ID" 가 났다
    name: 'ext-sw',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => server.close());
      const ext = await e.ctx.newPage();
      await ext.goto('chrome://extensions');
      await ext.evaluate(() => (chrome as unknown as { developerPrivate: { updateProfileConfiguration(c: object): Promise<void> } }).developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
      await wait(500);
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      const origin = new URL(SITE).origin;
      const id = await tabId(e, origin);
      const errs = (): Promise<string[]> =>
        ext.evaluate(async (i) => {
          const dp = (chrome as unknown as { developerPrivate: { getExtensionInfo(i: string): Promise<{ runtimeErrors?: { message: string }[] }> } }).developerPrivate;
          return ((await dp.getExtensionInfo(i)).runtimeErrors ?? []).map((x) => x.message);
        }, e.id);
      // 여러 사이트를 한꺼번에 켜고 끈다 (아이콘 · 메뉴 · onAdded 가 겹치는 것과 같다)
      const run = await e.sw.evaluate(async (o) => {
        const t = (self as unknown as { __terr: Record<string, (...a: unknown[]) => Promise<unknown>> }).__terr;
        const others = ['http://127.0.0.1:1', 'http://127.0.0.1:2'];
        const on = await Promise.allSettled([o, ...others].map((x) => t.enableSite!(x)));
        // content script(document_idle) 와 녹화 입력 표시(trace.js, document_start · 모든 프레임) — 둘 다 같은 사이트 목록
        const ids = ['terrarium-sites', 'terrarium-trace'];
        const [reg, tr] = await Promise.all(ids.map(async (id) => (await chrome.scripting.getRegisteredContentScripts({ ids: [id] })).flatMap((s) => s.matches ?? [])));
        const off = await Promise.allSettled(others.map((x) => t.disableSite!(x)));
        const [reg2, tr2] = await Promise.all(ids.map(async (id) => (await chrome.scripting.getRegisteredContentScripts({ ids: [id] })).flatMap((s) => s.matches ?? [])));
        const bad = [...on, ...off].filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason?.message ?? r));
        return { bad, reg, reg2, same: [...reg].sort().join() === [...tr].sort().join() && [...reg2].sort().join() === [...tr2].sort().join() };
      }, origin);
      check('한꺼번에 켜고 꺼도 오류 없음', run.bad.length === 0, run.bad.join(' | '));
      check('등록된 사이트가 마지막 상태와 같다', run.reg.length === 3 && run.reg2.length === 1 && run.reg2[0] === `${origin}/*`, `${run.reg.join(',')} → ${run.reg2.join(',')}`);
      check('녹화 입력 표시 등록도 같은 사이트', run.same, JSON.stringify(run));
      // 닫힌 탭에서 끄기 · 녹화 멈추기 — 배지 지우기가 "No tab with id" 로 깨지지 않는다
      const p2 = await e.ctx.newPage();
      await p2.goto(SITE, { waitUntil: 'load' });
      const gone = await e.sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '*' })).map((t) => t.id).pop(), SITE);
      await p2.close();
      const closed = await e.sw
        .evaluate(async ([o, t]) => {
          const x = (self as unknown as { __terr: Record<string, (...a: unknown[]) => Promise<unknown>> }).__terr;
          await x.disableSite!(o, t);
          await x.enableSite!(o);
          return 'ok';
        }, [origin, gone] as const)
        .catch((err: Error) => err.message);
      check('닫힌 탭에서 끄기 — 오류 없음', closed === 'ok', String(closed));
      // 메뉴 · 저장 · 녹화(허락 없는 탭 — 오류를 돌려줄 뿐 던지지 않는다)
      await e.sw.evaluate(() => (self as unknown as { __terrMenu: { refresh(): Promise<void> } }).__terrMenu.refresh());
      await sw(e, 'toggleRec', id);
      await wait(1200);
      await sw(e, 'toggleRec', id);
      await wait(800);
      // 워커를 내렸다 다시 깨운다 — 맨 위 코드(메뉴 만들기)가 다시 돈다
      const cdp = await e.ctx.browser()!.newBrowserCDPSession();
      const { targetInfos } = (await cdp.send('Target.getTargets')) as { targetInfos: { targetId: string; type: string; url: string }[] };
      const swt = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(e.id));
      if (swt) await cdp.send('Target.closeTarget', { targetId: swt.targetId });
      await wait(500);
      await page.reload({ waitUntil: 'load' });
      await wait(1500);
      const list = await errs();
      check('서비스 워커 오류 없음 (chrome://extensions 오류 목록)', list.length === 0, list.join(' | '));
    },
  },
  {
    // ↻(확장 다시 불러오기) — 사용자가 쓰던 그대로: 켠 사이트 탭 여럿에 옛 content script, 패널 열림, 예전 버전 자료.
    // chrome://extensions 의 '오류' 목록(developerPrivate)과 탭 · 패널 콘솔(격리된 세계 포함)에 아무것도 남지 않아야 한다
    name: 'ext-reload',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      onCleanup(() => server.close());
      const ext = await e.ctx.newPage();
      await ext.goto('chrome://extensions');
      type DP = {
        updateProfileConfiguration(c: object): Promise<void>;
        getExtensionInfo(i: string): Promise<{ runtimeErrors?: { message: string; source?: string; contextUrl?: string }[]; manifestErrors?: { message: string }[] }>;
        reload(i: string, o: object): Promise<unknown>;
      };
      await ext.evaluate(() => (chrome as unknown as { developerPrivate: DP }).developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
      const errs = (): Promise<string[]> =>
        ext.evaluate(async (i) => {
          const x = await (chrome as unknown as { developerPrivate: DP }).developerPrivate.getExtensionInfo(i);
          // 'redundant with the required permissions' — 스모크가 host_permissions 를 <all_urls> 로 바꿔 생기는 것(실제 확장에는 없다)
          const man = (x.manifestErrors ?? []).map((r) => r.message).filter((m) => !/is redundant with the required permissions/.test(m));
          // '테라리움: ' — 확장이 일부러 남기는 경고(실패 원인 · 값)는 오류가 아니다
          return [...(x.runtimeErrors ?? []).filter((r) => !r.message.startsWith('테라리움: ')).map((r) => `${r.message} @ ${r.source ?? r.contextUrl ?? ''}`), ...man];
        }, e.id);
      const reload = () => ext.evaluate((i) => (chrome as unknown as { developerPrivate: DP }).developerPrivate.reload(i, { failQuietly: true }).then(() => null, (x: Error) => x.message), e.id);
      /** 다시 불러온 뒤의 새 워커 */
      let swk = e.sw;
      const freshSw = async () => {
        const old = swk;
        // 빠르게 두 번 누르면 첫 새 워커도 곧 닫힌다 — 잠깐 기다린 뒤 남아 있는 마지막 것
        const n = await until(() => e.ctx.serviceWorkers().find((w) => w.url().includes(e.id) && w !== old) ?? null, 10000);
        await wait(1200);
        const last = e.ctx.serviceWorkers().filter((w) => w.url().includes(e.id) && w !== old).pop();
        if (last) swk = last;
        return !!n && !!last;
      };
      const T = <R>(fn: string, ...a: unknown[]) =>
        swk.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<R>;
      const live = () =>
        swk.evaluate(async () => {
          let k = 0;
          for (const t of await chrome.tabs.query({})) if (t.id != null && /^http/.test(t.url ?? '') && (await chrome.tabs.sendMessage(t.id, { t: 'state' }).catch(() => null))) k++;
          return k;
        });

      // 예전 버전 자료 — 프로젝트 · 설명서 칸이 붙은 Comment, 옛 저장소 키, 옛 노트
      const SITE2 = SITE.replace('127.0.0.1', 'localhost');
      const origins = [new URL(SITE).origin, new URL(SITE2).origin];
      await swk.evaluate(async (u1) => {
        await chrome.storage.local.set({ projects: [{ id: 'p1', name: '옛 프로젝트' }], pin: 'p1', user: '홍길동' });
        const db = await new Promise<IDBDatabase>((ok, no) => {
          const r = indexedDB.open('terrarium', 3);
          r.onupgradeneeded = () => {
            const d = r.result;
            if (!d.objectStoreNames.contains('comments')) d.createObjectStore('comments', { keyPath: 'id' }).createIndex('page', 'page');
            if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs', { keyPath: 'sha' });
            if (!d.objectStoreNames.contains('notes')) d.createObjectStore('notes', { keyPath: 'page' });
          };
          r.onsuccess = () => ok(r.result);
          r.onerror = () => no(r.error);
        });
        const at = new Date().toISOString();
        const tx = db.transaction(['comments', 'notes'], 'readwrite');
        tx.objectStore('comments').put({ id: 'old-1', version: 1, body: '옛 Comment', author: '홍길동', createdAt: at, updatedAt: at, replies: [], history: [], page: u1, url: u1, project: 'p1', manual: true });
        tx.objectStore('notes').put({ page: u1, text: '옛 노트', updatedAt: at });
        await new Promise((ok) => (tx.oncomplete = ok));
        db.close();
      }, SITE);

      // 켠 사이트 탭 셋 (두 출처) + 패널
      const tabs: Page[] = [];
      const pageErrs: string[] = [];
      const watch = async (p: Page) => {
        const c = await e.ctx.newCDPSession(p);
        c.on('Runtime.exceptionThrown', (x: { exceptionDetails: { text: string; exception?: { description?: string } } }) =>
          pageErrs.push(`예외 ${p.url().slice(0, 40)}: ${x.exceptionDetails.exception?.description?.split('\n')[0] ?? x.exceptionDetails.text}`));
        c.on('Runtime.consoleAPICalled', (x: { type: string; args: { value?: unknown; description?: string }[] }) => {
          if (x.type === 'error') pageErrs.push(`콘솔 ${p.url().slice(0, 40)}: ${x.args.map((a) => a.value ?? a.description).join(' ')}`);
        });
        await c.send('Runtime.enable');
      };
      for (const u of [SITE, SITE2, SITE + 'index.html']) {
        const p = await e.ctx.newPage();
        await watch(p);
        await p.goto(u, { waitUntil: 'load' });
        tabs.push(p);
      }
      for (const o of origins) await T('enableSite', o);
      for (const p of tabs) await p.reload({ waitUntil: 'load' });
      const injected = await until(async () => ((await live()) === 3 ? 3 : null), 10000);
      check('켠 탭 셋에 content script', injected === 3, String(injected));
      for (const u of [SITE, SITE2]) await T('save', { url: u, page: u, body: '다시 불러오기 전' });
      const panel = await e.ctx.newPage();
      await watch(panel);
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await wait(1000);

      /** 옛 탭을 건드린다 — 마우스 · 키 · 스크롤 · 크기 · 저장소 바뀜 (옛 content script 의 리스너가 돈다) */
      const poke = async () => {
        for (const p of tabs) {
          if (p.isClosed()) continue;
          await p.bringToFront().catch(() => {});
          await p.mouse.move(200, 200).catch(() => {});
          await p.mouse.move(400, 300).catch(() => {});
          await p.keyboard.down('Alt').catch(() => {});
          await p.mouse.click(300, 200).catch(() => {});
          await p.keyboard.up('Alt').catch(() => {});
          await p.keyboard.press('Escape').catch(() => {});
          await p.keyboard.press('a').catch(() => {});
          await p.mouse.wheel(0, 200).catch(() => {});
          await p.setViewportSize({ width: 1500, height: 900 }).catch(() => {});
          await p.setViewportSize({ width: 1600, height: 960 }).catch(() => {});
        }
        await swk.evaluate(() => chrome.storage.local.set({ showDone: Date.now() % 2 === 0 })).catch(() => {});
      };
      const report = async (name: string) => {
        await wait(1500);
        const list = await errs();
        check(`${name} — 확장 오류 목록 비어 있음`, list.length === 0, list.join(' | '));
        check(`${name} — 탭 · 패널 콘솔 오류 없음`, pageErrs.length === 0, pageErrs.join(' | '));
        pageErrs.length = 0;
      };
      await report('↻ 전');

      // 1) ↻ 한 번 — 옛 탭은 그대로 두고 건드린다, 그다음 새로고침
      const r1 = await reload();
      check('↻ 됨', r1 == null, String(r1));
      check('새 워커', await freshSw());
      await wait(800);
      await poke();
      await wait(1200);
      await poke();
      await report('↻ 직후 옛 탭');
      // 새로고침하지 않은 옛 탭 — 패널의 피커 단추가 새 content script 를 넣고 피커를 켠다, 켜진 채로 남는다
      {
        const pk = await e.ctx.newPage();
        await watch(pk);
        await pk.goto(`chrome-extension://${e.id}/panel.html`);
        await tabs[0].bringToFront();
        const t0 = await swk.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id ?? -1, SITE);
        const pst = () => swk.evaluate((t) => chrome.tabs.sendMessage(t, { t: 'state' }).then((s: { picker: boolean }) => s.picker, () => null), t0);
        await until(() => pk.evaluate(() => !!document.getElementById('l-path')!.textContent), 5000);
        await pk.click('#pick');
        const on = await until(async () => ((await pst()) ? true : null), 4000);
        await wait(1200);
        check('↻ 직후 옛 탭 — 패널 피커 단추로 피커가 켜지고 남는다', !!on && (await pst()) === true, `${await pk.textContent('#msg')} · ${await pst()}`);
        await tabs[0].keyboard.press('Escape');
        await pk.close();
      }
      for (const p of tabs) await p.reload({ waitUntil: 'load' });
      await wait(1500);
      await poke();
      const back = await until(async () => ((await live()) === 3 ? 3 : null), 8000);
      check('↻ 뒤 새로고침 — 켠 탭에 다시 들어감', back === 3, String(back));
      const hosts = await Promise.all(tabs.map((p) => p.evaluate(() => document.querySelectorAll('terrarium-ext').length)));
      check('겹 하나씩만', hosts.every((n) => n === 1), hosts.join(','));
      await report('↻ 뒤 새로고침');

      // 2) ↻ 두 번 빠르게
      await reload();
      await wait(150);
      await reload();
      check('두 번째 새 워커', await freshSw());
      await wait(800);
      await poke();
      await report('↻ 두 번 빠르게');

      // 3) 녹화 중 ↻
      for (const p of tabs) await p.reload({ waitUntil: 'load' }).catch(() => {});
      await until(async () => ((await live()) === 3 ? 3 : null), 8000);
      const tid = await swk.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id ?? -1, SITE);
      const rec = await T<{ on?: boolean; error?: string }>('toggleRec', tid);
      check('녹화 시작', !!rec?.on, JSON.stringify(rec));
      await wait(1200);
      await reload();
      check('녹화 중 ↻ — 새 워커', await freshSw());
      await wait(800);
      await poke();
      const st = await swk.evaluate(async () => (await chrome.storage.session.get('rec')).rec ?? null);
      check('녹화 표시가 남지 않음', !st || !(st as { on?: boolean }).on, JSON.stringify(st));
      await report('녹화 중 ↻');

      // 크롬이 ↻ · 업데이트 때 persistAcrossSessions 등록을 저 혼자 지우거나 되살리는 경우 — 사용자 오류 목록의
      // "Nonexistent script ID 'terrarium-sites'". 등록을 밖에서 지워 두고 · 지우기를 한 번 헛돌게 해서 같은 상태를 만든다
      const race = await swk.evaluate(async (o) => {
        type S = { unregisterContentScripts(f: object): Promise<void>; getRegisteredContentScripts(f?: object): Promise<{ matches?: string[] }[]> };
        const s = chrome.scripting as unknown as S;
        const t = (self as unknown as { __terr: Record<string, (...a: unknown[]) => Promise<unknown>> }).__terr;
        const out: string[] = [];
        await s.unregisterContentScripts({ ids: ['terrarium-sites'] }).catch(() => {});
        await t.enableSite!(o).catch((x: Error) => out.push(`없는 등록: ${x.message}`));
        const real = s.unregisterContentScripts.bind(s);
        let n = 0;
        s.unregisterContentScripts = (f: object) => (n++ ? real(f) : Promise.resolve());
        await t.enableSite!(o).catch((x: Error) => out.push(`남은 등록: ${x.message}`));
        s.unregisterContentScripts = real;
        // content script · 녹화 입력 표시(trace.js) 등록 — 둘 다 같은 사이트
        return { out, reg: (await s.getRegisteredContentScripts({ ids: ['terrarium-sites'] })).flatMap((x) => x.matches ?? []).sort(), trace: (await s.getRegisteredContentScripts({ ids: ['terrarium-trace'] })).flatMap((x) => x.matches ?? []).sort() };
      }, origins[0]);
      check('등록이 실제와 달라도 — 오류 없이 다시 등록', race.out.length === 0 && race.reg.length === 2 && race.trace.join() === race.reg.join(), `${race.out.join(' | ')} · ${race.reg.join(',')} · trace ${race.trace.join(',')}`);
      await report('등록 어긋남');

      // 자료는 그대로
      const kept = await swk.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((ok) => {
          const r = indexedDB.open('terrarium');
          r.onsuccess = () => ok(r.result);
        });
        const n = await new Promise<number>((ok) => {
          const q = db.transaction('comments').objectStore('comments').count();
          q.onsuccess = () => ok(q.result);
        });
        db.close();
        const s = await chrome.storage.local.get(['projects', 'user']);
        return { n, s: !!s.projects && !!s.user };
      });
      check('예전 자료가 그대로', kept.n >= 3 && kept.s, JSON.stringify(kept));

      // 크롬을 껐다 다시 켠다 — 같은 사용자 폴더(켠 사이트 · persistAcrossSessions 등록이 남아 있다)
      await e.ctx.close();
      const e2 = await launchExt({ dir: e.dir, ud: e.ud });
      const ext2 = await e2.ctx.newPage();
      await ext2.goto('chrome://extensions');
      await ext2.evaluate(() => (chrome as unknown as { developerPrivate: DP }).developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
      const p2 = await e2.ctx.newPage();
      const c2 = await e2.ctx.newCDPSession(p2);
      c2.on('Runtime.exceptionThrown', (x: { exceptionDetails: { text: string; exception?: { description?: string } } }) => pageErrs.push(`예외: ${x.exceptionDetails.exception?.description?.split('\n')[0] ?? x.exceptionDetails.text}`));
      await c2.send('Runtime.enable');
      await p2.goto(SITE, { waitUntil: 'load' });
      const again = await until(
        () =>
          e2.sw.evaluate(async (u) => {
            const t = (await chrome.tabs.query({})).find((x) => x.url === u);
            return t?.id != null && (await chrome.tabs.sendMessage(t.id, { t: 'state' }).catch(() => null)) ? true : null;
          }, SITE),
        10000,
      );
      const dbg = await e2.sw.evaluate(async () => JSON.stringify({ reg: (await chrome.scripting.getRegisteredContentScripts()).map((x) => x.matches), sites: (await chrome.storage.local.get('sites')).sites, tabs: (await chrome.tabs.query({})).map((t) => t.url) }));
      check('다시 켠 크롬 — 켠 사이트에 저절로 들어감', !!again, dbg);
      await p2.mouse.move(300, 300);
      await p2.keyboard.press('a');
      await wait(1500);
      const list2 = await ext2.evaluate(async (i) => {
        const x = await (chrome as unknown as { developerPrivate: DP }).developerPrivate.getExtensionInfo(i);
        return (x.runtimeErrors ?? []).map((r) => r.message).filter((m) => !m.startsWith('테라리움: '));
      }, e2.id);
      check('다시 켠 크롬 — 확장 오류 목록 비어 있음', list2.length === 0, list2.join(' | '));
      check('다시 켠 크롬 — 탭 콘솔 오류 없음', pageErrs.length === 0, pageErrs.join(' | '));
    },
  },
  {
    // 사이트 단위 — 같은 사이트(origin)의 것은 어느 경로에 달았든 한 목록. 다른 사이트는 안 보인다. 아무것도 지우지 않는다
    name: 'ext-site',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto', true);
      const e = await launchExt();
      onCleanup(() => server.close());
      const origin = new URL(SITE).origin;
      const OTHER = SITE.replace('127.0.0.1', 'localhost');
      const at = (p: string) => origin + p;
      const ca = await sw<Saved>(e, 'save', { url: at('/a/editor?id=7'), page: at('/a/editor'), title: '에디터에서', body: '' });
      const cb = await sw<Saved>(e, 'save', { url: at('/b'), page: at('/b'), title: '비에서', body: '' });
      const cx = await sw<Saved>(e, 'save', { url: OTHER, page: new URL(OTHER).origin + '/', title: '다른 사이트', body: '' });
      // 예전 링크 열쇠로 둔 메모 · 그룹
      await e.sw.evaluate(async ([pa, pb]) => {
        const now = new Date().toISOString();
        await chrome.storage.local.set({ memos: { [pa]: [{ id: 'm1', title: '에디터 메모', body: '본문', updatedAt: now }] }, groups: [{ id: 'g1', name: '비 그룹', page: pb, createdAt: now }] });
      }, [at('/a/editor'), at('/b')] as const);
      const snapshot = () => e.sw.evaluate(async () => JSON.stringify({ c: ((await (self as unknown as { __terr: { all(): Promise<{ id: string; page: string; url: string }[]> } }).__terr.all()).map((x) => [x.id, x.page, x.url])), m: (await chrome.storage.local.get('memos')).memos, g: (await chrome.storage.local.get('groups')).groups }));
      const before = await snapshot();

      const page = await e.ctx.newPage();
      await page.goto(at('/c'), { waitUntil: 'load' });
      const panel = await e.ctx.newPage();
      const panelErrors: string[] = [];
      panel.on('pageerror', (x) => panelErrors.push(x.message));
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      const view = () => panel.evaluate(() => ({
        cards: [...document.querySelectorAll('.card')].map((c) => (c as HTMLElement).dataset.id!),
        paths: [...document.querySelectorAll('.card .card-path')].map((a) => a.textContent),
        groups: [...document.querySelectorAll('.group .name')].map((g) => g.textContent),
        memos: [...document.querySelectorAll('#memos .memo-tab .memo-name')].map((t) => t.textContent),
        site: document.getElementById('l-path')!.textContent,
      }));
      const v = await until(async () => {
        const x = await view();
        return x.cards.length === 2 && x.memos.length ? x : null;
      }, 6000);
      check('/a/editor · /b 에 단 것이 /c 에서 함께 보인다', !!v && v.cards.includes(ca.id) && v.cards.includes(cb.id), JSON.stringify(v ?? (await view())));
      check('다른 사이트의 것은 안 보인다', !!v && !v.cards.includes(cx.id));
      check('카드 — 단 경로를 작게', !!v && v.paths.join(',') === '/a/editor,/b', JSON.stringify(v?.paths));
      check('예전 링크 열쇠의 메모 · 그룹도 보인다', !!v && v.memos.includes('에디터 메모') && v.groups.includes('비 그룹'), JSON.stringify(v));
      check('머리 — 사이트(호스트)', v?.site === `${new URL(SITE).host}/`, v?.site ?? '');

      // 경로를 누르면 그 주소로 — 목록은 그대로
      await panel.click(`.card[data-id="${ca.id}"] .card-path`);
      const moved = await until(async () => (page.url() === at('/a/editor?id=7') ? true : null), 5000);
      check('경로를 누르면 그 주소로 간다', !!moved, page.url());
      const v2 = await until(async () => {
        const x = await view();
        return x.cards.length === 2 && x.paths.join(',') === '/b' ? x : null;
      }, 5000);
      check('경로가 바뀌어도 사라지지 않는다(지금 경로의 카드는 경로 없음)', !!v2, JSON.stringify(await view()));

      // 다른 사이트로 가면 그 사이트의 것만
      await page.goto(OTHER, { waitUntil: 'load' });
      const v3 = await until(async () => {
        const x = await view();
        return x.cards.length === 1 && x.cards[0] === cx.id ? x : null;
      }, 5000);
      check('다른 사이트 — 그 사이트의 것만', !!v3, JSON.stringify(await view()));
      check('아무것도 지우지 않는다(Comment page · url · 메모 · 그룹 그대로)', (await snapshot()) === before, `${before} → ${await snapshot()}`);
      check('패널 오류 없음', panelErrors.length === 0, panelErrors.join(' | '));
    },
  },
  {
    // 패널의 ● — 부르지 않은 탭(tabCapture 가 막힘)에서도 같은 클릭으로 화면 공유 녹화 → "화면 녹화" Comment.
    // 크롬의 테스트용 녹화 허용 목록을 빼고 띄운다. 고르기 창은 크롬 인자로 테스트 사이트 탭을 저절로 고른다(창이 뜨지 않는다)
    name: 'ext-rec',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      // 고를 탭 제목 — 한글 제목은 크롬 인자로 맞추지 못한다. 페이지 제목을 영문 표시로 바꿔 둔다
      const TITLE = 'TerrRecTarget';
      const e = await launchExt(undefined, { allowlist: false, args: [`--auto-select-tab-capture-source-by-title=${TITLE}`] });
      onCleanup(() => server.close());
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await page.evaluate((t) => (document.title = t), TITLE);
      await wait(1500);
      const origin = new URL(SITE).origin;
      const rootPage = origin + new URL(SITE).pathname;
      const id = await tabId(e, origin);
      await sw(e, 'enableSite', origin, id);
      await until(() => state(e, id), 5000);
      const rec = () => e.sw.evaluate(async () => ((await chrome.storage.session.get('rec')).rec ?? { on: false }) as { on: boolean; mode?: string; tabId?: number });
      const clips = async () => (await sw<Saved[]>(e, 'list', rootPage)).filter((c) => c.clips?.length);

      // 부르지 않은 탭 — tabCapture 는 막힌다(실제와 같은지)
      const direct = await sw<{ on?: boolean; error?: string; display?: boolean }>(e, 'toggleRec', id);
      check('부르지 않은 탭 — tabCapture 가 막힌다(테스트 조건)', !!direct.error && !direct.on, JSON.stringify(direct));

      const panel = await e.ctx.newPage();
      const panelErrors: string[] = [];
      panel.on('pageerror', (x) => panelErrors.push(x.message));
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await until(() => panel.evaluate(() => !document.getElementById('link')!.hidden), 5000);
      const msg = () => panel.evaluate(() => document.getElementById('msg')!.textContent ?? '');

      await panel.click('#rec');
      const on = await until(async () => ((await rec()).on ? rec() : null), 8000);
      check('패널 ● — 화면 공유로 녹화가 시작된다', on?.mode === 'display' && on.tabId === id, `${JSON.stringify(on)} · ${await msg()}`);
      check('패널 ● — 녹화 중 단추', !!(await until(() => panel.evaluate(() => document.getElementById('rec')!.classList.contains('is-on')), 3000)));
      check('화면 공유 녹화 — 그 탭에 조작 표시가 켜진다', !!(await until(async () => (await state(e, id))?.rec, 3000)));
      for (let i = 0; i < 6; i++) {
        await page.mouse.move(300 + i * 60, 300 + i * 20, { steps: 4 });
        await wait(350);
      }
      await panel.click('#rec');
      const one = await until(async () => {
        const l = await clips();
        return l.length === 1 ? l[0] : null;
      }, 8000);
      const clip = one?.clips?.[0];
      check('패널 ● 멈추기 — "화면 녹화" Comment 에 클립', one?.title === '화면 녹화' && !!clip && clip.ms > 1800 && clip.w > 0 && clip.h > 0, JSON.stringify(one ? { title: one.title, clip } : null));
      check('멈춘 뒤 — 녹화 꺼짐 · 조작 표시 꺼짐', !(await rec()).on && !!(await until(async () => (await state(e, id))?.rec === false, 3000)));
      check('오류 줄 없음 · 예전 단축키 안내 없음', (await msg()) === '' && !(await panel.content()).includes('Alt+Shift+R 로 시작'), await msg());
      const played = await until(() => panel.evaluate(() => {
        const v = document.querySelector('video');
        return !!v && v.readyState >= 1 && v.videoWidth > 0;
      }).catch(() => false), 8000);
      check('화면 공유 클립 — 패널에서 재생된다', !!played);

      // 단축키(Alt+Shift+R)로 멈추기 — service worker 가 녹화하는 패널에 멈추라고 한다
      await panel.click('#rec');
      await until(async () => (await rec()).on, 8000);
      await wait(1500);
      const byKey = await sw<{ on?: boolean; error?: string }>(e, 'toggleRec', id);
      const two = await until(async () => ((await clips()).length === 2 ? clips() : null), 8000);
      check('단축키로 멈추기 — 패널의 화면 공유 녹화가 저장된다', byKey.on === false && !!two && !(await rec()).on, JSON.stringify(byKey));
      check('단축키로 멈춘 뒤 — 패널 단추도 꺼진다', !!(await until(() => panel.evaluate(() => !document.getElementById('rec')!.classList.contains('is-on')), 3000)));

      // 녹화 중 패널을 닫는다 — 거기까지 저장된다
      await panel.click('#rec');
      await until(async () => (await rec()).on, 8000);
      await wait(2000);
      await panel.close();
      const three = await until(async () => ((await clips()).length === 3 ? clips() : null), 10000);
      check('녹화 중 패널을 닫아도 — 거기까지 Comment 로 저장', !!three && (three[2].clips?.[0]?.ms ?? 0) > 1000 && !(await rec()).on, JSON.stringify(three?.[2]?.clips?.[0] ?? (await rec())));

      // 고르기 창을 닫았다 — 조용히 끝난다
      const p2 = await e.ctx.newPage();
      await p2.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await until(() => p2.evaluate(() => !document.getElementById('link')!.hidden), 5000);
      await p2.evaluate(() => {
        navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException('Permission denied by user', 'NotAllowedError'));
      });
      await p2.click('#rec');
      await wait(1200);
      const m2 = await p2.evaluate(() => document.getElementById('msg')!.textContent ?? '');
      check('고르기 창을 닫으면 — 조용히(오류 줄 없음 · 녹화 꺼짐)', m2 === '' && !(await rec()).on, m2);
      check('패널 오류 없음', panelErrors.length === 0, panelErrors.join(' | '));
    },
  },
  {
    // 켜지 않은 사이트 — 패널 머리 아래 "켤까요?" · 켜기 · × · 피커가 누른 자리에서 켠다 (스모크는 권한을 manifest 로 미리 준다 — 묻는 창이 뜨지 않는다)
    name: 'ext-ask',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      onCleanup(() => server.close());
      const SITE2 = SITE.replace('127.0.0.1', 'localhost');
      const origin = new URL(SITE).origin;
      const origin2 = new URL(SITE2).origin;
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(1000);
      const id = await tabId(e, origin);
      const sites = () => e.sw.evaluate(async () => ((await chrome.storage.local.get('sites')).sites as string[] | undefined) ?? []);
      const panel = await e.ctx.newPage();
      const panelErrors: string[] = [];
      panel.on('pageerror', (x) => panelErrors.push(x.message));
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      const ask = () => panel.evaluate(() => (document.getElementById('ask')!.hidden ? null : document.getElementById('ask-text')!.textContent));

      const a1 = await until(ask, 5000);
      check('켜지 않은 사이트 — 머리 아래 "켤까요?" 한 줄', a1 === `${origin} 에서 켤까요?`, String(a1));
      check('켤까요 — 켜기 · × 단추만', await panel.$eval('#ask', (x) => [...x.querySelectorAll('button')].map((b) => b.textContent!.trim()).join(',') === '켜기,×' && x.children.length === 3));
      check('켜지 않은 사이트 — 피커 · ● · ＋ Comment 를 누를 수 있다', await panel.evaluate(() => !(document.getElementById('pick') as HTMLButtonElement).disabled && !(document.getElementById('rec') as HTMLButtonElement).disabled && !document.getElementById('link')!.hidden && !(document.getElementById('c-add') as HTMLButtonElement).disabled));

      // 피커 — 누른 자리에서 켜고 피커를 켠다
      await panel.click('#pick');
      check('피커 — 켜지 않은 사이트를 켠다', !!(await until(async () => (await sites()).includes(origin), 5000)));
      check('피커 — 켠 뒤 피커가 켜진다', !!(await until(async () => (await state(e, id))?.picker, 5000)), JSON.stringify(await state(e, id)));
      check('켠 사이트 — 켤까요 줄이 없다', !!(await until(async () => (await ask()) === null, 3000)));
      await page.keyboard.press('Escape');

      // 다른 사이트로 바꾸면 — 그 사이트를 묻는다. 켜기로 켠다
      const page2 = await e.ctx.newPage();
      await page2.goto(SITE2, { waitUntil: 'load' });
      await page2.bringToFront();
      const a2 = await until(async () => ((await ask()) === `${origin2} 에서 켤까요?` ? true : null), 5000);
      check('켜지 않은 사이트로 바꾸면 — 그 사이트를 묻는다', !!a2, String(await ask()));
      await panel.click('#ask-on');
      check('켜기 — 그 사이트를 켠다', !!(await until(async () => (await sites()).includes(origin2), 5000)));
      check('켜기 — 줄이 사라지고 링크 보기', !!(await until(async () => (await ask()) === null && (await panel.evaluate(() => !document.getElementById('link')!.hidden)), 3000)));
      const id2 = await tabId(e, origin2);
      check('켜기 — 페이지에 들어간다', !!(await until(() => state(e, id2), 5000)));

      // × — 이 사이트는 이번 세션 동안 묻지 않는다
      await sw(e, 'disableSite', origin2, id2);
      check('끄면 — 다시 묻는다', !!(await until(async () => ((await ask()) === `${origin2} 에서 켤까요?` ? true : null), 5000)));
      await panel.click('#ask-x');
      check('× — 줄이 사라진다', (await ask()) === null);
      await panel.reload();
      await page2.bringToFront();
      await until(() => panel.evaluate(() => !document.getElementById('link')!.hidden), 5000);
      await wait(500);
      check('× — 다시 열어도 이 사이트는 묻지 않는다(세션 동안) · 꺼진 그대로', (await ask()) === null && !(await sites()).includes(origin2));
      check('패널 오류 없음', panelErrors.length === 0, panelErrors.join(' | '));
    },
  },
];
