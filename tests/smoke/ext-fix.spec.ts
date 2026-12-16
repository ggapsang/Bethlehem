/* 크롬 확장 — 사이트 켜기 · 넣기 · 녹화 저장의 실패 경로 스모크 (1.3.3 뒤 핫픽스)
 *   ext-inject : 등록이 막힘(앞 등록 유지 + 기록) · 넣을 수 없는 페이지(사이트에 넣지 않음 + 기록) · 같은 사이트 탭 둘 켜기/끄기 ·
 *                content script 가 없는 켠 탭에서 피커 단축키 · 여는 중인 탭에서 피커 단축키 · ↻ 뒤 열린 탭에 다시 넣기 + 피커 단축키 · 그룹 동시 고치기
 *   ext-tabrec : 탭 녹화 중 새로고침 → 조작 표시 · 다른 페이지로 갔다가 탭 닫기 → 꺼짐 + 시작 주소로 저장(해시 맞춤) ·
 *                저장 막힘(arrayBuffer 실패) → 조각이 남고 기록 → 다음에 저장 · offscreen 이 죽음 → 넣어 둔 조각으로 저장 ·
 *                끝나지 않은 조각(크롬이 꺼짐) → 다시 켤 때 저장
 *   ext-recfail: 화면 공유 녹화 — 조각 넣기가 한 번 막힘 → 기록 + 센 수, 클립은 저장 · 녹화하던 탭을 닫음 → 시작 주소로 저장 · chrome:// 에서 녹화 단축키 → 기록 */
import { createServer } from 'node:http';
import type { Worker } from 'playwright-core';
import { serve } from './ext.spec';
import { check, launchExt, onCleanup, until, wait, type Spec } from './lib';

const files = [/^apps\/extension\/src\/(background|menu|display|recdb|offscreen|log|sha-stream|shared|content)\.ts$/, /^scripts\/build-extension\.ts$/, /^tests\/smoke\/ext-fix\.spec\.ts$/];
type Saved = { id: string; title?: string; body: string; page: string; url: string; clips?: { sha: string; ms: number; w: number; h: number }[] };

const T = <R>(w: Worker, fn: string, ...a: unknown[]) =>
  w.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<R>;
const tabOf = (w: Worker, url: string) => w.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id ?? -1, url);
const tabObj = (w: Worker, id: number) => w.evaluate((i) => chrome.tabs.get(i), id);
const state = (w: Worker, id: number) => w.evaluate((t) => chrome.tabs.sendMessage(t, { t: 'state' }, { frameId: 0 }).catch(() => null), id) as Promise<{ picker: boolean; rec: boolean; page: string } | null>;
const recOn = (w: Worker) => w.evaluate(async () => !!((await chrome.storage.session.get('rec')).rec as { on?: boolean } | undefined)?.on);
const clipsOf = async (w: Worker) => (await T<Saved[]>(w, 'all')).filter((c) => c.clips?.length);

/** service worker 의 console.warn 을 모은다 — 실패 경로가 원인 · 값을 남기는지 */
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
const hasWarn = (list: string[], re: RegExp) => list.some((x) => re.test(x));

/** 녹화 조각 저장소 — 지금 조각 수 · 끝난 녹화 줄 수 */
const recdb = (w: Worker) =>
  w.evaluate(
    () =>
      new Promise<{ chunks: number; left: number }>((ok, no) => {
        const r = indexedDB.open('terrarium-rec');
        r.onsuccess = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('left')) return ok({ chunks: -1, left: -1 });
          const tx = d.transaction(['chunks', 'left']);
          const a = tx.objectStore('chunks').count();
          const b = tx.objectStore('left').count();
          tx.oncomplete = () => {
            ok({ chunks: a.result, left: b.result });
            d.close();
          };
        };
        r.onerror = () => no(r.error);
      }),
  );

/** 저장된 그림 · 영상의 실제 SHA-256 (crypto.subtle) — 조금씩 낸 해시와 같은지 */
const realSha = (w: Worker, sha: string) =>
  w.evaluate(
    (s) =>
      new Promise<{ sha: string; size: number } | null>((ok) => {
        const r = indexedDB.open('terrarium');
        r.onsuccess = () => {
          const q = r.result.transaction('blobs').objectStore('blobs').get(s);
          q.onsuccess = async () => {
            const b = q.result as { data: Blob } | undefined;
            if (!b) return ok(null);
            const d = await crypto.subtle.digest('SHA-256', await b.data.arrayBuffer());
            ok({ sha: Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, '0')).join(''), size: b.data.size });
          };
        };
      }),
    sha,
  );

type DP = { updateProfileConfiguration(c: object): Promise<void>; reload(i: string, o: object): Promise<unknown> };

export const extFixSpecs: Spec[] = [
  {
    name: 'ext-inject',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      onCleanup(() => server.close());
      const origin = new URL(SITE).origin;
      const SITE2 = SITE.replace('127.0.0.1', 'localhost');
      const origin2 = new URL(SITE2).origin;
      let sw = e.sw;
      await hookWarns(sw);

      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      const id = await tabOf(sw, SITE);
      check('켜기 — 누른 탭에 들어간다', (await T<boolean>(sw, 'enableSite', origin, id)) === true && !!(await until(() => state(sw, id), 5000)));
      const regBefore = await sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).flatMap((s) => s.matches ?? []));

      // 1 등록이 막힘 — 앞의 등록이 그대로, 원인 · 사이트가 남는다, 켜기는 그대로 된다
      await takeWarns(sw);
      const blocked = await sw.evaluate(async () => {
        const s = chrome.scripting as unknown as Record<string, unknown>;
        const keep = { r: s.registerContentScripts, u: s.updateContentScripts };
        s.registerContentScripts = () => Promise.reject(new Error('막힘 시험'));
        s.updateContentScripts = () => Promise.reject(new Error('막힘 시험'));
        const t = (self as unknown as { __terr: Record<string, (...a: unknown[]) => Promise<unknown>> }).__terr;
        const ok = await t.enableSite!('http://127.0.0.1:3').then((x) => x, (x: Error) => `던짐: ${x.message}`);
        s.registerContentScripts = keep.r;
        s.updateContentScripts = keep.u;
        return { ok, reg: (await chrome.scripting.getRegisteredContentScripts()).flatMap((x) => x.matches ?? []), sites: (await chrome.storage.local.get('sites')).sites as string[] };
      });
      const w1 = await takeWarns(sw);
      check('등록이 막혀도 — 켜기는 된다(던지지 않음)', blocked.ok === true && blocked.sites.includes('http://127.0.0.1:3'), JSON.stringify(blocked.ok));
      check('등록이 막혀도 — 앞의 등록이 그대로', JSON.stringify(blocked.reg) === JSON.stringify(regBefore), `${regBefore} → ${blocked.reg}`);
      check('등록이 막힘 — 원인 · 사이트 패턴을 남긴다', hasWarn(w1, /사이트 스크립트 등록.*127\.0\.0\.1:3\/\*.*막힘 시험/), w1.join(' | '));
      await T(sw, 'disableSite', 'http://127.0.0.1:3');
      const regAfter = await sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).flatMap((s) => s.matches ?? []));
      check('다시 등록 — 마지막 상태', JSON.stringify(regAfter) === JSON.stringify(regBefore), `${regAfter}`);

      // 2 넣을 수 없는 페이지(오류 페이지) + 사이트 권한 없음 — 넣지 못한 것을 남기고 사이트에 넣지 않는다
      const bad = await e.ctx.newPage();
      await bad.goto('http://127.0.0.1:9/', { waitUntil: 'load' }).catch(() => null);
      await wait(500);
      const badId = await tabOf(sw, 'http://127.0.0.1:9/');
      await takeWarns(sw);
      const r2 = await sw.evaluate(async (t) => {
        const p = chrome.permissions as unknown as Record<string, unknown>;
        const keep = p.contains;
        p.contains = (q: { origins?: string[] }) => Promise.resolve(!(q.origins ?? []).some((o) => o.startsWith('http://127.0.0.1:9')));
        const x = (self as unknown as { __terr: Record<string, (...a: unknown[]) => Promise<unknown>> }).__terr;
        const ok = await x.enableSite!('http://127.0.0.1:9', t);
        p.contains = keep;
        return { ok, sites: (await chrome.storage.local.get('sites')).sites as string[] };
      }, badId);
      const w2 = await takeWarns(sw);
      check('넣을 수 없는 페이지 — 켜지 않는다(사이트에 넣지 않음)', badId > 0 && r2.ok === false && !r2.sites.includes('http://127.0.0.1:9'), JSON.stringify({ badId, ...r2 }));
      check('넣을 수 없는 페이지 — 탭 · 주소 · 원인을 남긴다', hasWarn(w2, /페이지에 넣지 못했다.*"tabId":\d+.*127\.0\.0\.1:9.*"err"/) && hasWarn(w2, /켜지 않았다/), w2.join(' | '));
      await bad.close();

      // 3 같은 사이트 탭 둘 — 켜면 둘 다 마커, 끄면 둘 다 걷힘
      const a = await e.ctx.newPage();
      await a.goto(SITE2, { waitUntil: 'load' });
      const b = await e.ctx.newPage();
      await b.goto(SITE2 + 'index.html', { waitUntil: 'load' });
      const ia = await tabOf(sw, SITE2);
      const ib = await tabOf(sw, SITE2 + 'index.html');
      await T(sw, 'enableSite', origin2, ia);
      const both = await until(async () => ((await state(sw, ia)) && (await state(sw, ib)) ? true : null), 5000);
      check('같은 사이트 탭 둘 — 켜면 다른 탭에도 들어간다', !!both);
      await T(sw, 'disableSite', origin2, ia);
      const gone = await until(async () => (!(await state(sw, ia)) && !(await state(sw, ib)) ? true : null), 5000);
      check('같은 사이트 탭 둘 — 끄면 다른 탭에서도 걷힌다', !!gone);

      // 4 켠 사이트인데 content script 가 없는 탭(걷힘) — 피커 단축키가 넣고 켠다
      await T(sw, 'enableSite', origin2);
      await sw.evaluate((t) => chrome.tabs.sendMessage(t, { t: 'off' }, { frameId: 0 }).catch(() => null), ib);
      await until(async () => ((await state(sw, ib)) ? null : true), 3000);
      await b.bringToFront();
      await T(sw, 'command', 'picker', await tabObj(sw, ib));
      check('켠 사이트 · content script 없음 — 피커 단축키로 피커가 켜진다', (await state(sw, ib))?.picker === true, JSON.stringify(await state(sw, ib)));
      await b.keyboard.press('Escape');

      // 5 그룹 동시 고치기 — 잃는 것이 없다
      const site = origin + '/';
      const made = await sw.evaluate(async (p) => {
        const t = (self as unknown as { __terr: Record<string, (...a: unknown[]) => Promise<{ id: string }>> }).__terr;
        const list = await Promise.all(Array.from({ length: 12 }, (_, i) => t.addGroup!(p, `동시 ${i}`)));
        return list.map((g) => g.id);
      }, site);
      const g1 = await sw.evaluate(async () => ((await chrome.storage.local.get('groups')).groups as { id: string; name: string }[]) ?? []);
      check('그룹 열둘을 한꺼번에 — 모두 남는다', made.every((x) => g1.some((g) => g.id === x)), `${g1.length}/12`);
      await sw.evaluate(async (ids) => {
        const t = (self as unknown as { __terr: Record<string, (...a: unknown[]) => Promise<unknown>> }).__terr;
        await Promise.all([...ids.slice(0, 8).map((x, i) => t.renameGroup!(x, `새 ${i}`)), ...ids.slice(8).map((x) => t.removeGroup!(x)), t.placeGroup!(ids[0], ids[1])]);
      }, made);
      const g2 = await sw.evaluate(async () => ((await chrome.storage.local.get('groups')).groups as { id: string; name: string; parent?: string }[]) ?? []);
      const kept = made.slice(0, 8).map((x) => g2.find((g) => g.id === x));
      check('이름 바꾸기 · 지우기 · 옮기기를 한꺼번에 — 잃거나 되살아나는 것이 없다', g2.length === 8 && kept.every((g, i) => g?.name === `새 ${i}`) && kept[0]?.parent === made[1], JSON.stringify(g2.map((g) => [g.name, g.parent ?? ''])));

      // 6 여는 중인 켠 사이트 탭에서 피커 단축키 — 다 열린 뒤에 넣는다(등록된 스크립트와 둘이 돌아 뒤의 것이 켠 피커를 거두지 않게)
      {
        const slow = createServer((req, res) => {
          if (req.url === '/slow.png') return void setTimeout(() => res.writeHead(200, { 'content-type': 'image/png' }).end(), 1500);
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>느린 페이지</title><p>느린 페이지</p><img src="/slow.png">');
        });
        const port = await new Promise<number>((ok) => slow.listen(0, '127.0.0.1', () => ok((slow.address() as { port: number }).port)));
        onCleanup(() => slow.close());
        const so = `http://127.0.0.1:${port}`;
        await T(sw, 'enableSite', so);
        const sp = await e.ctx.newPage();
        await sp.goto(so + '/', { waitUntil: 'commit' });
        const sid = await until(async () => ((await tabOf(sw, so + '/')) > 0 ? tabOf(sw, so + '/') : null), 3000);
        const loading = await sw.evaluate(async (t) => (await chrome.tabs.get(t)).status, sid ?? -1);
        await T(sw, 'command', 'picker', await tabObj(sw, sid ?? -1));
        await sp.waitForLoadState('load');
        await wait(800);
        const hosts = await sp.evaluate(() => document.querySelectorAll('terrarium-ext').length);
        check('여는 중인 탭에서 피커 단축키 — 다 열린 뒤에도 피커가 켜져 있다 · 겹 하나', (await state(sw, sid ?? -1))?.picker === true && hosts === 1, JSON.stringify({ loading, hosts, st: await state(sw, sid ?? -1) }));
        await sp.close();
        await T(sw, 'disableSite', so);
      }

      // 7 ↻ — 새로고침하지 않은 켠 사이트 탭에 새 content script 가 들어가고, 피커 단축키가 된다
      const ext = await e.ctx.newPage();
      await ext.goto('chrome://extensions');
      await ext.evaluate(() => (chrome as unknown as { developerPrivate: DP }).developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
      const old = sw;
      await ext.evaluate((i) => (chrome as unknown as { developerPrivate: DP }).developerPrivate.reload(i, { failQuietly: true }), e.id);
      const fresh = await until(() => e.ctx.serviceWorkers().find((w) => w.url().includes(e.id) && w !== old) ?? null, 10000);
      check('↻ — 새 워커', !!fresh);
      if (!fresh) return;
      sw = fresh;
      const back = await until(async () => ((await state(sw, id)) && (await state(sw, ia)) && (await state(sw, ib)) ? true : null), 10000);
      check('↻ 뒤 — 새로고침 없이 켠 사이트 탭 모두에 다시 들어간다', !!back, JSON.stringify([await state(sw, id), await state(sw, ia), await state(sw, ib)].map((x) => !!x)));
      const count = () => Promise.all([page, a, b].map((p) => p.evaluate(() => document.querySelectorAll('terrarium-ext').length)));
      const one = await until(async () => ((await count()).every((n) => n === 1) ? true : null), 3000);
      check('↻ 뒤 — 겹 하나씩만', !!one, (await count()).join(','));
      await page.bringToFront();
      await T(sw, 'command', 'picker', await tabObj(sw, id));
      check('↻ 뒤 — 피커 단축키가 된다', (await state(sw, id))?.picker === true, JSON.stringify(await state(sw, id)));
    },
  },
  {
    name: 'ext-tabrec',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto', true);
      const e = await launchExt();
      onCleanup(() => server.close());
      const origin = new URL(SITE).origin;
      const sw = e.sw;
      await hookWarns(sw);
      const open = async (u: string) => {
        const p = await e.ctx.newPage();
        await p.goto(u, { waitUntil: 'load' });
        return { p, id: await tabOf(sw, u) };
      };
      const t1 = await open(SITE + 'start');
      await T(sw, 'enableSite', origin, t1.id);
      await until(() => state(sw, t1.id), 5000);

      // 1 녹화 중 새로고침 · 다른 페이지 — 새 content script 에도 조작 표시, 탭을 닫으면 꺼지고 시작 주소로 저장
      const r1 = await T<{ on?: boolean; error?: string }>(sw, 'toggleRec', t1.id);
      check('탭 녹화 시작', !!r1.on, JSON.stringify(r1));
      await wait(800);
      await t1.p.reload({ waitUntil: 'load' });
      check('녹화 중 새로고침 — 새 content script 에 조작 표시', !!(await until(async () => (await state(sw, t1.id))?.rec, 5000)), JSON.stringify(await state(sw, t1.id)));
      await t1.p.goto(SITE + 'elsewhere', { waitUntil: 'load' });
      check('녹화 중 다른 페이지 — 조작 표시', !!(await until(async () => (await state(sw, t1.id))?.rec, 5000)));
      for (let i = 0; i < 4; i++) {
        await t1.p.mouse.move(200 + i * 80, 200, { steps: 3 });
        await wait(300);
      }
      await t1.p.close();
      const c1 = await until(async () => {
        const l = await clipsOf(sw);
        return l.length === 1 ? l[0] : null;
      }, 10000);
      check('녹화하던 탭을 닫으면 — 녹화가 꺼진다', !(await recOn(sw)));
      check('녹화하던 탭을 닫으면 — 시작한 주소에 클립으로 저장', c1?.url === SITE + 'start' && c1.page === SITE + 'start' && (c1.clips?.[0]?.ms ?? 0) > 1000, JSON.stringify(c1 ? { url: c1.url, page: c1.page, clip: c1.clips?.[0] } : null));
      if (c1?.clips?.[0]) {
        const real = await realSha(sw, c1.clips[0].sha);
        check('조금씩 낸 해시 = 실제 SHA-256', real?.sha === c1.clips[0].sha && real.size > 0, JSON.stringify(real));
      }
      check('저장 뒤 — 녹화 조각 저장소가 비었다', JSON.stringify(await recdb(sw)) === '{"chunks":0,"left":0}', JSON.stringify(await recdb(sw)));

      // 2 저장이 막힘(긴 녹화에서 arrayBuffer 가 터짐) — 조각은 남고 기록, 다음에 저장
      const t2 = await open(SITE + 'two');
      await T(sw, 'toggleRec', t2.id);
      await wait(1500);
      await takeWarns(sw);
      await sw.evaluate(() => {
        const g = globalThis as unknown as { __ab: unknown };
        g.__ab = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = () => Promise.reject(new RangeError('Array buffer allocation failed'));
      });
      const r2 = await T<{ on?: boolean; error?: string }>(sw, 'toggleRec', t2.id);
      await sw.evaluate(() => {
        Blob.prototype.arrayBuffer = (globalThis as unknown as { __ab: () => Promise<ArrayBuffer> }).__ab;
      });
      const w2 = await takeWarns(sw);
      check('저장이 막힘 — 오류를 돌려주고 녹화는 꺼진다', !!r2.error && !(await recOn(sw)), JSON.stringify(r2));
      check('저장이 막힘 — 크기 · 원인을 남긴다', hasWarn(w2, /녹화를 클립으로 저장하지 못했다.*"size":\d+.*Array buffer allocation failed/), w2.join(' | '));
      check('저장이 막힘 — 녹화가 남아 있다(잃지 않음)', (await recdb(sw)).left === 1 && (await clipsOf(sw)).length === 1, JSON.stringify(await recdb(sw)));
      const n2 = await T<number>(sw, 'recoverRec', '시험');
      const c2 = (await clipsOf(sw)).find((c) => c.url === SITE + 'two');
      check('다음에 — 남은 녹화가 그 주소에 저장된다', n2 === 1 && !!c2 && (await recdb(sw)).left === 0, JSON.stringify({ n2, db: await recdb(sw) }));

      // 3 offscreen 이 죽음 — 넣어 둔 조각으로 저장
      await T(sw, 'toggleRec', t2.id);
      await wait(1500);
      await sw.evaluate(() => chrome.offscreen.closeDocument());
      await takeWarns(sw);
      const r3 = await T<{ on?: boolean; error?: string }>(sw, 'toggleRec', t2.id);
      const w3 = await takeWarns(sw);
      const c3 = await until(async () => ((await clipsOf(sw)).filter((c) => c.url === SITE + 'two').length === 2 ? true : null), 5000);
      check('offscreen 이 죽어도 — 넣어 둔 조각으로 저장', r3.on === false && !!c3, JSON.stringify(r3));
      check('offscreen 이 죽음 — 기록', hasWarn(w3, /offscreen 이 답하지 않았다/), w3.join(' | '));

      // 4 끝나지 않은 조각(크롬이 꺼짐 · ↻) — 다시 켤 때 그 주소에 저장
      await T(sw, 'toggleRec', t2.id);
      await wait(1500);
      await sw.evaluate(async () => {
        await chrome.offscreen.closeDocument();
        await chrome.storage.session.remove('rec'); // 크롬을 껐다 켠 것과 같다(session 이 빈다)
      });
      const before4 = (await recdb(sw)).chunks;
      const n4 = await T<number>(sw, 'recoverRec', 'onStartup');
      check('끝나지 않은 조각 — 다시 켤 때 클립으로', before4 > 0 && n4 === 1 && (await clipsOf(sw)).filter((c) => c.url === SITE + 'two').length === 3 && JSON.stringify(await recdb(sw)) === '{"chunks":0,"left":0}', JSON.stringify({ before4, n4, db: await recdb(sw) }));
    },
  },
  {
    name: 'ext-recfail',
    kind: 'ext',
    files,
    async run() {
      const { url: SITE, server } = await serve('example/proto', true);
      const TITLE = 'TerrRecTarget';
      const e = await launchExt(undefined, { allowlist: false, args: [`--auto-select-tab-capture-source-by-title=${TITLE}`] });
      onCleanup(() => server.close());
      const sw = e.sw;
      await hookWarns(sw);
      const origin = new URL(SITE).origin;
      const page = await e.ctx.newPage();
      await page.goto(SITE + 'start', { waitUntil: 'load' });
      await page.evaluate((t) => (document.title = t), TITLE);
      await wait(1000);
      const id = await tabOf(sw, SITE + 'start');
      await T(sw, 'enableSite', origin, id);
      await until(() => state(sw, id), 5000);

      const panel = await e.ctx.newPage();
      const logs: string[] = [];
      panel.on('console', (m) => m.type() === 'warning' && logs.push(m.text()));
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await until(() => panel.evaluate(() => !document.getElementById('link')!.hidden), 5000);
      // 조각 넣기가 한 번 막힌다 (디스크 가득 · IndexedDB 오류)
      await panel.evaluate(() => {
        const p = IDBObjectStore.prototype as unknown as { add: (...a: unknown[]) => unknown };
        const orig = p.add;
        let n = 0;
        p.add = function (this: IDBObjectStore, ...a: unknown[]) {
          if (this.name === 'chunks' && n++ === 1) throw new DOMException('QuotaExceededError 시험', 'QuotaExceededError');
          return orig.apply(this, a);
        };
      });
      await panel.click('#rec');
      const on = await until(async () => ((await recOn(sw)) ? true : null), 8000);
      check('화면 공유 녹화 시작', !!on);
      for (let i = 0; i < 5; i++) {
        await page.mouse.move(300 + i * 60, 300, { steps: 3 });
        await wait(350);
      }
      // 다른 페이지로 갔다가 탭을 닫는다 — 공유가 끝나 거기까지 저장, 시작한 주소에
      await page.evaluate(() => history.pushState(null, '', '/elsewhere'));
      await page.close();
      const c = await until(async () => {
        const l = await clipsOf(sw);
        return l.length === 1 ? l[0] : null;
      }, 10000);
      check('녹화하던 탭을 닫음 — 시작한 주소에 클립', c?.url === SITE + 'start' && (c.clips?.[0]?.ms ?? 0) > 1000, JSON.stringify(c ? { url: c.url, clip: c.clips?.[0] } : null));
      check('녹화하던 탭을 닫음 — 녹화 꺼짐', !(await recOn(sw)));
      await wait(300);
      check('조각 넣기가 막힘 — 몇 번째 · 크기 · 원인을 남긴다', logs.some((x) => /화면 공유 녹화 조각을 넣지 못했다/.test(x)), logs.join(' | '));
      check('조각 넣기가 막힘 — 끝날 때 넣지 못한 수를 남긴다', logs.some((x) => /넣지 못한 조각/.test(x)), logs.join(' | '));
      check('저장 뒤 — 녹화 조각 저장소가 비었다', JSON.stringify(await recdb(sw)) === '{"chunks":0,"left":0}', JSON.stringify(await recdb(sw)));
      // chrome:// 에서 녹화 단축키 — 크롬이 담기를 거절한다(허용 목록 없이 = 실제). 녹화되지 않고 기록
      const cp = await e.ctx.newPage();
      await cp.goto('chrome://version').catch(() => null);
      const cid = await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.startsWith('chrome://version'))?.id ?? -1);
      await takeWarns(sw);
      await T(sw, 'command', 'record', await tabObj(sw, cid));
      const w5 = await takeWarns(sw);
      check('chrome:// 에서 녹화 단축키 — 녹화되지 않는다', cid > 0 && !(await recOn(sw)), JSON.stringify({ cid, url: cp.url(), on: await recOn(sw) }));
      check('chrome:// 에서 녹화 단축키 — 원인을 남긴다', hasWarn(w5, /녹화 \(단축키\) — 되지 않았다/) && hasWarn(w5, /chrome:\/\/version/), w5.join(' | '));
    },
  },
];
