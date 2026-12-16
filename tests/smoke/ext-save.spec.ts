/* 크롬 확장 저장(지금 사이트 → .terr.html 한 장) 스모크 — 실패 · 경계 케이스
 *   그림 · 영상: 저장소에 없는 sha(찍은 화면 · 영상 · 그림) · Blob 이 아닌 값 · 성한 것 섞임 · 깨진 것만 있는 Comment → 그 자리만 빼고 저장, 경고에 sha · Comment id
 *   메모: 친 지 100ms 안에 Ctrl+S → 파일에 들어간다 · 본문 빈 메모는 노트 탭이 아니다 · 저장소 쓰기 실패 → 경고 · 패널을 닫았다 열면 들어간다
 *   단축키: 한글 입력(e.key 'ㄴ', e.code 'KeyS') · 누르고 있어 반복(e.repeat) · 연타 → 한 번
 *   파일: 쓰기 권한 잃음 → 다시 묻는다 · 고르기 실패(AbortError 아님) → 내려받기 · 예전 링크 열쇠로 기억한 파일에 쓰기 실패 → 그 열쇠를 잊는다
 *   저장 뒤 버전 · 작성자 기억 실패 → 저장은 성공 · 고르는 동안 탭을 바꿔도 누른 사이트를 저장 · 빈 사이트
 *   큰 영상: 13MB(읽기 조각 12MB 를 넘는다) 되읽어 바이트 같음 · 450MB → 파일이 만들어진다(글 한 줄로 만들면 V8 한계로 막혔다) */
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { decodeBlob, parseManna } from '../../packages/core/src';
import { serve } from './ext.spec';
import { check, launchExt, until, wait, type ExtCtx, type Spec } from './lib';

type Ref = { sha: string; type?: string; w?: number; h?: number };
type Saved = { id: string; title?: string; body: string };

const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<T>;
const tabId = (e: ExtCtx, url: string) => e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, url);

/* 패널 쪽 가짜 — 파일 고르기(OPFS 의 진짜 핸들) · 쓰기 횟수 · 쓰기 실패 · 권한 · sendMessage { error }.
 * 모드는 localStorage: pickMode(''·cancel·throw·slow) · writeMode(''·fail) · perm(''·prompt) */
const STUB = `(() => {
  const w = window;
  if (w.__stubbed) return;
  w.__stubbed = true;
  const ls = localStorage;
  w.showSaveFilePicker = async (o) => {
    ls.setItem('picks', String(Number(ls.getItem('picks') || 0) + 1));
    ls.setItem('pickOpts', JSON.stringify(o));
    const mode = ls.getItem('pickMode') || '';
    if (mode === 'cancel') throw new DOMException('The user aborted a request.', 'AbortError');
    if (mode === 'throw') throw new DOMException('Must be handling a user gesture to show a file picker.', 'SecurityError');
    if (mode === 'slow') await new Promise((r) => (w.__go = r));
    return (await navigator.storage.getDirectory()).getFileHandle(o.suggestedName, { create: true });
  };
  const cw = FileSystemFileHandle.prototype.createWritable;
  FileSystemFileHandle.prototype.createWritable = async function (...a) {
    ls.setItem('writes', String(Number(ls.getItem('writes') || 0) + 1));
    if (ls.getItem('writeMode') === 'fail') throw new Error('디스크 가득');
    return cw.apply(this, a);
  };
  FileSystemHandle.prototype.queryPermission = async () => ls.getItem('perm') || 'granted';
  FileSystemHandle.prototype.requestPermission = async () => (ls.getItem('perm') ? 'denied' : 'granted');
  w.__realSend = chrome.runtime.sendMessage.bind(chrome.runtime);
  w.__fail = [];
  chrome.runtime.sendMessage = (m, ...a) => (m && w.__fail.includes(m.t) ? Promise.resolve({ error: '시험 실패' }) : w.__realSend(m, ...a));
})();`;

/** 큰 파일에 그 글이 있는가 — 통째로 읽지 않고 조각으로 */
function fileHas(path: string, needle: string): boolean {
  const n = Buffer.from(needle);
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(16 * 1048576 + n.length);
  try {
    for (let at = 0, got = 0; ; at += got - n.length) {
      got = readSync(fd, buf, 0, buf.length, at);
      if (got <= 0) return false;
      if (buf.subarray(0, got).includes(n)) return true;
      if (got < buf.length) return false;
    }
  } finally {
    closeSync(fd);
  }
}

export const extSaveSpecs: Spec[] = [
  {
    name: 'ext-save',
    kind: 'ext',
    files: [/^apps\/extension\/src\/(panel|export|files|memos|db)\.ts$/, /^packages\/core\/src\/(codec|manna-file)\.ts$/, /^tests\/smoke\/ext-save\.spec\.ts$/],
    async run() {
      const s1 = await serve('example/proto');
      const s2 = await serve('example/proto');
      const s3 = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => [s1, s2, s3].forEach((x) => x.server.close()));
      const SITE = s1.url;
      const origin = new URL(SITE).origin;
      const root = origin + new URL(SITE).pathname;
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(600);
      await sw(e, 'enableSite', origin, await tabId(e, origin));

      // 그림 · 영상 — 성한 것 · 저장소에 없는 것 · Blob 이 아닌 것
      const GOOD = '1'.repeat(64);
      const MISS_IMG = 'a'.repeat(64);
      const MISS_CLIP = 'b'.repeat(64);
      const MISS_SHOT = 'd'.repeat(64);
      const NOT_BLOB = 'c'.repeat(64);
      await e.sw.evaluate(([g, nb]) => {
        const t = (self as unknown as { __terr: { putBlob: (b: unknown) => Promise<void> } }).__terr;
        return Promise.all([t.putBlob({ sha: g, type: 'image/png', data: new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: 'image/png' }) }), t.putBlob({ sha: nb, type: 'image/png', data: '깨진 값' })]);
      }, [GOOD, NOT_BLOB] as const);
      const img = (sha: string): Ref => ({ sha, type: 'image/png', w: 4, h: 4 });
      const mixed = await sw<Saved>(e, 'save', { url: SITE, page: root, title: '섞임', body: '글은 남는다', images: [img(GOOD), img(MISS_IMG)], clips: [{ id: 'k', sha: MISS_CLIP, type: 'video/webm', ms: 10, w: 2, h: 2, author: '', at: '' }], shot: { sha: MISS_SHOT, w: 10, h: 10 } });
      const broken = await sw<Saved>(e, 'save', { url: SITE, page: root, title: '깨진 것만', body: '깨진 것만 본문', images: [img(NOT_BLOB)] });
      const plain = await sw<Saved>(e, 'save', { url: SITE, page: root, title: '글만', body: '글' });
      const g1 = await sw<{ id: string }>(e, 'addGroup', origin, '사이트1 그룹');

      const panel = await e.ctx.newPage();
      const warns: string[] = [];
      const errors: string[] = [];
      panel.on('console', (m) => void (m.type() === 'warning' && warns.push(m.text())));
      panel.on('pageerror', (x) => errors.push(x.message));
      await panel.addInitScript({ content: STUB });
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await until(() => panel.$(`.card[data-id="${plain.id}"]`), 5000);
      const ls = (k: string, v?: string) => panel.evaluate(([a, b]) => (b == null ? localStorage.getItem(a!) : (localStorage.setItem(a!, b), b)), [k, v ?? null] as const);
      const num = async (k: string) => Number((await ls(k)) || 0);
      const msg = async () => (await panel.textContent('#msg')) ?? '';
      const clearMsg = () => panel.evaluate(() => void (document.getElementById('msg')!.textContent = ''));
      const nextMsg = async () => (await until(async () => (await msg()) || null, 20000)) ?? '';
      const opfs = (n: string) => panel.evaluate(async (x) => (await (await (await navigator.storage.getDirectory()).getFileHandle(x)).getFile()).text(), n);
      const warned = (...parts: string[]) => until(() => warns.find((w) => w.startsWith('테라리움: ') && parts.every((p) => w.includes(p))) ?? null, 5000);
      const title1 = (await page.title()).trim();

      // 1 없는 · 깨진 그림 · 영상 — 그 자리만 빼고 저장 (예전엔 하나라도 없으면 저장이 통째로 막혔다)
      await clearMsg();
      await panel.click('#save');
      await panel.click('#save-now');
      const m1 = await nextMsg();
      const f1 = `${title1}_v0.1.terr.html`;
      check('없는 그림 · 영상이 있어도 저장된다', m1.startsWith(`저장 — ${f1}`), m1);
      for (const [sha, kind] of [[MISS_IMG, 'image'], [MISS_CLIP, 'clip'], [MISS_SHOT, 'shot']] as const)
        check(`경고 — 저장소에 없는 ${kind}: sha · Comment id`, !!(await warned('그림 · 영상 자리를 문서에서 뺌', `sha=${sha}`, `comment=${mixed.id}`, `kind=${kind}`, '저장소에 없음')));
      check('경고 — Blob 이 아닌 값: sha · Comment id · 까닭', !!(await warned(`sha=${NOT_BLOB}`, `comment=${broken.id}`, 'Blob 이 아님')));
      const d1 = parseManna(await opfs(f1));
      const a1 = d1.doc.screens.flatMap((s) => s.annotations);
      const by = (id: string) => a1.find((a) => a.id === id);
      check('저장한 파일 — Comment 셋 모두 · 글 그대로', a1.length === 3 && by(mixed.id)?.body === '글은 남는다' && by(broken.id)?.body === '깨진 것만 본문');
      check('저장한 파일 — 섞인 것은 성한 그림만 · 없는 영상 · 찍은 화면 자리는 없다', JSON.stringify(by(mixed.id)?.images?.map((i) => i.sha)) === JSON.stringify([GOOD]) && !by(mixed.id)?.clips && !by(mixed.id)?.shot, JSON.stringify(by(mixed.id)));
      check('저장한 파일 — 깨진 것만 있던 Comment 는 그림 자리 없이', !by(broken.id)?.images);
      check('저장한 파일 — 블롭은 성한 것만 · 문서가 없는 블롭을 가리키지 않는다', d1.blobs.size === 1 && d1.blobs.has(GOOD) && [MISS_IMG, MISS_CLIP, MISS_SHOT, NOT_BLOB].every((x) => !d1.blobs.has(x)), [...d1.blobs.keys()].join());
      check('저장소의 Comment 는 그대로(파일에서만 뺀다)', (await sw<{ id: string; images?: Ref[] }[]>(e, 'list', root)).find((c) => c.id === mixed.id)?.images?.length === 2);

      // 2 메모 — 본문 빈 메모는 노트 탭이 아니다. 친 지 100ms 안에 Ctrl+S → 친 글이 파일에
      await panel.click('#memos .memo-add');
      await until(() => panel.$('#memos .cm-content'), 3000);
      await panel.click('#memos .memo-add');
      await until(async () => (await panel.$$('#memos .memo-tab')).length === 2, 3000);
      await panel.click('#memos .cm-content');
      await panel.keyboard.type('방금 친 메모 글');
      const w0 = await num('writes');
      await clearMsg();
      await panel.keyboard.press('Control+s');
      const m2 = await nextMsg();
      const d2 = parseManna(await opfs(f1)).doc.screens[0]!;
      const notes = [d2.notes, ...(d2.moreNotes ?? []).map((n) => n.body)];
      check('메모 — 친 지 100ms 안에 Ctrl+S 해도 친 글이 파일에', m2.startsWith('저장 —') && notes.includes('방금 친 메모 글') && (await num('writes')) === w0 + 1, JSON.stringify({ m2, notes }));
      check('메모 — 본문 빈 메모는 노트 탭이 아니다', notes.length === 1 && d2.notesTitle === '메모 2', JSON.stringify({ t: d2.notesTitle, more: d2.moreNotes }));

      // 3 단축키 — 한글 입력(e.key 'ㄴ'), 누르고 있어 반복, 연타
      type Key = { key: string; code: string; ctrlKey: boolean; repeat?: boolean };
      const key = (o: Key) => panel.evaluate((x: Key) => { const ev = new KeyboardEvent('keydown', { ...x, bubbles: true, cancelable: true }); document.body.dispatchEvent(ev); return ev.defaultPrevented; }, o);
      const w1 = await num('writes');
      await clearMsg();
      const ime = await key({ key: 'ㄴ', code: 'KeyS', ctrlKey: true });
      const m3 = await nextMsg();
      check('Ctrl+S 한글 입력(ㄴ · KeyS) — 크롬 저장 창을 막고 저장', ime && m3.startsWith('저장 —') && (await num('writes')) === w1 + 1, `${ime} · ${m3}`);
      const rep = await key({ key: 's', code: 'KeyS', ctrlKey: true, repeat: true });
      await wait(1200);
      check('Ctrl+S 누르고 있어 반복 — 막기만 하고 저장하지 않는다', rep && (await num('writes')) === w1 + 1, String(await num('writes')));
      await panel.evaluate(() => {
        for (let i = 0; i < 3; i++) document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await until(async () => (await num('writes')) > w1 + 1, 8000);
      await wait(1500);
      check('Ctrl+S 연타 — 한 번만 저장', (await num('writes')) === w1 + 2, String((await num('writes')) - w1));
      check('Ctrl+S 연타 — 건너뛴 것은 경고로', !!(await warned('앞의 저장이 아직 끝나지 않아')));

      // 키를 위로 올리지 않는 칸(그룹 이름)에서도 Ctrl+S 는 저장
      await panel.click('#g-add');
      await until(() => panel.$('.name-in'), 3000);
      await panel.focus('.name-in');
      const w3 = await num('writes');
      await clearMsg();
      await panel.keyboard.press('Control+s');
      const m3b = await nextMsg();
      check('Ctrl+S — 그룹 이름 칸 안에서도 저장', m3b.startsWith('저장 —') && (await num('writes')) === w3 + 1, m3b);
      await panel.press('.name-in', 'Escape');

      // 4 파일에 쓴 뒤 버전 · 작성자 기억 실패 — 저장은 성공(결과 줄은 저장)
      await panel.evaluate(() => {
        const st = chrome.storage.local as unknown as { set: (o: object) => Promise<void>; __set?: unknown };
        st.__set = st.set.bind(chrome.storage.local);
        st.set = (o: object) => ('exportVersions' in o ? Promise.reject(new Error('저장소 가득')) : (st.__set as (o: object) => Promise<void>)(o));
        (window as unknown as { __fail: string[] }).__fail = ['setSig'];
      });
      await clearMsg();
      await panel.click('#save');
      await panel.fill('#ex-author', '새 작성자');
      await panel.click('#save-now');
      const m4 = await nextMsg();
      check('버전 · 작성자 기억 실패 — 저장은 성공', m4.startsWith(`저장 — ${f1}`) && !(await panel.$eval('#msg', (x) => x.classList.contains('is-err'))), m4);
      check('버전 기억 실패 — 경고', !!(await warned('버전을 기억하지 못함', '저장소 가득')));
      check('작성자 기억 실패 — 경고', !!(await warned('작성자를 기억하지 못함', '시험 실패')));
      check('작성자 — 파일에는 들어간다', parseManna(await opfs(f1)).doc.changelog.at(-1)?.author === '새 작성자');
      await panel.evaluate(() => {
        const st = chrome.storage.local as unknown as { set: unknown; __set?: unknown };
        st.set = st.__set;
        (window as unknown as { __fail: string[] }).__fail = [];
      });

      // 5 쓰기 권한을 잃으면 — 경고 · 다시 묻는다
      const p0 = await num('picks');
      await ls('perm', 'prompt');
      await clearMsg();
      await panel.keyboard.press('Control+s');
      const m5 = await nextMsg();
      await ls('perm', '');
      check('쓰기 권한 잃음 — 다시 묻고 저장', (await num('picks')) === p0 + 1 && m5.startsWith('저장 —'), `${(await num('picks')) - p0} · ${m5}`);
      check('쓰기 권한 잃음 — 경고', !!(await warned('쓰기 권한 없음', 'query=prompt', 'request=denied')));

      // 6 고르기가 막히면(AbortError 아님) — 경고 · 내려받기
      await ls('pickMode', 'throw');
      await clearMsg();
      await panel.click('#save');
      const [dl6] = await Promise.all([panel.waitForEvent('download', { timeout: 15000 }).catch(() => null), panel.click('#save-as')]);
      const m6 = await nextMsg();
      await ls('pickMode', '');
      check('고르기 막힘 — 내려받기 · 까닭', !!dl6 && m6.includes('파일에 쓰지 못했습니다') && m6.includes('내려받음'), m6);
      check('고르기 막힘 — 경고', !!(await warned('파일을 고르지 못함', 'SecurityError')));

      // 7 예전 링크 열쇠로 기억한 파일 — 쓰다 실패하면 그 열쇠를 잊는다(다음엔 다시 묻는다)
      await panel.evaluate(async ([o, r]) => {
        const h = await (await navigator.storage.getDirectory()).getFileHandle('예전.terr.html', { create: true });
        await new Promise<void>((ok, no) => {
          const q = indexedDB.open('terrarium-files', 1);
          q.onsuccess = () => {
            const tx = q.result.transaction('handles', 'readwrite');
            tx.objectStore('handles').delete(o!);
            tx.objectStore('handles').put(h, r!);
            tx.oncomplete = () => ok();
            tx.onerror = () => no(tx.error);
          };
        });
      }, [origin, root] as const);
      await panel.reload();
      await page.bringToFront();
      await until(() => panel.$(`.card[data-id="${plain.id}"]`), 5000);
      check('예전 링크 열쇠 — 저장 메뉴에 그 파일', await (async () => { await panel.click('#save'); return (await until(async () => (await panel.textContent('#save-file')) === '예전.terr.html' || null, 3000)) === true; })());
      await panel.keyboard.press('Escape');
      await ls('writeMode', 'fail');
      await clearMsg();
      const [dl7] = await Promise.all([panel.waitForEvent('download', { timeout: 15000 }).catch(() => null), panel.keyboard.press('Control+s')]);
      const m7 = await nextMsg();
      await ls('writeMode', '');
      check('예전 열쇠의 파일에 쓰기 실패 — 내려받기 · 까닭', !!dl7 && m7.includes('디스크 가득'), m7);
      check('예전 열쇠의 파일에 쓰기 실패 — 경고(열쇠 · 파일)', !!(await warned('파일에 쓰지 못함', root, '예전.terr.html', '디스크 가득')));
      const kept = await panel.evaluate((r) => new Promise((ok) => { const q = indexedDB.open('terrarium-files', 1); q.onsuccess = () => { const g = q.result.transaction('handles').objectStore('handles').get(r); g.onsuccess = () => ok(!!g.result); }; }), root);
      check('예전 열쇠의 파일 — 잊는다', kept === false);
      const p7 = await num('picks');
      await clearMsg();
      await panel.keyboard.press('Control+s');
      const m7b = await nextMsg();
      check('잊은 뒤 — 다시 묻는다', (await num('picks')) === p7 + 1 && m7b.startsWith('저장 —'), m7b);

      // 8 빈 사이트 — Comment · 메모 없이도 한 장. 9 고르는 동안 다른 사이트로 가도 누른 사이트를 저장
      const SITE2 = s2.url;
      const origin2 = new URL(SITE2).origin;
      const page2 = await e.ctx.newPage();
      await page2.goto(SITE2, { waitUntil: 'load' });
      await page2.bringToFront();
      await until(() => panel.evaluate((h) => document.getElementById('l-path')!.textContent!.includes(h), new URL(SITE2).host), 5000);
      await clearMsg();
      await panel.click('#save');
      await panel.click('#save-as');
      const m8 = await nextMsg();
      const f8 = JSON.parse((await ls('pickOpts')) ?? '{}').suggestedName as string;
      const d8 = parseManna(await opfs(f8)).doc;
      check('빈 사이트 — 저장된다(Comment 0)', m8.startsWith(`저장 — ${f8} · Comment 0`) && d8.screens[0]!.annotations.length === 0 && !d8.meta.groups, m8);
      await sw<Saved>(e, 'save', { url: SITE2, page: origin2 + '/', title: '사이트2 Comment', body: '' });
      await sw(e, 'addGroup', origin2, '사이트2 그룹');
      await page.bringToFront();
      await until(() => panel.$(`.card[data-id="${plain.id}"]`), 5000);
      await ls('pickMode', 'slow');
      const p9 = await num('picks');
      await clearMsg();
      await panel.click('#save');
      await panel.click('#save-as');
      await until(async () => (await num('picks')) === p9 + 1, 5000);
      await page2.bringToFront();
      await until(() => panel.evaluate((h) => document.getElementById('l-path')!.textContent!.includes(h), new URL(SITE2).host), 5000);
      await panel.evaluate(() => (window as unknown as { __go: () => void }).__go());
      const m9 = await nextMsg();
      await ls('pickMode', '');
      const f9 = JSON.parse((await ls('pickOpts')) ?? '{}').suggestedName as string;
      const d9 = parseManna(await opfs(f9)).doc;
      const a9 = d9.screens[0]!.annotations.map((a) => a.title);
      check('고르는 동안 다른 사이트로 — 누른 사이트의 Comment · 그룹 · 제목', m9.startsWith('저장 —') && a9.includes('글만') && !a9.includes('사이트2 Comment') && JSON.stringify(d9.meta.groups?.map((g) => g.id)) === JSON.stringify([g1.id]) && d9.meta.title === title1, JSON.stringify({ m9, a9, g: d9.meta.groups, t: d9.meta.title }));

      // 10 메모 저장소 쓰기 실패 → 경고, 패널을 닫았다 열면 들어간다. 11 친 지 500ms 안에 패널을 닫아도 들어간다
      await page.bringToFront();
      await until(() => panel.$(`.card[data-id="${plain.id}"]`), 5000);
      await until(() => panel.$('#memos .cm-content'), 5000);
      await panel.evaluate(() => {
        const st = chrome.storage.local as unknown as { set: (o: object) => Promise<void>; __set?: unknown };
        st.__set = st.set.bind(chrome.storage.local);
        st.set = (o: object) => ('memos' in o ? Promise.reject(new Error('메모 저장소 가득')) : (st.__set as (o: object) => Promise<void>)(o));
      });
      // 다시 연 패널은 첫 메모를 고른다 — 친 글이 든 "메모 2" 로
      await panel.click('#memos .memo-name:text-is("메모 2")');
      await panel.click('#memos .cm-content');
      await panel.keyboard.press('Control+End');
      await panel.keyboard.type(' 더');
      check('메모 저장 실패 — 경고(메모 · 원인)', !!(await warned('본문을 저장하지 못함', '메모 저장소 가득')));
      const memoBody = () => e.sw.evaluate(async (o) => (((await chrome.storage.local.get('memos')).memos ?? {}) as Record<string, { title: string; body: string }[]>)[o]?.find((m) => m.title === '메모 2')?.body ?? null, origin);
      check('메모 저장 실패 — 저장소에는 아직 없다', (await memoBody()) === '방금 친 메모 글', String(await memoBody()));
      await panel.close();
      const panel2 = await e.ctx.newPage();
      panel2.on('console', (m) => void (m.type() === 'warning' && warns.push(m.text())));
      panel2.on('pageerror', (x) => errors.push(x.message));
      await panel2.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      check('메모 저장 실패 — 다시 열면 남겨 둔 본문이 들어간다', !!(await until(async () => (await memoBody()) === '방금 친 메모 글 더', 6000)), `${await memoBody()} · 남겨 둔 것 ${await panel2.evaluate(() => localStorage.getItem('memoPending'))} · ${warns.slice(-3).join(' | ')}`);
      await until(() => panel2.$('#memos .cm-content'), 5000);
      await panel2.click('#memos .memo-name:text-is("메모 2")');
      await panel2.click('#memos .cm-content');
      await panel2.keyboard.press('Control+End');
      await panel2.keyboard.type('!');
      await panel2.close();
      const panel3 = await e.ctx.newPage();
      panel3.on('pageerror', (x) => errors.push(x.message));
      await panel3.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      check('친 지 500ms 안에 패널을 닫아도 — 다시 열면 들어가 있다', !!(await until(async () => (await memoBody()) === '방금 친 메모 글 더!', 6000)), String(await memoBody()));

      // 12 큰 영상 — 13MB(읽기 조각 12MB 를 넘는다)는 되읽어 바이트가 같다, 450MB 는 파일이 만들어진다(내려받기)
      const SITE3 = s3.url;
      const origin3 = new URL(SITE3).origin;
      const page3 = await e.ctx.newPage();
      await page3.goto(SITE3, { waitUntil: 'load' });
      await page3.bringToFront();
      await until(() => panel3.evaluate((h) => document.getElementById('l-path')!.textContent!.includes(h), new URL(SITE3).host), 5000);
      await panel3.evaluate(() => void ((window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = undefined));
      const putBig = (sha: string, mb: number) =>
        panel3.evaluate(
          async ([s, n]) => {
            const u = new Uint8Array(Math.round((n as number) * 1048576) + 7);
            for (let i = 0; i < u.length; i++) u[i] = (i * 31 + (i >> 11)) & 255;
            const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', u)), (b) => b.toString(16).padStart(2, '0')).join('');
            const data = new Blob([u], { type: 'video/webm' });
            await new Promise<void>((ok, no) => {
              const q = indexedDB.open('terrarium');
              q.onsuccess = () => {
                const tx = q.result.transaction('blobs', 'readwrite');
                tx.objectStore('blobs').put({ sha: s, type: 'video/webm', data });
                tx.oncomplete = () => ok();
                tx.onerror = () => no(tx.error);
              };
            });
            return { hash, size: u.length };
          },
          [sha, mb] as const,
        );
      const MID = '2'.repeat(64);
      const mid = await putBig(MID, 13);
      await sw<Saved>(e, 'save', { url: SITE3, page: origin3 + '/', title: '13MB 영상', body: '', clips: [{ id: 'm', sha: MID, type: 'video/webm', ms: 1, w: 2, h: 2, author: '', at: '' }] });
      await until(() => panel3.$('.card'), 5000);
      const save3 = async () => {
        await panel3.evaluate(() => void (document.getElementById('msg')!.textContent = ''));
        const [dl] = await Promise.all([panel3.waitForEvent('download', { timeout: 240000 }).catch(() => null), panel3.keyboard.press('Control+s')]);
        const m = (await until(async () => (await panel3.textContent('#msg')) || null, 240000)) ?? '';
        return { dl, m, path: dl ? await dl.path().catch(() => null) : null };
      };
      const r12 = await save3();
      let same12 = false;
      if (r12.path) {
        const back = parseManna(readFileSync(r12.path, 'utf8'));
        const bytes = await decodeBlob(back.blobs.get(MID)!);
        same12 = bytes.length === mid.size && createHash('sha256').update(bytes).digest('hex') === mid.hash;
      }
      check('13MB 영상 — 조각으로 써도 되읽은 바이트가 같다', same12 && r12.m.startsWith('내려받음'), `${r12.m}`);
      const BIG = '3'.repeat(64);
      await putBig(BIG, 450);
      await sw<Saved>(e, 'save', { url: SITE3, page: origin3 + '/', title: '450MB 영상', body: '', clips: [{ id: 'g', sha: BIG, type: 'video/webm', ms: 1, w: 2, h: 2, author: '', at: '' }] });
      await until(async () => (await panel3.$$('.card')).length === 2, 5000);
      const warns3: string[] = [];
      panel3.on('console', (m) => void (m.type() === 'warning' && warns3.push(m.text())));
      const t0 = Date.now();
      const r13 = await save3();
      const size = r13.path ? statSync(r13.path).size : 0;
      let head = '';
      let tail = '';
      if (r13.path) {
        const fd = openSync(r13.path, 'r');
        const b = Buffer.alloc(256 * 1024);
        readSync(fd, b, 0, b.length, 0);
        head = b.toString('utf8');
        const t = Buffer.alloc(64 * 1024);
        readSync(fd, t, 0, t.length, size - t.length);
        tail = t.toString('utf8');
        closeSync(fd);
      }
      const docJson = /<script type="application\/json" id="manna-doc">([\s\S]*?)<\/script>/.exec(head)?.[1];
      const titles = docJson ? (JSON.parse(docJson) as { screens: { annotations: { title?: string }[] }[] }).screens[0]!.annotations.map((a) => a.title) : [];
      check('450MB 영상 — 파일이 만들어진다(글 한 줄 한계를 넘지 않는다)', r13.m.startsWith('내려받음') && size > 450 * 1048576 * 4 / 3 && titles.includes('450MB 영상') && head.includes(`id="manna-blob-${MID}"`) && !!r13.path && fileHas(r13.path, `id="manna-blob-${BIG}" data-enc="b64">`) && tail.trimEnd().endsWith('</html>'), `${r13.m} · ${(size / 1048576).toFixed(0)}MB · ${((Date.now() - t0) / 1000).toFixed(0)}초`);
      check('450MB 영상 — 저장 크기 경고', warns3.some((w) => w.includes('그림 · 영상이 큼')), warns3.join(' | '));

      check('패널 오류 없음', errors.length === 0, errors.join(' | '));
    },
  },
];
