/* 크롬 확장 그림 · 영상 자리 스모크 — 크롬이 찍기를 거절할 때, 예전에 깨져 저장된 자리가 있을 때
 *   (2026-12-16 실제 사용자 데이터: 찍기 거절 → { error } 가 찍은 화면 자리에 저장 → 저장이 "No key or key range specified" 로 막힘)
 *   케이스: 찍기 성공 · 찍기 거절(크롬 문구 그대로) · 깨진 shot · sha 없는 clip · sha 없는 image 섞임 · 고칠 때 깨진 image ·
 *   깨진 채로 저장(내보내기) · 고치기(repairRefs) 뒤 글 · 성한 그림은 그대로 · 고칠 것이 없으면 그대로 */
import { readFileSync } from 'node:fs';
import { parseManna } from '../../packages/core/src';
import { serve } from './ext.spec';
import { check, launchExt, until, wait, type ExtCtx, type Spec } from './lib';

type Ref = { sha?: string; error?: string; w?: number; h?: number; box?: unknown };
type Saved = { id: string; title?: string; body: string; shot?: Ref; clips?: Ref[]; images?: Ref[]; history: { field: string }[] };

const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<T>;
const tabId = (e: ExtCtx, url: string) => e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, url);
const state = (e: ExtCtx, id: number) => e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [id] as const) as Promise<{ pop: boolean } | null>;
/** 깨진 것을 저장소에 바로 넣는다 — 예전 판이 남긴 모양 그대로 (save() 는 이제 거른다) */
const putRaw = (e: ExtCtx, c: object) =>
  e.sw.evaluate(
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
    c,
  );
const REFUSED = "Either the '<all_urls>' or 'activeTab' permission is required.";

async function target(page: import('playwright-core').Page) {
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

export const extRefsSpecs: Spec[] = [
  {
    name: 'ext-refs',
    kind: 'ext',
    files: [/^apps\/extension\/src\/(background|content|export|jira|shared|db|panel)\.ts$/, /^scripts\/build-extension\.ts$/, /^tests\/smoke\/ext-refs\.spec\.ts$/],
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => server.close());
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(800);
      const origin = new URL(SITE).origin;
      const root = origin + new URL(SITE).pathname;
      const id = await tabId(e, origin);
      await sw(e, 'enableSite', origin, id);
      await until(() => state(e, id), 5000);
      const t = await target(page);
      if (!t) return check('고를 요소', false, '화면 위쪽에 글이 있는 작은 요소가 없다');

      const compose = async (title: string) => {
        await page.mouse.move(t.x, t.y);
        await page.keyboard.down('Alt');
        await page.mouse.click(t.x, t.y);
        await page.keyboard.up('Alt');
        await until(async () => (await state(e, id))?.pop, 5000);
        await page.keyboard.type(title);
        await page.keyboard.press('Tab');
        await page.keyboard.type(`${title} 본문`);
        await page.keyboard.press('Control+Enter');
        return until(async () => (await sw<Saved[]>(e, 'list', root)).find((c) => c.title === title), 15000);
      };

      // 1 찍기 성공 — 찍은 화면이 붙는다 (대조)
      const ok = await compose('찍기 성공');
      check('찍기 성공 — 찍은 화면(sha · 크기 · 상자)', !!ok?.shot?.sha && (ok.shot.w ?? 0) > 100 && !!ok.shot.box && !ok.shot.error, JSON.stringify(ok?.shot));

      // 2 찍기 거절 — 크롬 문구 그대로 거절하게 하고 단다 → 페이지를 직접 그린 화면(shot.ts)이 붙고, 오류 글은 들어가지 않는다
      await e.sw.evaluate((m) => {
        (globalThis as unknown as { __cap: unknown }).__cap = chrome.tabs.captureVisibleTab;
        (chrome.tabs as unknown as { captureVisibleTab: unknown }).captureVisibleTab = () => Promise.reject(new Error(m));
      }, REFUSED);
      const no = await compose('찍기 거절');
      check('찍기 거절 — Comment 는 저장된다', !!no && no.body === '찍기 거절 본문', JSON.stringify(no));
      check('찍기 거절 — 그린 화면(sha · 크기 · 상자)이 붙고 오류 글은 들어가지 않는다', !!no?.shot?.sha && (no.shot.w ?? 0) > 100 && !!no.shot.box && no.shot.error === undefined && no.shot.sha !== ok?.shot?.sha, JSON.stringify(no?.shot));
      await e.sw.evaluate(() => {
        (chrome.tabs as unknown as { captureVisibleTab: unknown }).captureVisibleTab = (globalThis as unknown as { __cap: unknown }).__cap;
      });

      // 3 예전 판이 남긴 깨진 자리 — shot { error, box } · sha 없는 clip · 성한 image 와 sha 없는 image 섞임
      const good = ok!.shot!.sha!;
      const now = new Date().toISOString();
      const base = { version: 1, author: '', createdAt: now, updatedAt: now, replies: [], history: [], page: root, url: SITE };
      await putRaw(e, { ...base, id: 'bad-shot', title: '깨진 찍은 화면', body: '글은 남는다', shot: { error: REFUSED, box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } } });
      await putRaw(e, { ...base, id: 'bad-clip', title: '깨진 영상', body: '영상 자리', clips: [{ id: 'k1', type: 'video/webm', ms: 1000, w: 10, h: 10, author: '', at: now }] });
      await putRaw(e, { ...base, id: 'mixed-img', title: '섞인 그림', body: '그림 둘', images: [{ sha: good, type: 'image/jpeg', w: 10, h: 10 }, { type: 'image/png', w: 1, h: 1 }] });

      // 4 깨진 채로 저장 — 내보내기가 막히지 않는다 (이번 고장)
      const panel = await e.ctx.newPage();
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await until(() => panel.evaluate(() => !!document.getElementById('l-path')?.textContent), 5000);
      await panel.evaluate(() => {
        (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = undefined;
      });
      const [dl] = await Promise.all([
        panel.waitForEvent('download', { timeout: 20000 }).catch(() => null),
        (async () => {
          await panel.click('#save');
          await panel.click('#save-now');
        })(),
      ]);
      const msg = (await until(async () => (await panel.textContent('#msg'))?.trim() || null, 8000)) ?? '';
      check('깨진 자리가 있어도 저장된다(오류 없음)', !!dl && msg.startsWith('내려받음') && !msg.includes('No key'), msg);
      if (dl) {
        const { doc } = parseManna(readFileSync((await dl.path())!, 'utf8'));
        const anns = doc.screens.flatMap((s) => s.annotations);
        const by = (title: string) => anns.find((a) => a.title === title);
        check('저장한 파일 — Comment 다섯 개 모두', anns.length === 5, String(anns.length));
        check('저장한 파일 — 깨진 찍은 화면은 빼고 글은 그대로', !!by('깨진 찍은 화면') && !by('깨진 찍은 화면')!.shot && by('깨진 찍은 화면')!.body === '글은 남는다');
        check('저장한 파일 — sha 없는 영상은 뺀다', !!by('깨진 영상') && !by('깨진 영상')!.clips?.length);
        check('저장한 파일 — 섞인 그림은 성한 것만', by('섞인 그림')?.images?.length === 1 && by('섞인 그림')!.images![0]!.sha === good, JSON.stringify(by('섞인 그림')?.images));
        check('저장한 파일 — 성한 찍은 화면은 그대로', by('찍기 성공')?.shot?.sha === good);
      }

      // 5 고치기 — 깨진 자리만 걷고 글 · 성한 그림은 그대로, 다시 하면 고칠 것이 없다
      const n = await sw<number>(e, 'repairRefs');
      check('고치기 — 깨진 Comment 세 개', n === 3, String(n));
      const after = await sw<Saved[]>(e, 'list', root);
      const a = (cid: string) => after.find((c) => c.id === cid);
      check('고친 뒤 — 깨진 찍은 화면 자리 없음 · 글 그대로', !!a('bad-shot') && a('bad-shot')!.shot === undefined && a('bad-shot')!.body === '글은 남는다');
      check('고친 뒤 — sha 없는 영상 자리 없음', !!a('bad-clip') && a('bad-clip')!.clips === undefined);
      check('고친 뒤 — 섞인 그림은 성한 것만', a('mixed-img')?.images?.length === 1 && a('mixed-img')!.images![0]!.sha === good);
      check('고친 뒤 — 성한 Comment 는 그대로', a(ok!.id)?.shot?.sha === good);
      check('고치기 — 두 번째는 고칠 것이 없다', (await sw<number>(e, 'repairRefs')) === 0);

      // 6 고칠 때 깨진 그림이 섞여 오면 — 성한 것만 남긴다
      // 패널(확장 페이지)에서 보낸다 — service worker 는 자기에게 보낸 메시지를 받지 않는다
      const up = await panel
        .evaluate(([cid, sha]) => chrome.runtime.sendMessage({ t: 'update', id: cid, images: [{ sha, type: 'image/jpeg', w: 10, h: 10 }, { error: 'x' }] }), [no!.id, good] as const)
        .catch((x: Error) => x.message);
      const upd = (await sw<Saved[]>(e, 'list', root)).find((c) => c.id === no!.id);
      check('고칠 때 깨진 그림 — 성한 것만', upd?.images?.length === 1 && upd.images[0]!.sha === good, JSON.stringify({ up, imgs: upd?.images }));

      // 7 고친 뒤 다시 저장 — 막히지 않는다
      await panel.evaluate(() => (document.getElementById('msg')!.textContent = ''));
      const [dl2] = await Promise.all([panel.waitForEvent('download', { timeout: 20000 }).catch(() => null), panel.keyboard.press('Control+s')]);
      const msg2 = (await until(async () => (await panel.textContent('#msg'))?.trim() || null, 8000)) ?? '';
      check('고친 뒤 다시 저장', !!dl2 && msg2.startsWith('내려받음'), msg2);
    },
  },
];
