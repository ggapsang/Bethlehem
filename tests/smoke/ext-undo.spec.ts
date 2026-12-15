/* 크롬 확장 되돌리기 스모크 — 패널의 Ctrl+Z (undo.ts · undo-key.ts)
 *   지우기 → 같은 id · 번호 · 그룹 · 자리로, 완료 → 되돌림(기록이 남는다), 여러 번 차례로, 글 상자 안에서는 글자 되돌리기,
 *   페이지 창에서 지운 것도 패널에서, 다른 사이트의 것은 건드리지 않는다, 되돌릴 것이 없으면 아무 말도 */
import { serve } from './ext.spec';
import { check, launchExt, until, wait, type ExtCtx, type Spec } from './lib';

type Saved = { id: string; title?: string; body: string; group?: string; createdAt: string; history: { field: string }[]; done?: unknown; jira?: unknown; replies: unknown[] };
type Item = { k: 'c' | 'g'; id: string };
/** 칸 차례와 상관없이 같은가 — IndexedDB · storage 를 오가면 칸 차례가 바뀐다 */
const same = (a: unknown, b: unknown): boolean => {
  const norm = (v: unknown): unknown => (Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])])) : v);
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
};

const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<T>;
const tabId = (e: ExtCtx, url: string) => e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, url);
const popButtons = (e: ExtCtx, id: number) =>
  e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [id] as const) as Promise<{ pop: boolean; buttons: { text: string; x: number; y: number }[] } | null>;

export const extUndoSpecs: Spec[] = [
  {
    name: 'ext-undo',
    kind: 'ext',
    files: [/^apps\/extension\/src\/(undo|undo-key|background|panel|content|shared|order|db)\.ts$/, /^scripts\/build-extension\.ts$/, /^tests\/smoke\/ext-undo\.spec\.ts$/],
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => server.close());
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(800);
      const origin = new URL(SITE).origin;
      const root = origin + new URL(SITE).pathname;
      const tid = await tabId(e, origin);
      await sw(e, 'enableSite', origin, tid);

      // 그룹 하나 · Comment 다섯 — 단 차례 = 번호. 끌어 놓은 차례: 맨 위 [그룹, c4, c1], 그룹 안 [c3, c2, c5]
      const g = await sw<{ id: string }>(e, 'addGroup', root, '묶음');
      const mk = async (title: string, group?: string) => {
        const c = await sw<Saved>(e, 'save', { url: SITE, page: root, title, body: `${title} 본문`, ...(group ? { group } : {}) });
        await wait(15);
        return c;
      };
      const c1 = await mk('하나');
      const c2 = await mk('둘', g.id);
      const c3 = await mk('셋', g.id);
      const c4 = await mk('넷');
      const c5 = await mk('다섯', g.id);
      // 다른 사이트의 Comment — 이 사이트에서 Ctrl+Z 로 건드리지 않는다
      const other = await sw<Saved>(e, 'save', { url: 'https://other.test/p', page: 'https://other.test/p', title: '남의 것', body: '' });
      const lay: Record<string, Item[]> = { '': [{ k: 'g', id: g.id }, { k: 'c', id: c4.id }, { k: 'c', id: c1.id }], [g.id]: [{ k: 'c', id: c3.id }, { k: 'c', id: c2.id }, { k: 'c', id: c5.id }] };
      await e.sw.evaluate(([site, l]) => chrome.storage.local.set({ layout: { [site]: l } }), [origin, lay] as const);

      const panel = await e.ctx.newPage();
      panel.on('dialog', (d) => void d.accept());
      const errors: string[] = [];
      panel.on('pageerror', (x) => errors.push(x.message));
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await until(() => panel.$(`.card[data-id="${c5.id}"]`), 8000);

      const all = () => sw<Saved[]>(e, 'all');
      const get = (id: string) => sw<Saved | undefined>(e, 'get', id);
      const seen = (sel: string) => panel.evaluate((q) => [...document.querySelectorAll(q)].map((c) => `${(c as HTMLElement).dataset.id}:${c.querySelector('.no')?.textContent}`).join('|'), sel);
      const inGroup = `.group[data-id="${g.id}"] > .group-body > .card`;
      const want = (...cs: [Saved, number][]) => cs.map(([c, n]) => `${c.id}:${n}`).join('|');
      const msg = () => panel.textContent('#msg');
      const undo = async () => {
        await panel.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await panel.keyboard.press('Control+z');
      };
      const before = await seen(inGroup);
      check('처음 — 그룹 안 차례 셋 · 둘 · 다섯', before === want([c3, 3], [c2, 2], [c5, 5]), before);

      // 1) 패널에서 지우기 → 그 사이 차례가 다시 쓰여도(끌어 놓기) Ctrl+Z 로 같은 id · 번호 · 그룹 · 자리로
      const full2 = await get(c2.id);
      await panel.click(`.card[data-id="${c2.id}"] .del-ico`);
      await until(async () => !(await get(c2.id)), 3000);
      await until(async () => !(await panel.$(`.card[data-id="${c2.id}"]`)), 3000);
      await e.sw.evaluate(([site, l]) => chrome.storage.local.set({ layout: { [site]: l } }), [origin, { ...lay, [g.id]: [{ k: 'c', id: c3.id }, { k: 'c', id: c5.id }] }] as const);
      await undo();
      const back2 = await until(() => get(c2.id), 3000);
      check('지우기 → Ctrl+Z — Comment 가 통째로 돌아온다(같은 id · 그룹 · 단 시각 · 기록)', !!back2 && same(back2, full2), JSON.stringify(back2));
      const after = await until(async () => ((await seen(inGroup)) === before ? before : null), 3000);
      check('지우기 → Ctrl+Z — 같은 번호 · 같은 자리(셋 · 둘 · 다섯)', after === before, await seen(inGroup));
      const stored = await e.sw.evaluate(([site, gid]) => chrome.storage.local.get('layout').then((r) => (r.layout as Record<string, Record<string, Item[]>>)[site]?.[gid]), [origin, g.id] as const);
      check('지우기 → Ctrl+Z — 다시 쓰인 차례에도 제자리로 끼운다', same(stored, lay[g.id]), JSON.stringify(stored));
      check('지우기 → Ctrl+Z — "삭제를 되돌렸습니다"', (await until(async () => ((await msg()) === '삭제를 되돌렸습니다' ? true : null), 2000)) === true, (await msg()) ?? '');
      check('알림 줄은 잠깐 — 3초 뒤 지워진다', (await until(async () => ((await msg()) === '' ? true : null), 5000)) === true, (await msg()) ?? '');

      // 2) 완료 → Ctrl+Z — 보통 완료 바꾸기와 같은 길(기록이 하나 더)
      await panel.click(`.card[data-id="${c1.id}"] .done-check`);
      await until(async () => !!(await get(c1.id))?.done, 3000);
      await undo();
      const d1 = await until(async () => { const c = await get(c1.id); return c && !c.done ? c : null; }, 3000);
      check('완료 → Ctrl+Z — 완료가 풀리고 기록이 둘(완료 · 되돌림)', !!d1 && d1.history.filter((h) => h.field === 'done').length === 2, JSON.stringify(d1?.history));
      check('완료 → Ctrl+Z — 카드가 다시 보인다 · "완료를 되돌렸습니다"', !!(await until(() => panel.$(`.card[data-id="${c1.id}"]:not(.is-done)`), 3000)) && (await msg()) === '완료를 되돌렸습니다', (await msg()) ?? '');
      await undo();
      await wait(400);
      check('되돌린 완료는 다시 쌓이지 않는다 — 한 번 더 눌러도 그대로', !(await get(c1.id))?.done && !!(await get(c2.id)), JSON.stringify((await get(c1.id))?.done));

      // 3) 여러 번 — 넷 지우기, 하나 완료, 다섯 완료 → Ctrl+Z 세 번이 거꾸로 차례대로
      await panel.click(`.card[data-id="${c4.id}"] .del-ico`);
      await until(async () => !(await get(c4.id)), 3000);
      await panel.click(`.card[data-id="${c1.id}"] .done-check`);
      await until(async () => !!(await get(c1.id))?.done, 3000);
      await until(() => panel.$(`.card[data-id="${c5.id}"] .done-check`), 3000);
      await panel.click(`.card[data-id="${c5.id}"] .done-check`);
      await until(async () => !!(await get(c5.id))?.done, 3000);
      await undo();
      const s1 = await until(async () => { const [a, b, c] = await Promise.all([get(c5.id), get(c1.id), get(c4.id)]); return a && !a.done ? { a, b, c } : null; }, 3000);
      check('여러 번 — 첫 Ctrl+Z 는 마지막 것(다섯 완료)만', !!s1 && !!s1.b?.done && !s1.c, JSON.stringify({ b: !!s1?.b?.done, c: !!s1?.c }));
      await undo();
      const s2 = await until(async () => { const [b, c] = await Promise.all([get(c1.id), get(c4.id)]); return b && !b.done ? { b, c } : null; }, 3000);
      check('여러 번 — 둘째 Ctrl+Z 는 하나 완료', !!s2 && !s2.c);
      await undo();
      const back4 = await until(() => get(c4.id), 3000);
      check('여러 번 — 셋째 Ctrl+Z 는 넷 지우기(맨 위, 그룹 · 넷 · 하나 차례)', !!back4 && !back4.group && (await until(async () => ((await seen('#list > .card')) === want([c4, 4], [c1, 1]) ? true : null), 3000)) === true, await seen('#list > .card'));

      // 4) 글 상자 안의 Ctrl+Z — 글자 되돌리기, Comment 는 그대로
      await panel.click(`.card[data-id="${c4.id}"] .del-ico`);
      await until(async () => !(await get(c4.id)), 3000);
      await panel.click(`.card[data-id="${c1.id}"] .edit-ico`);
      const ta = `.card[data-id="${c1.id}"] textarea`;
      await panel.waitForSelector(ta);
      await panel.click(ta);
      await panel.keyboard.press('End');
      await panel.keyboard.type('추가');
      const typed = await panel.inputValue(ta);
      await panel.keyboard.press('Control+z');
      await wait(500);
      const reverted = await panel.inputValue(ta);
      check('글 상자 안 Ctrl+Z — 지운 Comment 를 되돌리지 않는다', !(await get(c4.id)) && (await msg()) !== '삭제를 되돌렸습니다', (await msg()) ?? '');
      check('글 상자 안 Ctrl+Z — 글자 되돌리기는 그대로', typed.endsWith('추가') && !reverted.endsWith('추가'), JSON.stringify({ typed, reverted }));
      await panel.keyboard.press('Escape');
      await until(async () => !(await panel.$(ta)), 3000);
      await undo();
      check('글 상자를 나오면 Ctrl+Z 로 넷이 돌아온다', !!(await until(() => get(c4.id), 3000)));

      // 5) 페이지 창에서 지운 것 — 패널에서 되돌린다
      const pageDel = async (c: Saved) => {
        await e.sw.evaluate(([t, id]) => chrome.tabs.sendMessage(t, { t: 'select', id }), [tid, c.id] as const);
        const b = await until(async () => (await popButtons(e, tid))?.buttons.find((x) => x.text === '지우기'), 3000);
        if (b) await page.mouse.click(b.x, b.y);
        return !!b && !!(await until(async () => !(await get(c.id)), 3000));
      };
      const full3 = await get(c3.id);
      check('페이지 창에서 지우기', await pageDel(c3));
      await page.keyboard.press('Control+z'); // 페이지에는 Ctrl+Z 를 걸지 않는다
      await wait(400);
      check('페이지에서 친 Ctrl+Z 는 되돌리지 않는다', !(await get(c3.id)));
      await undo();
      const back3 = await until(() => get(c3.id), 3000);
      check('페이지 창에서 지운 것 — 패널 Ctrl+Z 로 그대로', !!back3 && same(back3, full3), JSON.stringify(back3));
      check('페이지 창에서 지운 것 — 같은 번호 · 자리', (await until(async () => ((await seen(inGroup)) === before ? true : null), 3000)) === true, await seen(inGroup));
      check('페이지 마커 목록에도 돌아온다', !!(await until(async () => (await e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }), [tid] as const) as { comments: number }).comments === 5, 3000)));

      // 6) 다른 사이트에서 지운 것은 이 사이트 Ctrl+Z 가 건드리지 않는다 · 되돌릴 것이 없으면 아무 말도
      await panel.evaluate((id) => chrome.runtime.sendMessage({ t: 'remove', id }), other.id);
      await until(async () => ((await msg()) === '' ? true : null), 5000);
      await undo();
      await wait(600);
      check('다른 사이트의 것은 그대로 · 되돌릴 것이 없으면 알림 없음', !(await get(other.id)) && (await msg()) === '', (await msg()) ?? '');
      const left = await e.sw.evaluate(() => chrome.storage.session.get('undo').then((r) => (r.undo as unknown[] | undefined)?.length ?? 0));
      check('쌓인 것 — 다른 사이트의 하나만 남는다(chrome.storage.session)', left === 1, String(left));

      // 7) 20개까지만
      for (let i = 0; i < 24; i++) await panel.evaluate(([id, on]) => chrome.runtime.sendMessage({ t: 'done', id, on }), [c1.id, i % 2 === 0] as const);
      const capped = await e.sw.evaluate(() => chrome.storage.session.get('undo').then((r) => (r.undo as unknown[] | undefined)?.length ?? 0));
      check('되돌리기는 최근 20개까지', capped === 20, String(capped));
      check('패널 오류 없음', !errors.length, errors.join(' / '));
      check('Comment 수 그대로', (await all()).length === 5, String((await all()).length));
    },
  },
];
