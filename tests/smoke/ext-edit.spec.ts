/* 크롬 확장 패널 — 쓰는 중인 글 · 두 번 누르기 · 실패 응답 스모크
 *   케이스: 편집 중 바뀜 방송 · 탭 제목 바뀜 · 다른 사이트 탭으로 갔다 오기 → 친 글 · 커서 · 같은 요소 그대로 /
 *   고치기 · 답글 · ＋ Comment · 그룹 만들기가 { error } 로 답하면 → 콘솔 경고 · 칸과 글 그대로 · 저장소 그대로 /
 *   답글 · ＋ Comment 두 번 누르기 · Ctrl+Enter 두 번 → 하나만 / 그룹 이름 칸도 방송에 살아남고 Enter 한 번에 하나 /
 *   완료 바꾸기 실패 → 경고 / content script 없는 탭에서 카드 누르기 → 경고 / 켜기 실패 → 경고 · 켤까요 줄 그대로 · 피커는 까닭
 *   실패는 background 와 같은 모양({ error })을 패널의 chrome.runtime.sendMessage 에서 돌려준다 */
import type { Page } from 'playwright-core';
import { serve } from './ext.spec';
import { check, launchExt, until, wait, type ExtCtx, type Spec } from './lib';

type Saved = { id: string; title?: string; body: string; replies: { body: string }[]; done?: unknown };

const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<T>;
const tabId = (e: ExtCtx, url: string) => e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, url);
const state = (e: ExtCtx, id: number) => e.sw.evaluate(([t]) => chrome.tabs.sendMessage(t, { t: 'state' }).catch(() => null), [id] as const);
/** 패널에 바뀜 방송 — background 가 무엇을 저장할 때와 같다 */
const broadcast = (e: ExtCtx) => e.sw.evaluate(() => chrome.runtime.sendMessage({ t: 'changed' }).catch(() => null));

/** 패널의 sendMessage 를 감싼다 — __fail 에 든 종류는 { error: '시험 실패' }, __slow 에 든 종류는 그만큼 늦게 */
const HOOK = `(() => {
  const w = window;
  if (w.__realSend) return;
  w.__realSend = chrome.runtime.sendMessage.bind(chrome.runtime);
  w.__fail = [];
  w.__slow = {};
  w.__sent = [];
  chrome.runtime.sendMessage = (m, ...a) => {
    w.__sent.push(m && m.t);
    if (m && w.__fail.includes(m.t)) return Promise.resolve({ error: '시험 실패' });
    const d = m && w.__slow[m.t];
    return d ? new Promise((r) => setTimeout(r, d)).then(() => w.__realSend(m, ...a)) : w.__realSend(m, ...a);
  };
})();`;
const setFail = (p: Page, ts: string[], slow: Record<string, number> = {}) =>
  p.evaluate(([f, s]) => Object.assign(window as unknown as Record<string, unknown>, { __fail: f, __slow: s }), [ts, slow] as const);

export const extEditSpecs: Spec[] = [
  {
    name: 'ext-edit',
    kind: 'ext',
    files: [/^apps\/extension\/src\/panel\.ts$/, /^tests\/smoke\/ext-edit\.spec\.ts$/],
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const SITE2 = SITE.replace('127.0.0.1', 'localhost');
      const e = await launchExt();
      e.ctx.on('close', () => server.close());
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(800);
      const origin = new URL(SITE).origin;
      const origin2 = new URL(SITE2).origin;
      const root = origin + new URL(SITE).pathname;
      const root2 = origin2 + new URL(SITE2).pathname;
      const id = await tabId(e, origin);
      await sw(e, 'enableSite', origin, id);
      await until(() => state(e, id), 5000);
      const c1 = await sw<Saved>(e, 'save', { url: SITE, page: root, title: '편집 대상', body: '원래 본문' });
      const c2 = await sw<Saved>(e, 'save', { url: SITE, page: root, title: '옆 카드', body: '옆' });
      const list = () => sw<Saved[]>(e, 'list', root);
      const one = async (cid: string) => (await list()).find((c) => c.id === cid);

      const panel = await e.ctx.newPage();
      const warns: string[] = [];
      const errors: string[] = [];
      panel.on('console', (m) => void (m.type() === 'warning' && warns.push(m.text())));
      panel.on('pageerror', (x) => errors.push(x.message));
      panel.on('dialog', (d) => void d.accept());
      await panel.addInitScript({ content: HOOK });
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      const card = (cid: string) => `.card[data-id="${cid}"]`;
      await until(() => panel.$(card(c1.id)), 5000);
      const hooked = await panel.evaluate(() => typeof (window as unknown as { __realSend?: unknown }).__realSend === 'function');
      check('시험 — 패널의 sendMessage 를 감쌌다', hooked);
      const warned = (...parts: string[]) => until(() => warns.find((w) => w.startsWith('테라리움: ') && parts.every((p) => w.includes(p))) ?? null, 4000);
      const msg = async () => (await panel.textContent('#msg')) ?? '';
      /** 다시 그렸는지 — 옆 카드 요소가 바뀌었다 */
      const markOther = () => panel.evaluate((q) => ((window as unknown as { __o: Element | null }).__o = document.querySelector(q)), card(c2.id));
      const otherRebuilt = () => until(() => panel.evaluate((q) => { const n = document.querySelector(q); return !!n && n !== (window as unknown as { __o: Element | null }).__o; }, card(c2.id)), 4000);

      // 1 고치는 중 — 바뀜 방송 · 탭 제목 · 다른 사이트 탭으로 갔다 와도 친 글 · 커서 · 같은 요소
      await panel.click(`${card(c1.id)} .edit-ico`);
      const ta = `${card(c1.id)} textarea`;
      await until(() => panel.$(ta), 3000);
      await panel.evaluate((q) => {
        const t = document.querySelector(q) as HTMLTextAreaElement;
        (window as unknown as { __ta: Element }).__ta = t;
        t.focus();
        t.setSelectionRange(t.value.length, t.value.length);
      }, ta);
      await panel.keyboard.type(' + 고치는 중');
      await panel.fill(`${card(c1.id)} input.field`, '고친 제목');
      await panel.focus(ta);
      await panel.evaluate((q) => { const t = document.querySelector(q) as HTMLTextAreaElement; t.setSelectionRange(t.value.length, t.value.length); }, ta);
      const same = () => panel.evaluate((q) => { const t = document.querySelector(q) as HTMLTextAreaElement | null; return { same: !!t && t === (window as unknown as { __ta: Element }).__ta, v: t?.value ?? null, focus: document.activeElement === t, title: (t?.parentElement?.querySelector('input.field') as HTMLInputElement | null)?.value }; }, ta);
      await markOther();
      await broadcast(e);
      check('바뀜 방송 — 목록은 다시 그린다', !!(await otherRebuilt()));
      const s1 = await same();
      check('바뀜 방송 — 편집 칸 그대로(같은 요소 · 친 글 · 제목 · 포커스)', s1.same && s1.v === '원래 본문 + 고치는 중' && s1.title === '고친 제목' && s1.focus, JSON.stringify(s1));
      await panel.keyboard.type('!');
      check('바뀜 방송 뒤 — 커서 자리 그대로(끝에 이어 친다)', (await same()).v === '원래 본문 + 고치는 중!', JSON.stringify(await same()));
      await markOther();
      await page.evaluate(() => (document.title = '제목 바뀜 ' + Date.now()));
      check('탭 제목 바뀜 — 목록은 다시 그린다', !!(await otherRebuilt()));
      const s2 = await same();
      check('탭 제목 바뀜 — 편집 칸 그대로', s2.same && s2.v === '원래 본문 + 고치는 중!' && s2.focus, JSON.stringify(s2));
      const page2 = await e.ctx.newPage();
      await page2.goto(SITE2, { waitUntil: 'load' });
      await page2.bringToFront();
      await until(() => panel.evaluate((o) => document.getElementById('l-path')!.textContent!.includes(new URL(o).host), origin2), 5000);
      await page.bringToFront();
      await until(() => panel.$(ta), 5000);
      const s3 = await same();
      check('다른 사이트 탭으로 갔다 와도 — 편집 칸 · 친 글 그대로', s3.same && s3.v === '원래 본문 + 고치는 중!' && s3.title === '고친 제목', JSON.stringify(s3));

      // 2 고치기가 { error } — 경고 · 칸과 글 그대로 · 저장소 그대로. 다시 누르면 저장
      await setFail(panel, ['update']);
      await panel.click(`${card(c1.id)} button.primary`);
      check('고치기 실패 — 콘솔 경고(원인 · 보낸 것)', !!(await warned('Comment 고치기', '시험 실패', c1.id)), warns.slice(-3).join(' | '));
      const s4 = await same();
      check('고치기 실패 — 편집 칸 · 친 글 그대로', s4.same && s4.v === '원래 본문 + 고치는 중!' && s4.title === '고친 제목', JSON.stringify(s4));
      check('고치기 실패 — 저장소는 그대로 · 결과 줄에 까닭', (await one(c1.id))?.body === '원래 본문' && (await msg()).includes('시험 실패'), await msg());
      await setFail(panel, []);
      await panel.click(`${card(c1.id)} button.primary`);
      check('다시 저장 — 저장되고 편집 칸이 닫힌다', !!(await until(async () => (await one(c1.id))?.body === '원래 본문 + 고치는 중!' && !(await panel.$(ta)), 4000)), JSON.stringify(await one(c1.id)));

      // 3 답글 — 방송에 살아남고, { error } 면 글 그대로, 두 번 눌러도 하나
      await panel.click(`${card(c1.id)} .reply-ico`);
      const rta = `${card(c1.id)} .reply-in textarea`;
      await until(() => panel.$(rta), 3000);
      await panel.focus(rta);
      await panel.keyboard.type('답글 하나');
      await panel.evaluate((q) => ((window as unknown as { __r: Element | null }).__r = document.querySelector(q)), rta);
      await markOther();
      await broadcast(e);
      await otherRebuilt();
      const r1 = await panel.evaluate((q) => { const t = document.querySelector(q) as HTMLTextAreaElement | null; return { same: t === (window as unknown as { __r: Element | null }).__r, v: t?.value, focus: document.activeElement === t }; }, rta);
      check('답글 — 바뀜 방송에도 칸 · 글 · 포커스 그대로', r1.same && r1.v === '답글 하나' && r1.focus, JSON.stringify(r1));
      await setFail(panel, ['reply']);
      await panel.click(`${card(c1.id)} .reply-in button.primary`);
      check('답글 실패 — 콘솔 경고', !!(await warned('답글 달기', '시험 실패', c1.id)));
      check('답글 실패 — 칸 · 글 그대로 · 저장소에 없음', (await panel.inputValue(rta).catch(() => null)) === '답글 하나' && (await one(c1.id))?.replies.length === 0);
      await setFail(panel, [], { reply: 400 });
      await panel.evaluate((q) => { const b = document.querySelector(q) as HTMLButtonElement; b.click(); b.click(); b.click(); }, `${card(c1.id)} .reply-in button.primary`);
      await until(async () => (await one(c1.id))?.replies.length, 4000);
      await wait(1200);
      check('답글 — 세 번 눌러도 하나', (await one(c1.id))?.replies.length === 1, JSON.stringify((await one(c1.id))?.replies.map((r) => r.body)));
      await until(async () => !(await panel.$(rta)), 3000);
      await panel.click(`${card(c1.id)} .reply-ico`);
      await until(() => panel.$(rta), 3000);
      await panel.focus(rta);
      await panel.keyboard.type('답글 둘');
      await panel.keyboard.press('Control+Enter');
      await panel.keyboard.press('Control+Enter');
      await until(async () => (await one(c1.id))?.replies.length === 2, 4000);
      await wait(1200);
      check('답글 — Ctrl+Enter 두 번에도 하나', (await one(c1.id))?.replies.length === 2, JSON.stringify((await one(c1.id))?.replies.map((r) => r.body)));
      await setFail(panel, []);

      // 4 ＋ Comment — 두 번 보내도 하나, { error } 면 칸 · 글 그대로
      const n0 = (await list()).length;
      const compose = async (t: string) => {
        await panel.click('#c-add');
        await panel.fill('#c-title', t);
        await panel.fill('#c-body', `${t} 본문`);
      };
      await setFail(panel, [], { screen: 400 });
      await compose('전체 하나');
      await panel.evaluate(() => { const f = document.getElementById('c-form') as HTMLFormElement; f.requestSubmit(); f.requestSubmit(); f.requestSubmit(); });
      await until(async () => (await list()).length > n0, 4000);
      await wait(1200);
      check('＋ Comment — 세 번 보내도 하나', (await list()).filter((c) => c.title === '전체 하나').length === 1 && (await panel.$eval('#c-form', (f) => (f as HTMLElement).hidden)), String((await list()).length - n0));
      await compose('전체 둘');
      await panel.focus('#c-body');
      await panel.keyboard.press('Control+Enter');
      await panel.keyboard.press('Control+Enter');
      await until(async () => (await list()).some((c) => c.title === '전체 둘'), 4000);
      await wait(1200);
      check('＋ Comment — Ctrl+Enter 두 번에도 하나', (await list()).filter((c) => c.title === '전체 둘').length === 1);
      await setFail(panel, ['screen']);
      const n1 = (await list()).length;
      await compose('전체 실패');
      await panel.click('#c-form button[type=submit]');
      check('＋ Comment 실패 — 콘솔 경고', !!(await warned('＋ Comment 달기', '시험 실패')));
      check('＋ Comment 실패 — 칸 · 글 그대로 · 달리지 않는다', !(await panel.$eval('#c-form', (f) => (f as HTMLElement).hidden)) && (await panel.inputValue('#c-title')) === '전체 실패' && (await panel.inputValue('#c-body')) === '전체 실패 본문' && (await list()).length === n1);
      await setFail(panel, []);
      await panel.click('#c-form button[type=submit]');
      check('＋ Comment — 다시 누르면 달린다', !!(await until(async () => (await list()).some((c) => c.title === '전체 실패'), 4000)));

      // 5 그룹 이름 칸 — 방송에 살아남고(방송 때 빠진 포커스로 그룹이 생기지 않는다), Enter 한 번에 하나. { error } 면 이름 그대로
      const groups = async () => (await sw<{ groups: { name: string; page: string }[] }>(e, 'settings')).groups.filter((g) => g.page === origin);
      await panel.click('#g-add');
      await until(() => panel.$('.name-in'), 3000);
      await panel.keyboard.type('그룹 쓰는 중');
      await panel.evaluate(() => ((window as unknown as { __n: Element | null }).__n = document.querySelector('.name-in')));
      await markOther();
      await broadcast(e);
      await otherRebuilt();
      await wait(300);
      const g1 = await panel.evaluate(() => { const i = document.querySelector('.name-in') as HTMLInputElement | null; return { same: i === (window as unknown as { __n: Element | null }).__n, v: i?.value, focus: document.activeElement === i }; });
      check('그룹 이름 칸 — 바뀜 방송에도 칸 · 글 · 포커스 그대로', g1.same && g1.v === '그룹 쓰는 중' && g1.focus, JSON.stringify(g1));
      check('그룹 이름 칸 — 방송 때문에 그룹이 생기지 않는다', !(await groups()).some((g) => g.name.startsWith('그룹 쓰는')));
      await setFail(panel, ['addGroup']);
      await panel.press('.name-in', 'Enter');
      check('그룹 만들기 실패 — 콘솔 경고', !!(await warned('그룹 만들기', '시험 실패')));
      check('그룹 만들기 실패 — 이름 칸 그대로', (await panel.inputValue('.name-in').catch(() => null)) === '그룹 쓰는 중');
      await setFail(panel, []);
      await panel.press('.name-in', 'Enter');
      await until(async () => (await groups()).some((g) => g.name === '그룹 쓰는 중'), 4000);
      await wait(600);
      check('그룹 — 다시 Enter 로 하나 생긴다', (await groups()).filter((g) => g.name === '그룹 쓰는 중').length === 1, JSON.stringify(await groups()));

      // 6 완료 바꾸기 · 지우기 실패 — 경고, 저장소 그대로
      await setFail(panel, ['done', 'remove']);
      await panel.click(`${card(c2.id)} .done-check`);
      check('완료 바꾸기 실패 — 콘솔 경고', !!(await warned('완료 바꾸기', '시험 실패', c2.id)) && !(await one(c2.id))?.done);
      await panel.click(`${card(c2.id)} .del-ico`);
      check('지우기 실패 — 콘솔 경고 · 남아 있다', !!(await warned('Comment 지우기', '시험 실패', c2.id)) && !!(await one(c2.id)));
      await setFail(panel, []);

      // 7 content script 가 없는 탭(켜지 않은 사이트)에서 카드를 누르면 — 경고
      const o2 = await sw<Saved>(e, 'save', { url: SITE2, page: root2, title: '켜지 않은 사이트', body: '' });
      await page2.bringToFront();
      await until(() => panel.$(card(o2.id)), 5000);
      await panel.click(`${card(o2.id)} .card-head .title`);
      check('content script 없는 탭에서 카드 — 콘솔 경고(id · 원인)', !!(await warned('페이지에서 Comment 를 열지 못함', o2.id)), warns.slice(-2).join(' | '));

      // 8 켜기 실패 — 경고 · 켤까요 줄 그대로 · 사이트 목록에 없다. 피커는 까닭을 보인다. 다시 켜면 켜진다
      const sites = () => e.sw.evaluate(async () => ((await chrome.storage.local.get('sites')).sites as string[] | undefined) ?? []);
      const askShown = () => panel.evaluate(() => !document.getElementById('ask')!.hidden);
      await until(askShown, 4000);
      await setFail(panel, ['enable']);
      await panel.click('#ask-on');
      check('켜기 실패 — 콘솔 경고', !!(await warned('켜기 — 사이트에 넣지 못함', '시험 실패', origin2)));
      await wait(300);
      check('켜기 실패 — 켤까요 줄 그대로 · 켜지지 않는다', (await askShown()) && !(await sites()).includes(origin2));
      await panel.click('#pick');
      check('피커 — 켜기가 실패하면 까닭', !!(await until(async () => ((await msg()).includes('피커를 켜지 못했습니다 — 시험 실패') ? true : null), 4000)), await msg());
      await setFail(panel, []);
      await panel.click('#ask-on');
      check('켜기 — 다시 누르면 켜진다', !!(await until(async () => (await sites()).includes(origin2) && !(await askShown()), 5000)));

      check('패널 오류 없음', errors.length === 0, errors.join(' | '));
    },
  },
];
