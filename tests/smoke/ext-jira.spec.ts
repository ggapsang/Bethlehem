/* 크롬 확장 Jira 연동 스모크 — 가짜 Jira(jira-mock.ts)로, 확장을 올린 headless 크롬에서
 *   설정 창(줄 추가 · 고침 · 지우기, 프로젝트 · 유형 불러오기, 라벨 칸 숨김) · 연결 확인(로그인 필요 → Jira Login → 연결됨)
 *   카드 보내기(제목 · 설명 · 첨부가 Jira 에 도착, 쿠키 로그인, XSRF 는 Origin 고치기로) · Jira에서 보기로 바뀜 · 다시 만들지 않음
 *   연결 없는 사이트 → 설정 창 새 줄 · 그룹 보내기(라벨 · 상위 이슈 · 연결 거절 시 라벨) · 상위 이슈 아래로 나중에 보내기
 *   완료 ↔ 상태 · 답글 ↔ 댓글 · 고침 → 이슈 고침 · 지워진 이슈 · 동기화 실패 한 줄 · 데이터 센터(v2 · 글 · 개인 토큰) · 내보낸 문서의 이슈 키
 *
 *   npm run test:smoke -- ext-jira ext-jira-fail */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseManna } from '../../packages/core/src';
import { serve } from './ext.spec';
import { startMockJira, type MockIssue } from './jira-mock';
import { check, launchExt, tempDir, until, wait, type ExtCtx, type Spec } from './lib';

const files = [/^apps\/extension\//, /^scripts\/build-extension\.ts$/, /^packages\/core\/src\/types\.ts$/, /^tests\/smoke\/ext-jira\.spec\.ts$/, /^tests\/smoke\/jira-mock\.ts$/];

type Reply = { id: string; author: string; body: string; jira?: string };
type C = { id: string; title?: string; body: string; group?: string; done?: { by: string }; history: { field: string; by: string }[]; replies: Reply[]; jira?: { key: string; url: string; status?: string; cat?: string; att?: string[]; wantDone?: boolean } };

const sw = <T>(e: ExtCtx, fn: string, ...a: unknown[]): Promise<T> =>
  e.sw.evaluate(([f, args]) => (self as unknown as { __terr: Record<string, (...x: unknown[]) => unknown> }).__terr[f as string](...(args as unknown[])), [fn, a] as const) as Promise<T>;
const getC = (e: ExtCtx, id: string) => sw<C | undefined>(e, 'get', id);
/** service worker 에서 그림 · 영상 블롭을 만들어 저장한다 → sha */
const mkBlob = (e: ExtCtx, kind: 'jpeg' | 'png' | 'webm', w = 800, h = 500, tint = '#e8eef5') =>
  e.sw.evaluate(async ([k, w, h, tint]) => {
    let blob: Blob;
    if (k === 'webm') blob = new Blob([new Uint8Array(4000).fill(7)], { type: 'video/webm' });
    else {
      const c = new OffscreenCanvas(w as number, h as number);
      const g = c.getContext('2d')!;
      g.fillStyle = tint as string;
      g.fillRect(0, 0, w as number, h as number);
      g.fillStyle = '#334';
      g.fillRect((w as number) * 0.2, (h as number) * 0.3, (w as number) * 0.3, (h as number) * 0.1);
      blob = await c.convertToBlob({ type: `image/${k}`, quality: 0.9 });
    }
    const d = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    const sha = Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
    await (self as unknown as { __terr: { putBlob: (b: unknown) => Promise<void> } }).__terr.putBlob({ sha, type: blob.type, data: blob });
    return sha;
  }, [kind, w, h, tint] as const);

export const extJiraSpecs: Spec[] = [
  {
    name: 'ext-jira',
    kind: 'ext',
    files,
    async run() {
      const jira = await startMockJira('cloud');
      const dc = await startMockJira('dc');
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => {
        server.close();
        void jira.close();
        void dc.close();
      });
      const state = async () => (await (await fetch(`${jira.url}/__mock/state`)).json()) as { issues: MockIssue[]; log: { method: string; path: string; origin?: string; auth: string }[] };
      const issue = async (key: string) => (await state()).issues.find((i) => i.key === key);
      const setMock = (b: unknown) => fetch(`${jira.url}/__mock/set`, { method: 'POST', body: JSON.stringify(b) });

      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(800);
      const origin = new URL(SITE).origin;
      const rootPage = origin + new URL(SITE).pathname;
      const tid = await e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, origin);
      await sw(e, 'enableSite', origin, tid);

      // 그룹 · Comment — 로그인 화면 › 입력 칸, 헤더, 푸터
      type G = { id: string };
      const gLogin = await sw<G>(e, 'addGroup', origin, '로그인 화면');
      const gInput = await sw<G>(e, 'addGroup', origin, '입력 칸', gLogin.id);
      const gHead = await sw<G>(e, 'addGroup', origin, '헤더');
      const gFoot = await sw<G>(e, 'addGroup', origin, '푸터');
      const shot = await mkBlob(e, 'jpeg');
      const clip = await mkBlob(e, 'webm');
      const img = await mkBlob(e, 'png', 120, 80, '#3F7D2B');
      const save = (d: Record<string, unknown>) => sw<C>(e, 'save', { url: `${SITE}?step=2`, page: rootPage, pageTitle: 'OHT', body: '', ...d });
      const TITLE = '비밀번호를 틀렸을 때 뜨는 안내 문구가 입력 칸 아래 로그인 버튼과 겹쳐 두 줄째가 가려짐';
      const c1 = await save({
        title: TITLE,
        body: '비밀번호 오류 문구가 두 줄이 되면\n아래 버튼과 겹칩니다.',
        shot: { sha: shot, w: 800, h: 500, box: { x: 0.2, y: 0.3, w: 0.3, h: 0.1 } },
        clips: [{ id: 'k1', sha: clip, type: 'video/webm', ms: 12000, w: 1280, h: 800, author: '', at: new Date().toISOString() }],
        images: [{ sha: img, type: 'image/png', w: 120, h: 80, name: '그림-1.png' }],
        group: gInput.id,
      });
      const c2 = await save({ body: '제목 없는 Comment 의 첫 줄\n둘째 줄', group: gLogin.id });
      const c3 = await save({ title: '아이디 칸 자동 완성', body: '목록이 버튼을 가립니다.', group: gInput.id });
      const c4 = await save({ title: '로고 여백', body: '위 여백이 좁습니다.', group: gHead.id });
      const c5 = await save({ title: '메뉴 글꼴', body: '굵기가 다릅니다.', group: gHead.id });
      const c6 = await save({ title: '푸터 링크', body: '밑줄이 없습니다.', group: gFoot.id });

      const panel = await e.ctx.newPage();
      panel.on('dialog', (d) => void d.accept());
      const errs: string[] = [];
      panel.on('pageerror', (x) => errs.push(x.message));
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      await until(() => panel.$(`.card[data-id="${c1.id}"]`), 8000);
      const card = (id: string) => `.card[data-id="${id}"]`;
      const front = () => page.bringToFront();
      /** 패널의 동기화 — 패널이 사이트 탭을 보고 있을 때 (다른 탭을 열고 닫은 뒤에는 다시 그릴 때까지 기다린다) */
      const syncPanel = async () => {
        await until(() => panel.evaluate((h) => document.getElementById('l-path')?.textContent?.startsWith(h) ?? false, new URL(SITE).host), 4000);
        await panel.evaluate(() => (globalThis as unknown as { __jiraSync: () => Promise<void> }).__jiraSync());
      };

      // 머리 — 톱니는 테마 동그라미 다음, 오른쪽 끝
      check('머리 — 설정 톱니가 테마 다음 오른쪽 끝', await panel.$eval('#settings', (b) => b.parentElement!.lastElementChild === b && b.previousElementSibling?.id === 'theme' && b.getAttribute('title') === '설정' && !!b.querySelector('svg')));
      const acts = await panel.$$eval(`${card(c1.id)} .acts > *`, (x) => x.map((b) => (b as HTMLElement).getAttribute('aria-label')).join(','));
      check('카드 줄 — 편집 · 답글 · 답글로 넣기 · 캡처 보기 · 그룹 · Jira로 보내기 · 지우기', /^편집,답글,답글로 넣기,캡처 보기,그룹: .+,Jira로 보내기,지우기$/.test(acts), acts);

      // 연결 없는 사이트에서 ✈ → 설정 창, 지금 사이트 새 줄, Jira 주소 칸에 커서
      await panel.click(`${card(c1.id)} .btn.jira`);
      await until(() => panel.$('#jira-sheet:not([hidden]) .map.is-cur'), 3000);
      const un = await panel.evaluate(() => ({
        msg: document.querySelector('.sheet-msg')?.textContent ?? '',
        badge: document.querySelector('.map.is-cur .cur-badge')?.textContent ?? '',
        focus: (document.activeElement as HTMLElement | null)?.getAttribute('aria-label') ?? '',
        go: (document.querySelector('.j-go') as HTMLButtonElement | null)?.disabled,
      }));
      check('연결 없는 사이트 — 설정 창 · 새 줄 · Jira 주소에 커서 · 저장하고 보내기는 꺼짐', un.msg.includes('Jira 연결이 없습니다') && un.msg.includes('Comment 1') && un.badge === '지금 사이트 · 새 줄' && un.focus === 'Jira 주소' && un.go === true, JSON.stringify(un));
      await panel.fill('.map.is-cur .j-base', `${jira.url}/`);
      await panel.press('.map.is-cur .j-base', 'Tab');
      await until(async () => (await panel.$eval('.map.is-cur .j-base', (i) => (i as HTMLInputElement).value)) === jira.url, 3000);
      // 연결 확인 — 로그인 전: 로그인 필요 + Jira Login
      await panel.click('.map.is-cur .j-check');
      const need = await until(() => panel.$('.map.is-cur .j-login'), 6000);
      const needText = (await panel.textContent('.map.is-cur .state')) ?? '';
      check('연결 확인 — 로그인 전: "로그인 필요" 와 Jira Login', !!need && needText.trim() === '로그인 필요', needText);
      const opened = e.ctx.waitForEvent('page', { timeout: 5000 }).catch(() => null);
      await panel.click('.map.is-cur .j-login');
      const jp = await opened;
      await jp?.waitForLoadState().catch(() => {});
      check('Jira Login — Jira 를 새 탭으로 연다', !!jp && jp.url().startsWith(jira.url), jp?.url());
      // 그 탭에서 로그인(가짜 Jira 의 /login 이 쿠키를 굽는다)
      await jp!.goto(`${jira.url}/login`);
      await jp!.close();
      await front();
      await panel.click('.map.is-cur .j-check');
      const ok1 = await until(async () => ((await panel.textContent('.map.is-cur .state')) ?? '').includes('연결됨') || null, 6000);
      check('연결 확인 — 로그인 뒤: 연결됨 · 로그인한 사람', !!ok1 && ((await panel.textContent('.map.is-cur .state')) ?? '').includes('홍길동'), (await panel.textContent('.map.is-cur .state')) ?? '');
      // 프로젝트 — 불러온 목록에서 고른다
      const projOpts = await until(async () => {
        const o = await panel.$$eval('.map.is-cur select.j-project option', (os) => os.map((x) => (x as HTMLOptionElement).value).filter(Boolean));
        return o.length ? o : null;
      }, 5000);
      check('프로젝트 — Jira 에서 불러온 고르기', projOpts?.join() === 'QA,NOL', JSON.stringify(projOpts));
      await panel.selectOption('.map.is-cur select.j-project', 'NOL');
      const noLabels = await until(async () => ((await panel.$$eval('.map.is-cur .j-type option', (os) => os.length)) > 1 && !(await panel.$('.map.is-cur .chips')) ? true : null), 5000);
      check('라벨 칸이 없는 프로젝트 — 라벨 칸을 숨긴다', !!noLabels);
      await panel.selectOption('.map.is-cur select.j-project', 'QA');
      const types = await until(async () => {
        const t = await panel.$$eval('.map.is-cur .j-type option', (os) => os.map((x) => x.textContent));
        return t.length > 1 && (await panel.$('.map.is-cur .chips')) ? t : null;
      }, 5000);
      check('이슈 유형 — 그 프로젝트의 유형(하위 작업 유형은 뺀다), 라벨 칸이 다시 보인다', types?.join() === '버그,작업,워크스트림', JSON.stringify(types));
      check('이슈 유형 — 처음은 보통 유형(버그)', (await panel.$eval('.map.is-cur .j-type', (s) => (s as HTMLSelectElement).selectedOptions[0]?.textContent)) === '버그');
      await panel.click('.map.is-cur .j-check');
      const ok2 = await until(async () => ((await panel.textContent('.map.is-cur .state')) ?? '').includes('QA 프로젝트') || null, 6000);
      check('연결 확인 — 연결됨 · QA 프로젝트 · 홍길동', !!ok2 && ((await panel.textContent('.map.is-cur .state')) ?? '').trim() === '연결됨 · QA 프로젝트 · 홍길동', (await panel.textContent('.map.is-cur .state')) ?? '');
      const stored = (await e.sw.evaluate(() => chrome.storage.local.get('jira'))).jira as { maps: { site: string; base: string; project: string; type: string; labels: string[] }[] };
      check('설정 — chrome.storage.local jira 에 줄 하나 (주소 · 프로젝트 · 유형 id · 라벨 없음)', stored.maps.length === 1 && stored.maps[0].site === origin && stored.maps[0].base === jira.url && stored.maps[0].project === 'QA' && stored.maps[0].type === '10010' && stored.maps[0].labels.length === 0, JSON.stringify(stored.maps));

      // 저장하고 보내기 → 보내기 확인
      check('저장하고 보내기 — 다 채우면 켜진다', await panel.$eval('.j-go', (b) => !(b as HTMLButtonElement).disabled));
      await panel.click('.j-go');
      const pop = await until(() => panel.$('.jpop.send-pop'), 4000);
      await until(async () => (await panel.$$('.jpop .att-row')).length >= 3, 4000);
      const popInfo = await panel.evaluate(() => ({
        h: document.querySelector('.jpop .pop-h')?.textContent ?? '',
        kv: [...document.querySelectorAll('.jpop .kv .k')].map((k) => k.textContent).join(','),
        proj: document.querySelector('.jpop .kv .v')?.textContent ?? '',
        title: document.querySelector('.jpop .v-title')?.textContent ?? '',
        att: [...document.querySelectorAll('.jpop .att-name')].map((x) => x.textContent).join(','),
        box: !!document.querySelector('.jpop .thumb .tbox'),
        sheet: (document.getElementById('jira-sheet') as HTMLElement).hidden,
      }));
      check('보내기 확인 — 프로젝트 · 유형 · 전체 제목 · 첨부(캡처 · 녹화 · 그림), 라벨 줄 없음', !!pop && popInfo.sheet && popInfo.kv === '프로젝트,제목,첨부' && popInfo.proj === 'QA · 버그' && popInfo.title === TITLE && popInfo.att === '화면 캡처,녹화 영상 12초,이미지 1' && popInfo.box, JSON.stringify(popInfo));
      await panel.click('.jpop button[type=submit]');
      const sent1 = await until(async () => (await getC(e, c1.id))?.jira, 10000);
      check('보내기 — Comment 에 이슈 키 · 주소를 기억한다', !!sent1 && /^QA-\d+$/.test(sent1.key) && sent1.url === `${jira.url}/browse/${sent1.key}`, JSON.stringify(sent1));
      const i1 = sent1 ? await until(async () => ((await issue(sent1.key))?.attachments.length === 3 ? issue(sent1.key) : null), 6000) : null;
      const descText = JSON.stringify(i1?.description ?? '');
      check('Jira 이슈 — 제목 = Comment 제목', i1?.summary === TITLE, i1?.summary);
      check('Jira 이슈 — 설명(ADF) = 본문 + 페이지 주소 · 경로 · 그룹 · 작성 시간', (i1?.description as { type?: string })?.type === 'doc' && descText.includes('비밀번호 오류 문구가 두 줄이 되면') && descText.includes('hardBreak') && descText.includes('페이지 주소: ') && descText.includes(`${SITE}?step=2`) && descText.includes('경로: ') && descText.includes('로그인 화면 › 입력 칸') && descText.includes('작성 시간: '), descText.slice(0, 300));
      check('Jira 이슈 — 라벨이 비어 있으면 보내지 않는다', i1 !== null && i1 !== undefined && !('labels' in i1), JSON.stringify(i1?.labels));
      const attNames = i1?.attachments.map((a) => `${a.name}:${a.type}`).join(',') ?? '';
      check('Jira 첨부 — 화면캡처(PNG · 붉은 상자) · 녹화 · 그림', attNames === '화면캡처.png:image/png,녹화-1.webm:video/webm,그림-1.png:image/png', attNames);
      const posts = (await state()).log.filter((l) => l.method === 'POST' && l.path === '/rest/api/3/issue');
      check('XSRF — 확장 출처로 막히면 Origin 을 Jira 자신으로 고쳐 다시 (세션 규칙)', posts.length >= 2 && /^chrome-extension:/.test(posts[0].origin ?? '') && posts[posts.length - 1].origin === jira.url, JSON.stringify(posts.map((p) => p.origin)));
      check('인증 — 브라우저 로그인(쿠키)으로', posts.every((p) => p.auth === 'cookie'), JSON.stringify(posts.map((p) => p.auth)));
      const rules = await e.sw.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
      check('세션 규칙 — 그 Jira 호스트 · 탭 밖 요청만', rules.length === 1 && JSON.stringify(rules[0].condition).includes(`"urlFilter":"|${jira.url}/"`) && JSON.stringify(rules[0].condition).includes('"tabIds":[-1]'), JSON.stringify(rules));

      // 같은 자리가 Jira에서 보기 · 키, 상태 이름
      const sentBtn = await until(() => panel.$(`${card(c1.id)} .btn.jira.sent`), 4000);
      const sb = sentBtn ? await panel.$eval(`${card(c1.id)} .btn.jira.sent`, (b) => ({ t: b.getAttribute('title'), st: b.nextElementSibling?.textContent, bg: getComputedStyle(b).backgroundColor, svg: !!b.querySelector('svg') })) : null;
      check('보낸 뒤 — ✈ 자리가 "Jira에서 보기 · 키" (새 탭 열기 아이콘, 연한 강조 바탕) + 상태', !!sb && sb.t === `Jira에서 보기 · ${sent1?.key}` && sb.st === '해야 할 일' && sb.svg && sb.bg === 'rgb(225, 231, 218)' && !(await panel.$(`${card(c1.id)} .btn.jira:not(.sent)`)), JSON.stringify(sb));
      const tabOpen = e.ctx.waitForEvent('page', { timeout: 5000 }).catch(() => null);
      await panel.click(`${card(c1.id)} .btn.jira.sent`);
      const ip = await tabOpen;
      check('Jira에서 보기 — 그 이슈를 새 탭으로', !!ip && ip.url() === sent1?.url, ip?.url());
      await ip?.close();
      await front();
      // 다시 만들지 않는다
      const before = (await state()).issues.length;
      const again = await panel.evaluate((id) => chrome.runtime.sendMessage({ t: 'jiraSend', id }), c1.id) as { key: string; already?: boolean };
      check('같은 Comment 로 이슈를 다시 만들지 않는다', again.already === true && again.key === sent1?.key && (await state()).issues.length === before, JSON.stringify(again));
      // 접은 카드 — 제목 옆 이슈 키
      await panel.click(`${card(c1.id)} .tagb`);
      const chip = await until(() => panel.$(`${card(c1.id)}.is-folded .jira-key`), 3000);
      check('접은 카드 — 제목 옆에 이슈 키', !!chip && (await chip.textContent()) === sent1?.key);
      await panel.click(`${card(c1.id)} .tagb`);
      await until(() => panel.$(`${card(c1.id)}:not(.is-folded) .acts`), 3000);

      // 제목 없는 Comment — 이슈 제목 = 본문 첫 줄
      await panel.click(`${card(c2.id)} .btn.jira`);
      await until(() => panel.$('.jpop.send-pop'), 3000);
      await panel.click('.jpop button[type=submit]');
      const s2 = await until(async () => (await getC(e, c2.id))?.jira, 8000);
      check('제목 없는 Comment — 이슈 제목은 본문 첫 줄', !!s2 && (await issue(s2.key))?.summary === '제목 없는 Comment 의 첫 줄');

      // A. 완료 ↔ 상태
      const key1 = sent1!.key;
      await panel.click(`${card(c1.id)} .done-check`);
      check('완료 체크 → Jira 상태가 완료로(전환)', !!(await until(async () => (await issue(key1))?.status === '완료', 6000)), (await issue(key1))?.status);
      await panel.click('#done-toggle');
      await until(() => panel.$(`${card(c1.id)} .done-check.is-on`), 3000);
      await panel.click(`${card(c1.id)} .done-check`);
      check('완료 풀기 → Jira 상태가 해야 할 일로', !!(await until(async () => (await issue(key1))?.status === '해야 할 일', 6000)), (await issue(key1))?.status);
      await until(async () => (await getC(e, c1.id))?.jira?.wantDone === undefined && (await getC(e, c1.id))?.jira?.status === '해야 할 일', 4000);
      // 완료 → Ctrl+Z(패널) — 되돌리기도 완료 바꾸기와 같은 길: Jira 상태가 다시 해야 할 일로 (undo.ts)
      await panel.click(`${card(c1.id)} .done-check`);
      await until(async () => (await issue(key1))?.status === '완료' && (await getC(e, c1.id))?.jira?.wantDone === undefined, 6000);
      await panel.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await panel.keyboard.press('Control+z');
      check('완료 → Ctrl+Z — 완료가 풀리고 Jira 상태도 해야 할 일로', !!(await until(async () => ((await issue(key1))?.status === '해야 할 일' && !(await getC(e, c1.id))?.done ? true : null), 6000)), (await issue(key1))?.status);
      await until(async () => (await getC(e, c1.id))?.jira?.wantDone === undefined && (await getC(e, c1.id))?.jira?.status === '해야 할 일', 4000);
      // Jira 에서 완료로 → 동기화 → 완료
      await setMock({ status: { key: key1, name: '완료' } });
      await syncPanel();
      const pulled = await until(async () => ((await getC(e, c1.id))?.done ? getC(e, c1.id) : null), 6000);
      const lastH = pulled?.history[pulled.history.length - 1];
      check('Jira 에서 완료 → 동기화하면 Comment 도 완료 (기록 by: Jira 이름)', !!pulled?.done && lastH?.field === 'done' && lastH.by === '홍길동' && pulled.done.by === '홍길동', JSON.stringify(lastH));
      const doneSt = await until(async () => ((await panel.textContent(`${card(c1.id)} .jira-st`)) === '완료' ? true : null), 4000);
      check('카드 — Jira 상태 이름(완료)', !!doneSt, (await panel.textContent(`${card(c1.id)} .jira-st`)) ?? '');
      await setMock({ status: { key: key1, name: '해야 할 일' } });
      await syncPanel();
      check('Jira 에서 되돌림 → 동기화하면 완료가 풀린다', !!(await until(async () => ((await getC(e, c1.id))?.done ? null : true), 6000)));

      // B. 답글 ↔ 댓글
      await until(() => panel.$(`${card(c1.id)} .reply-ico`), 3000);
      await panel.click(`${card(c1.id)} .reply-ico`);
      await panel.fill(`${card(c1.id)} .reply-in textarea`, '확인했습니다');
      await panel.click(`${card(c1.id)} .reply-in button:has-text("답글")`);
      const posted = await until(async () => ((await getC(e, c1.id))?.replies.find((r) => r.body === '확인했습니다' && r.jira)), 6000);
      const jc = (await issue(key1))?.comments ?? [];
      check('답글 → Jira 댓글(ADF), 답글에 댓글 id', !!posted && jc.length === 1 && JSON.stringify(jc[0].body).includes('확인했습니다') && jc[0].id === posted.jira, JSON.stringify(jc));
      await setMock({ comment: { key: key1, author: '김철수', body: 'Jira 에서 단 댓글' } });
      await syncPanel();
      const got = await until(async () => (await getC(e, c1.id))?.replies.find((r) => r.author === '김철수'), 6000);
      check('Jira 댓글 → 답글 (이름 · 글 · 댓글 id)', !!got && got.body === 'Jira 에서 단 댓글' && !!got.jira);
      await syncPanel();
      await wait(800);
      const rs = (await getC(e, c1.id))?.replies ?? [];
      check('다시 동기화해도 답글이 늘지 않는다 (내 댓글 · Jira 댓글 모두)', rs.length === 2, JSON.stringify(rs.map((r) => r.author + ':' + r.body)));
      const shown = await until(async () => {
        const t = await panel.$$eval(`${card(c1.id)} .reply`, (x) => x.map((r) => r.textContent ?? ''));
        return t.length === 2 ? t : null;
      }, 4000);
      check('카드 — 답글 둘, Jira 에서 온 것은 Jira 표시', !!shown && shown[1].includes('김철수') && shown[1].includes('Jira') && shown[1].includes('Jira 에서 단 댓글'), JSON.stringify(shown));

      // C. 고침 → 이슈 고침, 나중에 붙인 그림 → 첨부 (먼저 올린 것은 다시 올리지 않는다)
      await panel.click(`${card(c1.id)} .edit-ico`);
      await panel.fill(`${card(c1.id)} input.field`, '안내 문구가 버튼과 겹침');
      await panel.fill(`${card(c1.id)} textarea`, '고친 본문입니다.');
      await panel.click(`${card(c1.id)} button:has-text("저장")`);
      const upd = await until(async () => ((await issue(key1))?.summary === '안내 문구가 버튼과 겹침' ? issue(key1) : null), 6000);
      check('제목 · 본문 고침 → 이슈 제목 · 설명이 바뀐다', !!upd && JSON.stringify(upd.description).includes('고친 본문입니다.'), upd?.summary);
      const img2 = await mkBlob(e, 'png', 100, 60, '#c2410c');
      const cur1 = (await getC(e, c1.id)) as C & { images: unknown[] };
      await panel.evaluate(([id, imgs]) => chrome.runtime.sendMessage({ t: 'update', id, images: imgs }), [c1.id, [...cur1.images, { sha: img2, type: 'image/png', w: 100, h: 60, name: '그림-2.png' }]] as const);
      const att4 = await until(async () => ((await issue(key1))?.attachments.length === 4 ? issue(key1) : null), 6000);
      check('나중에 붙인 그림 → 첨부 하나만 더 (먼저 것은 다시 올리지 않는다)', !!att4 && att4.attachments[3].name === '그림-2.png', JSON.stringify((await issue(key1))?.attachments.map((a) => a.name)));

      // 그룹 보내기 — 라벨로 (안쪽 그룹 포함, 이미 보낸 것은 뺀다)
      const gsel = (id: string) => `.group[data-id="${id}"] > .group-head`;
      await panel.click(`${gsel(gLogin.id)} .gsend`);
      const gp = await until(() => panel.$('.jpop.group-pop'), 3000);
      const gpi = await panel.evaluate(() => ({ h: document.querySelector('.jpop .pop-h')?.textContent ?? '', note: document.querySelector('.jpop .pop-note')?.textContent ?? '', seg: [...document.querySelectorAll('.jpop .seg button')].map((b) => `${b.textContent}${b.classList.contains('is-on') ? '*' : ''}`).join('|'), expl: document.querySelector('.jpop .seg-note')?.textContent ?? '', go: document.querySelector('.jpop button[type=submit]')?.textContent ?? '' }));
      check('그룹 보내기 창 — 개수 · 이미 보낸 것 빼기 · 라벨/상위 이슈 고르기', !!gp && gpi.h === '그룹 ‘로그인 화면’ Comment 1개 보내기' && gpi.note.includes('이미 보낸 2개') && gpi.seg === '그룹을 라벨로*|그룹을 상위 이슈로' && gpi.expl.includes('로그인-화면') && gpi.expl.includes('로그인-화면-입력-칸') && gpi.go === '1개 보내기', JSON.stringify(gpi));
      await panel.click('.jpop button[type=submit]');
      const s3 = await until(async () => (await getC(e, c3.id))?.jira, 8000);
      const i3 = s3 ? await issue(s3.key) : undefined;
      check('그룹을 라벨로 — 안쪽 그룹은 위 그룹부터의 이름 라벨', JSON.stringify(i3?.labels) === '["로그인-화면-입력-칸"]', JSON.stringify(i3?.labels));

      // 그룹 보내기 — 상위 이슈로 (그룹 이름 · 상위 유형 워크스트림), 하위 이슈에 parent
      await panel.click(`${gsel(gHead.id)} .gsend`);
      await until(() => panel.$('.jpop.group-pop'), 3000);
      await panel.click('.jpop .seg button:has-text("그룹을 상위 이슈로")');
      check('상위 이슈 고르기 — 설명이 바뀐다', ((await panel.textContent('.jpop .seg-note')) ?? '').includes('상위 이슈 하나를 만들고 2개를'));
      await panel.click('.jpop button[type=submit]');
      const s4 = await until(async () => (await getC(e, c4.id))?.jira, 8000);
      const s5 = await until(async () => (await getC(e, c5.id))?.jira, 8000);
      const parent = (await state()).issues.find((i) => i.summary === '헤더');
      check('그룹을 상위 이슈로 — 그룹 이름의 워크스트림 하나 + 하위 이슈 둘', !!parent && parent.type === '10012' && !!s4 && !!s5 && (await issue(s4.key))?.parent === parent.key && (await issue(s5.key))?.parent === parent.key, JSON.stringify({ parent: parent?.key, t: parent?.type }));
      const gOpen = await until(() => panel.$(`${gsel(gHead.id)} .gsend.sent`), 4000);
      check('상위 이슈로 보낸 그룹 — 머리의 ✈ 자리가 Jira에서 보기 · 키', !!gOpen && (await gOpen.getAttribute('title')) === `Jira에서 보기 · ${parent?.key}`);
      // D. 상위 이슈로 보낸 그룹에 나중에 넣은 Comment — 그 아래로
      const c7 = await save({ title: '검색 칸 높이', body: '다른 칸보다 2px 낮습니다.', group: gHead.id });
      await until(() => panel.$(`${card(c7.id)} .btn.jira`), 4000);
      await panel.click(`${card(c7.id)} .btn.jira`);
      await until(() => panel.$('.jpop.send-pop'), 3000);
      const parentRow = await panel.$$eval('.jpop .kv .k', (ks) => ks.map((k) => `${k.textContent}=${k.nextElementSibling?.textContent}`).join(','));
      check('나중에 보낼 때 — 확인 창에 상위 이슈', parentRow.includes(`상위 이슈=${parent?.key}`), parentRow);
      await panel.click('.jpop button[type=submit]');
      const s7 = await until(async () => (await getC(e, c7.id))?.jira, 8000);
      check('나중에 보낸 Comment — 상위 이슈 아래로', !!s7 && (await issue(s7.key))?.parent === parent?.key);

      // 상위 이슈 연결을 Jira 가 받지 않으면 — 라벨로 대신하고 그렇게 말한다
      await setMock({ rejectParent: true });
      await panel.click(`${gsel(gFoot.id)} .gsend`);
      await until(() => panel.$('.jpop.group-pop'), 3000);
      await panel.click('.jpop .seg button:has-text("그룹을 상위 이슈로")');
      await panel.evaluate(() => { document.getElementById('msg')!.textContent = ''; });
      await panel.click('.jpop button[type=submit]');
      const s6 = await until(async () => (await getC(e, c6.id))?.jira, 8000);
      const i6 = s6 ? await issue(s6.key) : undefined;
      const m6 = (await until(async () => (await panel.textContent('#msg')) || null, 4000)) ?? '';
      check('상위 이슈 연결 거절 → 라벨로 보내고 알린다', !!i6 && !i6.parent && JSON.stringify(i6.labels) === '["푸터"]' && m6.includes('상위 이슈 연결을 받지 않아'), `${JSON.stringify(i6?.labels)} ${m6}`);
      await setMock({ rejectParent: false });

      // 지워진 이슈 — 열 때 알리고 보내기 전으로
      await setMock({ remove: s3!.key });
      await panel.click(`${card(c3.id)} .btn.jira.sent`);
      const gone = await until(async () => ((await getC(e, c3.id))?.jira ? null : true), 5000);
      const goneMsg = (await panel.textContent('#msg')) ?? '';
      check('Jira 에서 지워진 이슈 — 알리고 "Jira로 보내기" 로 돌아간다', !!gone && goneMsg.includes(`이슈 ${s3!.key} 가 없습니다`) && !!(await until(() => panel.$(`${card(c3.id)} .btn.jira:not(.sent)`), 3000)), goneMsg);

      // E. 동기화 실패 — 한 줄 + Jira Login, 그동안 바꾼 완료는 그대로 두고 다음 동기화 때 넣는다
      const lo = await e.ctx.newPage();
      await lo.goto(`${jira.url}/logout`);
      await lo.close();
      await front();
      await panel.click(`${card(c2.id)} .done-check`);
      await until(async () => (await getC(e, c2.id))?.done, 3000);
      await syncPanel();
      const line = await until(() => panel.$('#jira-line:not([hidden])'), 6000);
      const lineText = (await panel.textContent('#jira-line .jl-text')) ?? '';
      check('동기화 실패 — 패널에 한 줄 "Jira 동기화 실패 — 로그인 필요" + Jira Login', !!line && lineText === 'Jira 동기화 실패 — 로그인 필요' && (await panel.isVisible('#jira-line .jl-login')), lineText);
      const c2now = await getC(e, c2.id);
      check('동기화 실패 — 로컬 완료는 그대로(넣을 것으로 남긴다)', !!c2now?.done && c2now.jira?.wantDone === true, JSON.stringify(c2now?.jira));
      const li = await e.ctx.newPage();
      await li.goto(`${jira.url}/login`);
      await li.close();
      await front();
      await syncPanel();
      check('다시 로그인 → 다음 동기화에서 완료를 넣고 한 줄이 사라진다', !!(await until(async () => (await issue(s2!.key))?.status === '완료' && (await panel.isHidden('#jira-line')), 6000)), `${(await issue(s2!.key))?.status} · ${await panel.textContent('#jira-line')} · ${JSON.stringify(await sw(e, 'jiraSync', origin))} · ${JSON.stringify((await getC(e, c2.id))?.jira)}`);

      // 설정 — 줄 추가 · 고침(라벨) · 지우기
      await panel.click('#settings');
      await until(() => panel.$('#jira-sheet:not([hidden])'), 3000);
      check('설정 창 — 지금 사이트 줄이 초록 테두리, 저장하고 보내기 없음', !!(await panel.$('.map.is-cur')) && !(await panel.$('.j-go')) && !!(await panel.$('.sheet-note')));
      await panel.click('.map.is-cur .chip.add');
      await panel.fill('.map.is-cur .chip-in', 'terrarium qa');
      await panel.press('.map.is-cur .chip-in', 'Enter');
      const lab = await until(async () => ((await e.sw.evaluate(() => chrome.storage.local.get('jira'))).jira as { maps: { labels: string[] }[] }).maps[0].labels.join() === 'terrarium-qa' || null, 3000);
      check('라벨 추가 — 빈칸은 - 로', !!lab && (await panel.textContent('.map.is-cur .chip')) === 'terrarium-qa×');
      await panel.click('.add-site');
      await until(() => panel.$('.map .site-in'), 3000);
      await panel.fill('.map .site-in', 'https://other.example.com/app');
      await panel.press('.map .site-in', 'Tab');
      const two = await until(async () => {
        const m = ((await e.sw.evaluate(() => chrome.storage.local.get('jira'))).jira as { maps: { site: string }[] }).maps;
        return m.some((x) => x.site === 'https://other.example.com') ? m : null;
      }, 3000);
      check('+ 사이트 추가 — 사이트를 쳐 넣은 새 줄', !!two && two.length === 2);
      await panel.click('.map[data-site="https://other.example.com"] .map-del');
      const one = await until(async () => (((await e.sw.evaluate(() => chrome.storage.local.get('jira'))).jira as { maps: unknown[] }).maps.length === 1 ? true : null), 3000);
      check('줄 지우기 (휴지통)', !!one && !(await panel.$('.map[data-site="https://other.example.com"]')));
      // 라벨이 있으면 보낸다
      await panel.keyboard.press('Escape');
      check('설정 창 — Esc 로 닫힌다', await panel.$eval('#jira-sheet', (s) => (s as HTMLElement).hidden));
      await panel.click(`${card(c3.id)} .btn.jira`);
      await until(() => panel.$('.jpop.send-pop'), 3000);
      const labRow = await panel.$$eval('.jpop .kv .k', (ks) => ks.map((k) => k.textContent).join(','));
      await panel.click('.jpop button[type=submit]');
      const s3b = await until(async () => (await getC(e, c3.id))?.jira, 8000);
      check('라벨을 넣으면 확인 창에 라벨 줄 · 이슈에 라벨', labRow.includes('라벨') && !!s3b && JSON.stringify((await issue(s3b.key))?.labels) === '["terrarium-qa"]', `${labRow} ${JSON.stringify(s3b && (await issue(s3b.key))?.labels)}`);

      // 데이터 센터(REST v2 · 글 설명) · 쿠키가 없으면 개인 토큰(Bearer)
      const dcBase = dc.url.replace('localhost', '127.0.0.1');
      const dcSite = 'https://dc-site.example.com';
      await e.sw.evaluate(async ([dcBase, dcSite]) => {
        const r = (await chrome.storage.local.get('jira')).jira as { maps: unknown[] };
        await chrome.storage.local.set({ jira: { ...r, maps: [...r.maps, { site: dcSite, base: dcBase, project: 'QA', type: '1', typeName: '버그', labels: [] }] }, jiraAuth: { [new URL(dcBase).host]: { token: 'pat' } } });
      }, [dcBase, dcSite] as const);
      const cd = await sw<C>(e, 'save', { url: `${dcSite}/list`, page: `${dcSite}/list`, title: '데이터 센터로', body: '본문 한 줄' });
      const rd = await panel.evaluate((id) => chrome.runtime.sendMessage({ t: 'jiraSend', id }), cd.id) as { key?: string; error?: string };
      const dcState = (await (await fetch(`${dc.url}/__mock/state`)).json()) as { issues: MockIssue[]; log: { method: string; path: string; auth: string }[] };
      const di = dcState.issues.find((i) => i.key === rd.key);
      check('데이터 센터 — REST v2 · 설명은 글 · 개인 토큰(Bearer)으로', !!di && typeof di.description === 'string' && (di.description as string).startsWith('본문 한 줄\n\n페이지 주소: ') && dcState.log.some((l) => l.method === 'POST' && l.path === '/rest/api/2/issue' && l.auth === 'token'), JSON.stringify(rd) + JSON.stringify(dcState.log.slice(-6)));
      const tokLeak = JSON.stringify(await e.sw.evaluate(() => chrome.storage.local.get('jira')));
      check('토큰은 jira 설정과 따로 (jiraAuth)', !tokLeak.includes('pat'));

      // 내보낸 문서 — 이슈 키 · 주소
      const STUB = `window.showSaveFilePicker = async (o) => (await navigator.storage.getDirectory()).getFileHandle(o.suggestedName, { create: true });`;
      await panel.evaluate(STUB);
      await panel.evaluate(() => { document.getElementById('msg')!.textContent = ''; });
      await panel.click('#save');
      await panel.click('#save-now');
      const sm = (await until(async () => ((await panel.textContent('#msg')) ?? '').startsWith('저장 — ') ? panel.textContent('#msg') : null, 15000)) ?? '';
      const fname = /저장 — (.+?\.terr\.html)/.exec(sm)?.[1] ?? '';
      const html = fname ? await panel.evaluate(async (n) => (await (await (await navigator.storage.getDirectory()).getFileHandle(n)).getFile()).text(), fname) : '';
      const file = join(tempDir('jiraexp'), 'doc.terr.html');
      writeFileSync(file, html);
      const doc = html ? parseManna(readFileSync(file, 'utf8')).doc : null;
      const a1 = doc?.screens[0].annotations.find((a) => a.id === c1.id);
      check('내보낸 문서 — Comment 에 이슈 키 · 주소 (동기화 표시는 걷는다), 답글의 댓글 id', a1?.jira?.key === key1 && a1.jira.url === sent1?.url && !('att' in (a1.jira as object)) && !('cat' in (a1.jira as object)) && a1.replies.every((r) => !!r.jira), JSON.stringify(a1?.jira));

      // F. 여러 개 선택 → Jira로 보내기 — 연결 없는 다른 사이트에서
      const { url: SITE2, server: server2 } = await serve('example/proto');
      e.ctx.on('close', () => server2.close());
      const o2 = new URL(SITE2).origin;
      const p2 = await e.ctx.newPage();
      await p2.goto(SITE2, { waitUntil: 'load' });
      const tid2 = await e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, o2);
      await sw(e, 'enableSite', o2, tid2);
      const gA = await sw<G>(e, 'addGroup', o2, '설비 목록');
      const gB = await sw<G>(e, 'addGroup', o2, '알람');
      const save2 = (d: Record<string, unknown>) => sw<C>(e, 'save', { url: SITE2, page: o2 + new URL(SITE2).pathname, pageTitle: '설비', body: '본문', ...d });
      const q1 = await save2({ title: '설비 목록 정렬이 안 됨', group: gA.id });
      const q2 = await save2({ title: '상태 칩 색이 흐림', group: gA.id });
      const q3 = await save2({ title: '검색 칸 안내 문구 잘림', group: gA.id });
      const q4 = await save2({ title: '알람 시간이 UTC 로 보임', group: gB.id });
      const q5 = await save2({ title: '알람 소리 끄기 버튼 없음', group: gB.id });
      const q6 = await save2({ title: '새로고침 주기 표시' });
      const q7 = await save2({ title: '내보내기 단추 권한 확인' });
      await p2.bringToFront();
      await until(() => panel.evaluate((h) => document.getElementById('l-path')?.textContent?.startsWith(h) ?? false, new URL(SITE2).host), 6000);
      await until(() => panel.$(card(q7.id)), 6000);
      check('Jira 표시 단추 — 보낸 Comment 가 없으면 숨김', await panel.$eval('#jira-vis', (b) => (b as HTMLElement).hidden));
      const tog = async () => panel.$eval('#sel-mode', (b) => ({ on: b.classList.contains('is-on') && b.getAttribute('aria-pressed') === 'true', title: b.getAttribute('title'), last: b.parentElement!.lastElementChild?.id, send: !(document.getElementById('sel-send') as HTMLElement).hidden, boxes: document.querySelectorAll('.card .card-head > .sel:first-child').length }));
      const off0 = await tog();
      check('여러 개 선택 — 그룹 줄 오른쪽 끝 토글(꺼짐), 체크 · ✈ 없음', !off0.on && off0.title === '여러 개 선택' && off0.last === 'sel-send' && !off0.send && off0.boxes === 0, JSON.stringify(off0));
      await panel.click('#sel-mode');
      await until(() => panel.$('.card .sel'), 3000);
      const on1 = await tog();
      const go1 = await panel.$eval('#sel-send', (b) => ({ dis: (b as HTMLButtonElement).disabled, title: b.getAttribute('title'), cnt: (b.querySelector('.cnt') as HTMLElement).hidden, bg: getComputedStyle(document.getElementById('sel-mode')!).backgroundColor }));
      check('여러 개 선택 켬 — 초록 토글 · 카드마다 맨 왼쪽 체크 · ✈ 는 꺼짐(0개, 배지 없음)', on1.on && on1.send && on1.boxes === 7 && go1.dis && go1.title === 'Jira로 보내기' && go1.cnt && go1.bg === 'rgb(63, 125, 43)', JSON.stringify({ on1, go1 }));
      await panel.click('#sel-mode');
      const off1 = await until(async () => ((await tog()).boxes === 0 ? tog() : null), 3000);
      check('토글을 다시 누르면 닫힌다 — 체크 · ✈ 가 사라진다', !!off1 && !off1.on && !off1.send);

      // 연결 없는 사이트 — 고른 것을 보내면 설정 창, 저장하고 보내기로 이어서 모두
      await panel.click('#sel-mode');
      await panel.click(`${card(q1.id)} .sel`);
      await until(() => panel.$(`${card(q1.id)}.is-sel`), 3000);
      check('체크하면 고른 카드 — 연한 초록 바탕 · 초록 테두리, ✈ 배지 1', await panel.$eval(card(q1.id), (c) => c.classList.contains('is-sel') && getComputedStyle(c).borderTopColor !== getComputedStyle(document.querySelector('.card:not(.is-sel)')!).borderTopColor) && (await panel.textContent('#sel-send .cnt')) === '1');
      await panel.click('#sel-send');
      await until(() => panel.$('#jira-sheet:not([hidden]) .map.is-cur'), 3000);
      const msg2 = (await panel.textContent('.sheet-msg')) ?? '';
      check('연결 없는 사이트 — ✈ 를 누르면 설정 창(지금 사이트 새 줄, 고른 Comment 개수)', msg2.includes('Jira 연결이 없습니다') && msg2.includes('고른 Comment 1개를') && (await panel.$eval('.map.is-cur .cur-badge', (b) => b.textContent)) === '지금 사이트 · 새 줄', msg2);
      await panel.fill('.map.is-cur .j-base', jira.url);
      await panel.press('.map.is-cur .j-base', 'Tab');
      await until(async () => (await panel.$eval('.map.is-cur .j-base', (i) => (i as HTMLInputElement).value)) === jira.url, 3000);
      await panel.fill('.map.is-cur .j-project', 'QA');
      await panel.press('.map.is-cur .j-project', 'Tab');
      await until(() => panel.$('.j-go:not([disabled])'), 6000);
      await panel.click('.j-go');
      const k1 = await until(async () => (await getC(e, q1.id))?.jira, 8000);
      const after1 = await until(() => panel.$(`${card(q1.id)} .sel.is-sent[disabled]`), 4000);
      check('저장하고 보내기 — 고른 것을 이어서 보내고 선택은 열린 채, 보낸 카드는 체크 꺼짐 · 성공', !!k1 && !!after1 && (await panel.textContent(`${card(q1.id)} .sst.ok`)) === '성공' && (await tog()).on, JSON.stringify(k1));
      const t1 = await panel.$eval(`${card(q1.id)} .sel`, (b) => ({ title: b.getAttribute('title'), checked: b.getAttribute('aria-checked'), sel: b.closest('.card')!.classList.contains('is-sel'), key: !!b.closest('.card')!.querySelector('.btn.jira.sent') }));
      check('보낸 카드 — 체크 꺼짐 · 회색, "이미 Jira로 보냄 · 키", Jira에서 보기는 그대로', t1.title === `이미 Jira로 보냄 · ${k1?.key}` && t1.checked === 'false' && !t1.sel && t1.key, JSON.stringify(t1));
      await panel.click('#sel-mode');
      check('선택을 닫으면 상태 줄이 사라진다', !!(await until(async () => ((await panel.$$('.sst')).length === 0 ? true : null), 3000)));
      await panel.evaluate((id) => chrome.runtime.sendMessage({ t: 'jiraSend', id }), q5.id);
      await until(async () => (await getC(e, q5.id))?.jira, 6000);

      // Shift 범위 — 그룹을 넘어, 보낸 것(q5)은 건너뛴다
      await panel.click('#sel-mode');
      await until(() => panel.$(`${card(q5.id)} .sel.is-sent`), 3000);
      await panel.click(`${card(q2.id)} .sel`);
      await until(() => panel.$(`${card(q2.id)} .sel[aria-checked="true"]`), 3000);
      await panel.click(`${card(q6.id)} .sel`, { modifiers: ['Shift'] });
      await until(() => panel.$(`${card(q6.id)} .sel[aria-checked="true"]`), 3000);
      const picks = async () => panel.$$eval('.card', (cs) => cs.filter((c) => c.querySelector('.sel')?.getAttribute('aria-checked') === 'true').map((c) => (c as HTMLElement).dataset.id));
      const r1 = await picks();
      check('Shift+클릭 — 그 사이를 모두(그룹을 넘어), 보낸 것은 건너뛴다 · 배지 4', JSON.stringify(r1) === JSON.stringify([q2.id, q3.id, q4.id, q6.id]) && (await panel.textContent('#sel-send .cnt')) === '4', JSON.stringify(r1));
      await panel.click('#sel-mode');
      await until(async () => ((await tog()).boxes === 0 ? true : null), 3000);
      // 선택이 꺼진 채 카드 머리 Shift+클릭 → 선택을 켜고 앞서 누른 카드부터
      await panel.click(`${card(q3.id)} .card-head .title`);
      await wait(300);
      await panel.click(`${card(q4.id)} .card-head .title`, { modifiers: ['Shift'] });
      await until(() => panel.$('.card .sel'), 3000);
      const r2 = await picks();
      check('선택이 꺼진 채 머리 Shift+클릭 — 선택을 켜고 앞서 누른 카드부터 그 카드까지', (await tog()).on && JSON.stringify(r2) === JSON.stringify([q3.id, q4.id]), JSON.stringify(r2));
      await panel.click(`${card(q2.id)} .sel`);
      await until(() => panel.$(`${card(q2.id)} .sel[aria-checked="true"]`), 3000);

      // 하나씩 보내기 — 대기중 · 성공, 배지 끝낸 수/전체
      await setMock({ createDelay: 500 });
      await panel.evaluate((ids) => {
        const w = window as unknown as { __snaps: unknown[] };
        w.__snaps = [];
        new MutationObserver(() => {
          const b = document.getElementById('sel-send') as HTMLButtonElement;
          const c = b.querySelector('.cnt') as HTMLElement;
          w.__snaps.push({ cnt: c.hidden ? '' : c.textContent, title: b.title, dis: b.disabled, tog: (document.getElementById('sel-mode') as HTMLButtonElement).disabled, boxDis: [...document.querySelectorAll('.card .sel')].every((x) => (x as HTMLButtonElement).disabled), st: ids.map((id) => document.querySelector(`.card[data-id="${id}"] .sst`)?.textContent ?? '') });
        }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      }, [q2.id, q3.id, q4.id]);
      await panel.click('#sel-send');
      const all3 = await until(async () => ((await getC(e, q2.id))?.jira && (await getC(e, q3.id))?.jira && (await getC(e, q4.id))?.jira ? true : null), 12000);
      await until(async () => ((await panel.textContent(`${card(q4.id)} .sst`)) === '성공' && !(await panel.$eval('#sel-mode', (b) => (b as HTMLButtonElement).disabled)) ? true : null), 4000);
      type Snap = { cnt: string; title: string; dis: boolean; tog: boolean; boxDis: boolean; st: string[] };
      const snaps = await panel.evaluate(() => (window as unknown as { __snaps: Snap[] }).__snaps);
      const waitAll = snaps.find((x) => x.st.every((t) => t === '대기중'));
      const oneOf3 = snaps.find((x) => x.cnt === '1/3' && x.st.join() === '성공,대기중,대기중');
      check('보내는 중 — 고른 카드 모두 "대기중", ✈ 꺼짐 · "보내는 중", 토글 · 체크도 꺼짐', !!waitAll && waitAll.dis && waitAll.title === '보내는 중' && waitAll.tog && waitAll.boxDis, JSON.stringify(waitAll));
      check('하나씩 차례로 — 배지 1/3 일 때 첫째 성공 · 나머지 대기중', !!all3 && !!oneOf3, JSON.stringify(snaps.map((x) => `${x.cnt}|${x.st.join('/')}`).filter((v, i, a) => a.indexOf(v) === i)));
      const ord = (await state()).issues.filter((i) => [q2, q3, q4].some((m) => m.title === i.summary)).map((i) => i.summary);
      check('보낸 차례 = 패널 차례', JSON.stringify(ord) === JSON.stringify([q2.title, q3.title, q4.title]), JSON.stringify(ord));
      const done3 = await panel.evaluate((ids) => ids.map((id) => ({ st: document.querySelector(`.card[data-id="${id}"] .sst.ok`)?.textContent, sent: !!document.querySelector(`.card[data-id="${id}"] .sel.is-sent[disabled]`), key: !!document.querySelector(`.card[data-id="${id}"] .btn.jira.sent`) })), [q2.id, q3.id, q4.id]);
      const goAfter = await panel.$eval('#sel-send', (b) => ({ dis: (b as HTMLButtonElement).disabled, cnt: (b.querySelector('.cnt') as HTMLElement).hidden, title: b.getAttribute('title') }));
      check('보낸 뒤 — 선택은 열린 채, 성공한 카드는 보낸 것(체크 꺼짐 · 키), ✈ 는 0개로 꺼짐', done3.every((x) => x.st === '성공' && x.sent && x.key) && goAfter.dis && goAfter.cnt && goAfter.title === 'Jira로 보내기' && (await tog()).on, JSON.stringify({ done3, goAfter }));
      await setMock({ createDelay: 0 });

      // 실패 — "실패 : 이유"(빨간 글 · 테두리), 체크는 남아 다시 누르면 그것만 다시
      await setMock({ denySummary: '권한 확인' });
      await panel.click(`${card(q6.id)} .sel`);
      await until(() => panel.$(`${card(q6.id)} .sel[aria-checked="true"]`), 3000);
      await panel.click(`${card(q7.id)} .sel`);
      await until(() => panel.$(`${card(q7.id)} .sel[aria-checked="true"]`), 3000);
      await panel.click('#sel-send');
      const f7 = await until(async () => (await panel.textContent(`${card(q7.id)} .sst.err`)) || null, 8000);
      await until(async () => ((await panel.textContent(`${card(q6.id)} .sst`)) === '성공' ? true : null), 4000);
      const fail7 = await panel.$eval(card(q7.id), (c) => ({ fail: c.classList.contains('is-fail'), checked: c.querySelector('.sel')?.getAttribute('aria-checked'), color: getComputedStyle(c.querySelector('.sst')!).color }));
      check('실패 — "실패 : 권한 없음" 빨간 글 · 빨간 테두리, 체크는 남는다 · 배지 1', f7 === '실패 : 권한 없음' && fail7.fail && fail7.checked === 'true' && fail7.color === 'rgb(154, 75, 58)' && (await panel.textContent('#sel-send .cnt')) === '1' && !(await getC(e, q7.id))?.jira && !!(await getC(e, q6.id))?.jira, JSON.stringify({ f7, fail7 }));
      await setMock({ denySummary: '' });
      const before7 = (await state()).issues.length;
      await panel.click('#sel-send');
      const k7 = await until(async () => (await getC(e, q7.id))?.jira, 8000);
      await until(async () => ((await panel.textContent(`${card(q7.id)} .sst`)) === '성공' ? true : null), 4000);
      check('다시 누르면 실패한 것만 다시 보낸다 — 성공', !!k7 && (await state()).issues.length === before7 + 1 && (await panel.textContent(`${card(q7.id)} .sst`)) === '성공' && !(await panel.$(`${card(q7.id)}.is-fail`)));
      await panel.click('#sel-mode');
      await until(async () => ((await tog()).boxes === 0 ? true : null), 3000);

      // G. Jira 표시 보이기 · 숨기기 — 완료 보기 바로 오른쪽, 보낸 수, 끄면 키 칩 · Jira에서 보기 · 상태를 숨긴다
      const q8 = await save2({ title: '로그 보기 단추 위치' });
      await until(() => panel.$(card(q8.id)), 4000);
      await panel.click(`${card(q4.id)} .tagb`);
      await until(() => panel.$(`${card(q4.id)}.is-folded .jira-key`), 3000);
      const jv = async () => panel.$eval('#jira-vis', (b) => ({ hidden: (b as HTMLElement).hidden, n: b.querySelector('span')?.textContent, on: b.classList.contains('is-on') && b.getAttribute('aria-pressed') === 'true', title: b.getAttribute('title'), prev: b.previousElementSibling?.id, svg: !!b.querySelector('svg'), color: getComputedStyle(b).color }));
      const jv1 = await jv();
      check('Jira 표시 단추 — 완료 보기 바로 오른쪽 · 보낸 수 7 · 켜짐(초록) "Jira 표시 숨기기"', !jv1.hidden && jv1.n === '7' && jv1.on && jv1.title === 'Jira 표시 숨기기' && jv1.prev === 'done-toggle' && jv1.svg && jv1.color === 'rgb(63, 125, 43)', JSON.stringify(jv1));
      const marks = () => panel.evaluate(() => ({ chip: document.querySelectorAll('#list .jira-key').length, open: document.querySelectorAll('#list .btn.jira.sent').length, st: document.querySelectorAll('#list .jira-st').length, plane: document.querySelectorAll('#list .btn.jira:not(.sent)').length }));
      const m1 = await marks();
      await panel.click('#jira-vis');
      await until(async () => ((await jv()).on ? null : true), 3000);
      const jv2 = await jv();
      const m2 = await marks();
      check('끄면 — 키 칩 · Jira에서 보기 · 상태 글자가 사라지고 안 보낸 카드의 ✈ 는 남는다 · "Jira 표시 보기"', m1.chip === 1 && m1.open === 6 && m1.st === 6 && m2.chip === 0 && m2.open === 0 && m2.st === 0 && m2.plane === 1 && !!(await panel.$(`${card(q8.id)} .btn.jira:not(.sent)`)) && jv2.title === 'Jira 표시 보기' && jv2.n === '7' && !jv2.hidden, JSON.stringify({ m1, m2, jv2 }));
      await panel.click('#sel-mode');
      await until(() => panel.$('.card .sel'), 3000);
      check('끈 채 여러 개 선택 — 보낸 카드의 체크는 그대로 꺼짐', await panel.$eval(`${card(q1.id)} .sel`, (b) => (b as HTMLButtonElement).disabled && b.classList.contains('is-sent')) && !(await panel.$eval(`${card(q8.id)} .sel`, (b) => (b as HTMLButtonElement).disabled)));
      await panel.click('#sel-mode');
      await until(async () => ((await tog()).boxes === 0 ? true : null), 3000);
      await panel.reload();
      await until(() => panel.$(card(q8.id)), 6000);
      const jv3 = await jv();
      const hide = ((await e.sw.evaluate(() => chrome.storage.local.get('jiraHide'))).jiraHide ?? {}) as Record<string, boolean>;
      check('패널을 다시 열어도 꺼진 채 (chrome.storage.local jiraHide, 사이트마다)', !jv3.on && jv3.title === 'Jira 표시 보기' && (await marks()).open === 0 && hide[o2] === true, JSON.stringify({ jv3, hide }));
      await panel.click('#jira-vis');
      await until(async () => ((await jv()).on ? true : null), 3000);
      const m3 = await marks();
      check('다시 켜면 — 키 칩 · Jira에서 보기 · 상태가 돌아온다', m3.chip === 1 && m3.open === 6 && m3.st === 6, JSON.stringify(m3));
      await p2.close();
      await front();

      check('패널 — 오류 없음', !errs.length, errs.join(' / '));
    },
  },
  {
    /* 실패 · 경합 — 한 Comment 가 막혀도 나머지는 돌고, 다시 해도 같은 실패는 다시 넣지 않고, 원인은 console.warn('테라리움: …') 에 남는다.
     *   첨부(깨진 캡처 · 없는 파일 · 500 · 400 · 중간에 401) · 라벨 거절 · 겹친 보내기/동기화/답글/고침 · 전환 없음 · 전환 400 · 지워진 이슈 ·
     *   받지 않는 답글 · 찾기 뒤에 바뀐 완료 · 120개 동기화(50개씩, 방송 한 번) · 지워진 키 · 로그인 없는 404 · SSO 200 HTML ·
     *   Jira 주소를 바꾸면 유형 · 라벨 칸 여부를 걷는다 · service worker 가 답하지 않을 때(여러 개 · 하나 · 동기화) */
    name: 'ext-jira-fail',
    kind: 'ext',
    files,
    async run() {
      const jira = await startMockJira('cloud');
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => {
        server.close();
        void jira.close();
      });
      // service worker · 패널의 console.warn — 화면에 띄우지 않는 실패도 여기에는 꼭 남아야 한다
      const swWarns: string[] = [];
      e.sw.on('console', (m) => {
        if (m.type() === 'warning') swWarns.push(m.text());
      });
      const panelWarns: string[] = [];
      const warnedIn = async (list: string[], from: number, ...parts: string[]) => !!(await until(() => (list.slice(from).some((w) => w.startsWith('테라리움: ') && parts.every((p) => w.includes(p))) ? true : null), 5000));
      const swWarned = (from: number, ...parts: string[]) => warnedIn(swWarns, from, ...parts);
      await e.sw.evaluate(() => console.warn('테라리움: 시험 — console 이 잡히는지'));
      check('service worker console.warn 을 모은다', await swWarned(0, '시험'), JSON.stringify(swWarns));

      type St = { issues: MockIssue[]; log: { method: string; path: string; origin?: string; auth: string }[] };
      const state = async () => (await (await fetch(`${jira.url}/__mock/state`)).json()) as St;
      const issue = async (key: string) => (await state()).issues.find((i) => i.key === key);
      const setMock = (b: unknown) => fetch(`${jira.url}/__mock/set`, { method: 'POST', body: JSON.stringify(b) });
      const logLen = async () => (await state()).log.length;
      const logSince = async (n: number) => (await state()).log.slice(n);

      const lp = await e.ctx.newPage();
      await lp.goto(`${jira.url}/login`);
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await wait(500);
      const origin = new URL(SITE).origin;
      const rootPage = origin + new URL(SITE).pathname;
      const tid = await e.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id ?? -1, origin);
      await sw(e, 'enableSite', origin, tid);
      type Map0 = { site: string; base: string; project: string; type: string; typeName?: string; labels: string[]; hasLabels?: boolean };
      const maps = async () => ((await e.sw.evaluate(() => chrome.storage.local.get('jira'))).jira as { maps: Map0[] } | undefined)?.maps ?? [];
      const setMaps = (ms: Map0[]) => e.sw.evaluate(async (ms) => {
        const r = ((await chrome.storage.local.get('jira')).jira ?? {}) as Record<string, unknown>;
        await chrome.storage.local.set({ jira: { groups: {}, deploy: {}, who: {}, ...r, maps: ms } });
      }, ms);
      const MAP: Map0 = { site: origin, base: jira.url, project: 'QA', type: '10010', typeName: '버그', labels: [], hasLabels: true };
      await setMaps([MAP]);

      const panel = await e.ctx.newPage();
      panel.on('dialog', (d) => void d.accept());
      const errs: string[] = [];
      panel.on('pageerror', (x) => errs.push(x.message));
      panel.on('console', (m) => {
        if (m.type() === 'warning') panelWarns.push(m.text());
      });
      await panel.goto(`chrome-extension://${e.id}/panel.html`);
      await page.bringToFront();
      const onSite = () => until(() => panel.evaluate((h) => document.getElementById('l-path')?.textContent?.startsWith(h) ?? false, new URL(SITE).host), 6000);
      await onSite();

      type Cx = C & { jira?: C['jira'] & { gone?: boolean; attFail?: Record<string, number>; badReplies?: string[]; doneHold?: string; dirty?: boolean; big?: string[] }; images?: { sha: string }[] };
      const get = (id: string) => getC(e, id) as Promise<Cx | undefined>;
      const save = (d: Record<string, unknown>) => sw<C>(e, 'save', { url: `${SITE}?f=1`, page: rootPage, pageTitle: 'P', body: '본문', ...d });
      const msg = <T>(m: Record<string, unknown>) => panel.evaluate((m) => chrome.runtime.sendMessage(m), m) as Promise<T>;
      type Sent = { key: string; url: string; failed: string[]; error?: string };
      const send = (id: string) => msg<Sent>({ t: 'jiraSend', id });
      const syncSite = (site = origin) => sw<{ ok?: true; changed?: number; error?: string; login?: string }>(e, 'jiraSync', site);
      const errLine = async (site = origin) => (((await e.sw.evaluate(() => chrome.storage.session.get('jiraErr'))).jiraErr ?? {}) as Record<string, { text: string; login?: string }>)[site];
      const img = (sha: string, name: string) => ({ sha, type: 'image/png', w: 120, h: 80, name });
      const attPosts = async (key: string, from = 0) => (await logSince(from)).filter((l) => l.method === 'POST' && l.path === `/rest/api/3/issue/${key}/attachments`).length;
      const cmtPosts = async (key: string, from = 0) => (await logSince(from)).filter((l) => l.method === 'POST' && l.path === `/rest/api/3/issue/${key}/comment`).length;

      const c1 = await save({ title: '기본' });
      const r1 = await send(c1.id);
      check('준비 — 보내기', /^QA-\d+$/.test(r1.key ?? ''), JSON.stringify(r1));
      const k1 = r1.key;

      // B9 — 라벨 칸 여부를 모르는 채(createmeta 실패) 라벨을 넣었는데 Jira 가 받지 않으면: 라벨 없이 다시 만들고 앞으로 라벨 없이
      await setMaps([{ ...MAP, labels: ['qa-label'], hasLabels: undefined }]);
      await setMock({ rejectLabels: true });
      let w0 = swWarns.length;
      const c2 = await save({ title: '라벨 거절' });
      const r2 = await send(c2.id);
      const i2 = r2.key ? await issue(r2.key) : undefined;
      check('라벨 거절(400) → 라벨 없이 다시 만든다 · 이 사이트는 hasLabels=false', !!i2 && !i2.labels && (await maps())[0].hasLabels === false && (await swWarned(w0, '라벨을 받지 않는다', origin, 'qa-label')), JSON.stringify({ r2, labels: i2?.labels, maps: await maps() }));
      const c2b = await save({ title: '라벨 거절 뒤' });
      const before2b = (await state()).log.filter((l) => l.method === 'POST' && l.path === '/rest/api/3/issue').length;
      const r2b = await send(c2b.id);
      const after2b = (await state()).log.filter((l) => l.method === 'POST' && l.path === '/rest/api/3/issue').length;
      check('라벨 거절 뒤 — 다음 보내기는 처음부터 라벨 없이 (한 번에)', !!r2b.key && after2b - before2b === 1, `${before2b}→${after2b}`);
      await setMock({ rejectLabels: false });
      await setMaps([MAP]);

      // B6 · B5 — 깨진 캡처 · 저장소에 없는 그림이 있어도 나머지는 올린다. 보낼 때 500 으로 막힌 캡처도 다음 동기화 때 다시
      const junk = await e.sw.evaluate(async () => {
        const blob = new Blob([new Uint8Array(3000).fill(3)], { type: 'image/png' });
        const d = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        const sha = Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
        await (self as unknown as { __terr: { putBlob: (b: unknown) => Promise<void> } }).__terr.putBlob({ sha, type: blob.type, data: blob });
        return sha;
      });
      const clipOk = await mkBlob(e, 'webm');
      const imgGone = await mkBlob(e, 'png', 90, 60, '#123456');
      const c3 = await save({
        title: '깨진 첨부',
        shot: { sha: junk, w: 800, h: 500, box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } },
        clips: [{ id: 'k3', sha: clipOk, type: 'video/webm', ms: 3000, w: 640, h: 400, author: '', at: new Date().toISOString() }],
        images: [img(imgGone, '사라진.png')],
      });
      await e.sw.evaluate(
        (sha) =>
          new Promise<void>((ok, no) => {
            const r = indexedDB.open('terrarium');
            r.onsuccess = () => {
              const tx = r.result.transaction('blobs', 'readwrite');
              tx.objectStore('blobs').delete(sha);
              tx.oncomplete = () => ok();
              tx.onerror = () => no(tx.error);
            };
            r.onerror = () => no(r.error);
          }),
        imgGone,
      );
      await setMock({ attachStatus: 500 });
      w0 = swWarns.length;
      const r3 = await send(c3.id);
      const k3 = r3.key;
      const s3 = await get(c3.id);
      check('첨부 500 — 이슈는 만들고, 올리지 못한 것은 횟수만(1) · 없는 그림은 다시 찾지 않게(3)', !!k3 && r3.failed.length === 2 && r3.failed.every((f) => f.includes('HTTP 500')) && (s3?.jira?.att ?? []).length === 0 && s3?.jira?.attFail?.[`shot:${junk}`] === 1 && s3?.jira?.attFail?.[clipOk] === 1 && s3?.jira?.attFail?.[imgGone] === 3, JSON.stringify({ r3, jira: s3?.jira }));
      check('깨진 캡처 · 없는 그림 · 500 — 원인이 warn 에 (sha · 키)', (await swWarned(w0, '화면 캡처를 그림으로 읽지 못했다', junk)) && (await swWarned(w0, '저장소에 없다', imgGone)) && (await swWarned(w0, '첨부를 Jira 가 받지 않았다', k3, '500')), swWarns.slice(w0).join('\n'));
      await setMock({ attachStatus: 0 });
      let l0 = await logLen();
      const sy3 = await syncSite();
      const i3 = await issue(k3);
      const s3b = await get(c3.id);
      check('동기화 — 보낼 때 막힌 캡처 · 녹화를 다시 올린다 (없는 그림은 찾지 않는다)', !!sy3.ok && i3?.attachments.map((a) => a.name).join() === '화면캡처.png,녹화-1.webm' && (s3b?.jira?.att ?? []).includes(`shot:${junk}`) && (s3b?.jira?.att ?? []).includes(clipOk) && JSON.stringify(s3b?.jira?.attFail) === JSON.stringify({ [imgGone]: 3 }) && (await attPosts(k3, l0)) === 2, JSON.stringify({ sy3, att: i3?.attachments.map((a) => a.name), jira: s3b?.jira }));
      l0 = await logLen();
      await syncSite();
      check('다시 동기화 — 올린 것은 다시 올리지 않는다', (await attPosts(k3, l0)) === 0);

      // B1(첨부) — 4xx 는 다시 올리지 않는다, 5xx 는 3번까지
      const img4 = await mkBlob(e, 'png', 80, 50, '#445566');
      const c4 = await save({ title: '첨부 400', images: [img(img4, '그림4.png')] });
      await setMock({ attachStatus: 400 });
      w0 = swWarns.length;
      const r4 = await send(c4.id);
      await setMock({ attachStatus: 0 });
      l0 = await logLen();
      await syncSite();
      await syncSite();
      check('첨부 400 — 다시 올리지 않는다 (동기화 두 번에도 POST 0) · warn', !!r4.key && (await get(c4.id))?.jira?.attFail?.[img4] === 3 && (await attPosts(r4.key, l0)) === 0 && (await swWarned(w0, '다시 올리지 않는다', r4.key, '400')), JSON.stringify((await get(c4.id))?.jira));
      const img4b = await mkBlob(e, 'png', 81, 50, '#445567');
      const c4b = await save({ title: '첨부 503', images: [img(img4b, '그림4b.png')] });
      await setMock({ attachStatus: 503 });
      const r4b = await send(c4b.id);
      l0 = await logLen();
      for (let i = 0; i < 4; i++) await syncSite();
      check('첨부 503 — 3번까지만 (보낼 때 1 + 동기화 2), 그 뒤로는 올리지 않는다', (await attPosts(r4b.key, l0)) === 2 && (await get(c4b.id))?.jira?.attFail?.[img4b] === 3, `${await attPosts(r4b.key, l0)} ${JSON.stringify((await get(c4b.id))?.jira)}`);
      await setMock({ attachStatus: 0 });

      // B4 — 첨부 중간에 401: 그때까지 올린 것은 기억하고 나머지만 다음에
      const ia = await mkBlob(e, 'png', 70, 40, '#a00001');
      const ib = await mkBlob(e, 'png', 70, 40, '#a00002');
      const ic = await mkBlob(e, 'png', 70, 40, '#a00003');
      const c5 = await save({ title: '첨부 중간 401', images: [img(ia, 'a.png'), img(ib, 'b.png'), img(ic, 'c.png')] });
      await setMock({ attach401After: 1 });
      w0 = swWarns.length;
      const r5 = await send(c5.id);
      const s5 = await get(c5.id);
      check('첨부 중간에 401 — 올린 하나는 기억한다 (att = [a]) · warn', !!r5.key && JSON.stringify(s5?.jira?.att) === JSON.stringify([ia]) && r5.failed.some((f) => f.includes('로그인 필요')) && (await swWarned(w0, '중간에 멈췄다', r5.key, '1/3')), JSON.stringify({ r5, jira: s5?.jira }));
      await setMock({ attach401After: -1 });
      await syncSite();
      const i5 = await issue(r5.key);
      check('다음 동기화 — 나머지 둘만 (같은 파일이 두 번 가지 않는다)', i5?.attachments.map((a) => a.name).join() === 'a.png,b.png,c.png', JSON.stringify(i5?.attachments.map((a) => a.name)));

      // B3 — 겹침: 답글 push 와 동기화 · 고침과 동기화 · 보내기와 동기화가 같은 댓글 · 첨부를 두 번 넣지 않는다
      await setMock({ commentDelay: 700 });
      l0 = await logLen();
      await msg({ t: 'reply', id: c1.id, body: '겹친 답글' });
      await Promise.all([syncSite(), syncSite()]);
      await until(async () => ((await get(c1.id))?.replies.every((r) => r.jira) ? true : null), 6000);
      await syncSite();
      check('답글과 동기화가 겹쳐도 Jira 댓글 하나 · 답글 하나', (await issue(k1))?.comments.length === 1 && (await get(c1.id))?.replies.length === 1 && (await cmtPosts(k1, l0)) === 1, JSON.stringify({ jc: (await issue(k1))?.comments.length, rs: (await get(c1.id))?.replies.map((r) => r.body) }));
      await setMock({ commentDelay: 0, attachDelay: 700 });
      const img1 = await mkBlob(e, 'png', 60, 40, '#0a0a0a');
      await msg({ t: 'update', id: c1.id, images: [img(img1, '나중.png')] });
      await Promise.all([syncSite(), syncSite()]);
      await until(async () => ((await get(c1.id))?.jira?.att ?? []).includes(img1) || null, 6000);
      await wait(900);
      check('고침(그림 붙이기)과 동기화가 겹쳐도 첨부 하나', (await issue(k1))?.attachments.length === 1, JSON.stringify((await issue(k1))?.attachments.map((a) => a.name)));
      const img6 = await mkBlob(e, 'png', 61, 40, '#0b0b0b');
      const c6 = await save({ title: '보내기와 동기화', images: [img(img6, '보낼 때.png')] });
      const sending6 = send(c6.id);
      await until(async () => (await get(c6.id))?.jira || null, 6000);
      await syncSite();
      const r6 = await sending6;
      await wait(300);
      check('보내기(첨부 올리는 중)와 동기화가 겹쳐도 첨부 하나', !!r6.key && (await issue(r6.key))?.attachments.length === 1, JSON.stringify((await issue(r6.key))?.attachments.map((a) => a.name)));
      await setMock({ attachDelay: 0 });

      // B1(완료) — 완료로 바꿀 전환이 없다 · 전환 화면에 필요한 칸(400): 다시 넣지 않고 로컬 완료는 그대로, Jira 상태가 바뀌면 Jira 를 따른다
      const c7 = await save({ title: '전환 없음' });
      const k7 = (await send(c7.id)).key;
      await setMock({ noDone: true });
      w0 = swWarns.length;
      await msg({ t: 'done', id: c7.id, on: true });
      const h7 = await until(async () => ((await get(c7.id))?.jira?.doneHold === 'new' ? get(c7.id) : null), 6000);
      check('전환 없음 — wantDone 을 걷고 doneHold, 로컬 완료는 그대로 · 한 줄 없음 · warn', !!h7?.done && h7.jira?.wantDone === undefined && (await issue(k7))?.status === '해야 할 일' && !(await errLine()) && (await swWarned(w0, '완료를 Jira 상태로 넣을 수 없다', k7)) && (await swWarned(w0, '맞는 전환이 없다', k7)), JSON.stringify(h7?.jira));
      l0 = await logLen();
      await syncSite();
      check('전환 없음 — 동기화가 다시 넣지 않고(전환 POST 0) 로컬 완료를 덮지 않는다', !!(await get(c7.id))?.done && (await logSince(l0)).filter((l) => l.path.startsWith(`/rest/api/3/issue/${k7}/transitions`)).length === 0);
      await setMock({ noDone: false, status: { key: k7, name: '진행 중' } });
      await syncSite();
      const f7 = await get(c7.id);
      check('Jira 에서 상태를 바꾸면 — 그때부터 Jira 를 따른다 (완료 풀림 · doneHold 걷음)', !f7?.done && f7?.jira?.doneHold === undefined && f7?.jira?.status === '진행 중', JSON.stringify(f7?.jira));
      const c8 = await save({ title: '전환 400' });
      const k8 = (await send(c8.id)).key;
      await setMock({ transitionStatus: 400 });
      w0 = swWarns.length;
      await msg({ t: 'done', id: c8.id, on: true });
      const h8 = await until(async () => ((await get(c8.id))?.jira?.doneHold !== undefined ? get(c8.id) : null), 6000);
      check('전환이 400(필요한 칸) — 다시 넣지 않고 로컬 완료는 그대로 · warn [HTTP 400]', !!h8?.done && h8.jira?.wantDone === undefined && (await swWarned(w0, '완료를 Jira 상태로 넣을 수 없다', k8, 'HTTP 400')), JSON.stringify(h8?.jira));
      await setMock({ transitionStatus: 0 });
      await msg({ t: 'done', id: c8.id, on: false });
      await msg({ t: 'done', id: c8.id, on: true });
      check('다시 완료를 누르면 다시 넣는다 — 이번에는 완료', !!(await until(async () => ((await issue(k8))?.status === '완료' && (await get(c8.id))?.jira?.doneHold === undefined && (await get(c8.id))?.jira?.wantDone === undefined ? true : null), 6000)), JSON.stringify((await get(c8.id))?.jira));

      // B1(지워진 이슈) — 넣을 것이 남은 채 지워져도 그 Comment 만 gone, 나머지 동기화는 돈다
      const c9 = await save({ title: '지워질 이슈' });
      const k9 = (await send(c9.id)).key;
      const c10 = await save({ title: '이웃 이슈' });
      const k10 = (await send(c10.id)).key;
      await setMock({ remove: k9 });
      w0 = swWarns.length;
      await msg({ t: 'done', id: c9.id, on: true });
      const g9 = await until(async () => ((await get(c9.id))?.jira?.gone ? get(c9.id) : null), 6000);
      check('완료를 넣다 404(로그인한 채) — gone · 로컬 완료 그대로 · 한 줄 없음 · warn', !!g9?.done && !(await errLine()) && (await swWarned(w0, 'Jira 에 이슈가 없다', k9)), JSON.stringify(g9?.jira));
      await setMock({ status: { key: k10, name: '완료' } });
      l0 = await logLen();
      await msg({ t: 'update', id: c9.id, title: '지워진 뒤 고침' });
      const sy9 = await syncSite();
      await wait(300);
      check('gone 이 섞여도 동기화는 끝까지 — 이웃 이슈 완료가 들어온다, gone 이슈에는 요청 없음', !!sy9.ok && !!(await get(c10.id))?.done && (await logSince(l0)).every((l) => !l.path.includes(k9)), JSON.stringify({ sy9, req: (await logSince(l0)).filter((l) => l.path.includes(k9)) }));
      const c11 = await save({ title: '답글 남은 채 지워짐' });
      const k11 = (await send(c11.id)).key;
      await setMock({ commentStatus: 503 });
      w0 = swWarns.length;
      await msg({ t: 'reply', id: c11.id, body: '못 간 답글' });
      check('답글 503 — 다음 동기화 때 다시 (한 줄 없음) · warn', (await swWarned(w0, '답글 → Jira 댓글', '넣지 못했다')) && !(await errLine()) && !(await get(c11.id))?.replies[0]?.jira, swWarns.slice(w0).join('\n'));
      await setMock({ commentStatus: 0, remove: k11 });
      w0 = swWarns.length;
      const sy11 = await syncSite();
      check('동기화 중 404(답글 넣기) — 그 Comment 만 gone, 동기화는 성공 · warn', !!sy11.ok && !!(await get(c11.id))?.jira?.gone && (await swWarned(w0, '동기화', 'Jira 에 이슈가 없다', k11)), JSON.stringify({ sy11, jira: (await get(c11.id))?.jira }));

      // B1(답글) — Jira 가 받지 않는 답글(400)은 다시 넣지 않는다
      const c12 = await save({ title: '답글 거절' });
      const k12 = (await send(c12.id)).key;
      await setMock({ commentStatus: 400 });
      w0 = swWarns.length;
      await msg({ t: 'reply', id: c12.id, body: '거절될 답글' });
      const b12 = await until(async () => ((await get(c12.id))?.jira?.badReplies?.length ? get(c12.id) : null), 6000);
      await setMock({ commentStatus: 0 });
      l0 = await logLen();
      await syncSite();
      check('답글 400 — badReplies 에 두고 동기화가 다시 넣지 않는다 · warn', !!b12 && b12.jira?.badReplies?.[0] === b12.replies[0].id && (await cmtPosts(k12, l0)) === 0 && (await swWarned(w0, '답글을 댓글로 받지 않는다', k12)), JSON.stringify(b12?.jira));

      // B12 — 찾기를 보낸 뒤 완료를 바꿨다: 찾기 결과(그 전 모습)로 완료를 풀지 않는다
      const c13 = await save({ title: '찾기 뒤 완료' });
      const k13 = (await send(c13.id)).key;
      await setMock({ searchDelay: 1500 });
      l0 = await logLen();
      const sy13 = syncSite();
      await until(async () => ((await logSince(l0)).some((l) => l.path.startsWith('/rest/api/3/search')) ? true : null), 6000);
      await msg({ t: 'done', id: c13.id, on: true });
      await until(async () => ((await issue(k13))?.status === '완료' ? true : null), 6000);
      await sy13;
      const s13 = await get(c13.id);
      check('찾기 뒤에 넣은 완료 — 늦게 온 찾기 결과로 풀지 않는다', !!s13?.done && s13.jira?.status === '완료' && s13.jira?.cat === 'done', JSON.stringify({ done: s13?.done, jira: s13?.jira }));
      await setMock({ searchDelay: 0 });

      // B7 · B13 — 120개: 50개씩 찾고, 동기화 한 번에 패널 방송은 한 번
      const MANY = 'https://many.example.com';
      const manyPage = `${MANY}/list`;
      await setMaps([MAP, { ...MAP, site: MANY }]);
      const gm = await sw<{ id: string }>(e, 'addGroup', manyPage, '많이');
      for (let i = 0; i < 120; i++) await sw<C>(e, 'save', { url: manyPage, page: manyPage, title: `많은 Comment ${i + 1}`, body: '본문', group: gm.id });
      const gr = await msg<{ sent: string[]; errors: string[] }>({ t: 'jiraSendGroup', group: gm.id, mode: 'label' });
      check('준비 — 120개 보내기', gr.sent?.length === 120 && !gr.errors.length, JSON.stringify({ n: gr.sent?.length, e: gr.errors }));
      await setMock({ statuses: gr.sent.map((key) => ({ key, name: '완료' })) });
      await panel.evaluate(() => {
        const w = window as unknown as { __chg: string[] };
        w.__chg = [];
        chrome.runtime.onMessage.addListener((m: { t?: string; page?: string }) => {
          if (m?.t === 'changed') w.__chg.push(m.page ?? '');
        });
      });
      l0 = await logLen();
      const syM = await syncSite(MANY);
      await wait(600);
      const manyC = (await sw<Cx[]>(e, 'jiraSent')).filter((c) => (c as unknown as { page: string }).page === manyPage);
      const searches = (await logSince(l0)).filter((l) => l.path.startsWith('/rest/api/3/search'));
      const perQ = searches.map((l) => decodeURIComponent(/jql=([^&]*)/.exec(l.path)?.[1] ?? '').split(',').length);
      const chg = await panel.evaluate(() => (window as unknown as { __chg: string[] }).__chg);
      check('120개 — 모두 동기화(완료), 찾기는 50개씩(maxResults ≤ 50)', !!syM.ok && syM.changed === 120 && manyC.length === 120 && manyC.every((c) => !!c.done) && searches.length === 3 && searches.every((l) => Number(/maxResults=(\d+)/.exec(l.path)?.[1] ?? 999) <= 50) && Math.max(...perQ) <= 50, JSON.stringify({ syM, n: manyC.length, done: manyC.filter((c) => c.done).length, q: searches.length, perQ }));
      check('120개 바뀜 — 패널 방송은 그 페이지에 한 번', chg.filter((p) => p === manyPage).length === 1, JSON.stringify(chg));
      const dead = gr.sent.slice(10, 13);
      await setMock({ removeAll: dead });
      l0 = await logLen();
      w0 = swWarns.length;
      const syD = await syncSite(MANY);
      const since = await logSince(l0);
      const goneN = (await sw<Cx[]>(e, 'jiraSent')).filter((c) => c.jira?.gone && dead.includes(c.jira.key)).length;
      check('지워진 키 3 — 그 셋만 하나씩 보고(GET 3) gone, 나머지는 찾기로 · 동기화 성공', !!syD.ok && goneN === 3 && since.filter((l) => l.method === 'GET' && /^\/rest\/api\/3\/issue\/QA-\d+\?/.test(l.path)).length === 3 && since.length <= 12 && (await swWarned(w0, 'Jira 에 이슈가 없다', dead[0])), JSON.stringify({ syD, goneN, req: since.map((l) => `${l.method} ${l.path.slice(0, 60)}`) }));
      l0 = await logLen();
      await syncSite(MANY);
      check('다음 동기화 — gone 키는 찾지도 묻지도 않는다', (await logSince(l0)).every((l) => dead.every((k) => !l.path.includes(k))));
      await setMaps([MAP]);

      // B2 · B8 — 로그인이 끝났는데 Jira 가 404(없거나 볼 권한 없음)를 준다: 지우지 않고 로그인을 묻는다, 토큰이 있으면 토큰으로
      const gp = await sw<{ id: string }>(e, 'addGroup', rootPage, '상위로');
      await save({ title: '상위 아래', group: gp.id });
      const gpr = await msg<{ parent?: { key: string } }>({ t: 'jiraSendGroup', group: gp.id, mode: 'parent' });
      check('준비 — 상위 이슈로 보낸 그룹', !!gpr.parent?.key, JSON.stringify(gpr));
      await lp.goto(`${jira.url}/logout`);
      await setMock({ anon404: true });
      w0 = swWarns.length;
      const o1 = await msg<{ url?: string; error?: string; gone?: boolean }>({ t: 'jiraOpen', id: c1.id });
      check('익명 404 — 열기: 지우지 않는다(보낸 채), 주소는 그대로 · warn', !o1.gone && o1.url === r1.url && o1.error === '로그인 필요' && !!(await get(c1.id))?.jira && !(await get(c1.id))?.jira?.gone && (await swWarned(w0, '확인하지 못했다', k1)), JSON.stringify(o1));
      const og = await msg<{ url?: string; error?: string; gone?: boolean }>({ t: 'jiraOpen', group: gp.id });
      const gStore = ((await e.sw.evaluate(() => chrome.storage.local.get('jira'))).jira as { groups: Record<string, unknown> }).groups;
      check('익명 404 — 그룹의 상위 이슈도 지우지 않는다', !og.gone && !!og.url && !!gStore[gp.id], JSON.stringify(og));
      w0 = swWarns.length;
      const syA = await syncSite();
      await page.bringToFront();
      await onSite();
      await panel.evaluate(() => (globalThis as unknown as { __jiraSync: () => Promise<void> }).__jiraSync());
      const lineA = await until(() => panel.$('#jira-line:not([hidden]) .jl-login:not([hidden])'), 6000);
      const goneAny = (await sw<Cx[]>(e, 'jiraSent')).filter((c) => c.jira?.gone && ![k9, k11, ...dead].includes(c.jira.key)).map((c) => c.jira!.key);
      check('익명 404 — 동기화: "로그인 필요" 한 줄 + Jira Login, 어느 것도 gone 으로 만들지 않는다', syA.error === 'Jira 동기화 실패 — 로그인 필요' && syA.login === jira.url && !!lineA && !goneAny.length && (await swWarned(w0, 'Jira 동기화 실패', '로그인 필요')), JSON.stringify({ syA, goneAny, line: await panel.textContent('#jira-line') }));
      const host = new URL(jira.url).host;
      await e.sw.evaluate((h) => chrome.storage.local.set({ jiraAuth: { [h]: { email: 'hong@example.com', token: 'tok' } } }), host);
      l0 = await logLen();
      const o2 = await msg<{ url?: string; error?: string; gone?: boolean }>({ t: 'jiraOpen', id: c1.id });
      check('익명 404 + 개인 토큰 — 토큰으로 다시 보고 연다 (지우지 않는다)', !o2.gone && !o2.error && o2.url === r1.url && !!(await get(c1.id))?.jira && (await logSince(l0)).some((l) => l.path.startsWith(`/rest/api/3/issue/${k1}`) && l.auth === 'token'), JSON.stringify({ o2, log: (await logSince(l0)).map((l) => `${l.method} ${l.path} ${l.auth}`) }));
      await e.sw.evaluate(() => chrome.storage.local.remove('jiraAuth'));
      await setMock({ anon404: false });
      await lp.goto(`${jira.url}/login`);
      await page.bringToFront();
      const syB = await syncSite();
      check('다시 로그인 — 동기화 성공 · 한 줄이 사라진다', !!syB.ok && !!(await until(async () => ((await panel.isHidden('#jira-line')) ? true : null), 6000)), JSON.stringify(syB));

      // B14 — SSO 프록시가 200 HTML(로그인 화면)을 준다: JSON 오류가 아니라 "로그인 필요"
      await setMock({ html200: true });
      w0 = swWarns.length;
      const syH = await syncSite();
      const chk = await msg<{ error?: string; login?: string }>({ t: 'jiraCheck', map: MAP });
      await panel.evaluate(() => (globalThis as unknown as { __jiraSync: () => Promise<void> }).__jiraSync());
      const lineH = await until(async () => ((await panel.isVisible('#jira-line .jl-login')) ? panel.textContent('#jira-line .jl-text') : null), 6000);
      check('SSO 200 HTML — 동기화 · 연결 확인 모두 "로그인 필요" + Jira Login (JSON 오류 없음) · warn', syH.error === 'Jira 동기화 실패 — 로그인 필요' && syH.login === jira.url && chk.error === '로그인 필요' && chk.login === jira.url && lineH === 'Jira 동기화 실패 — 로그인 필요' && (await swWarned(w0, '웹 페이지를 돌려줬다')), JSON.stringify({ syH, chk, lineH }));
      await setMock({ html200: false });
      const syH2 = await syncSite();
      check('SSO 가 풀리면 — 동기화 성공 · 한 줄 사라짐', !!syH2.ok && !!(await until(async () => ((await panel.isHidden('#jira-line')) ? true : null), 6000)), JSON.stringify(syH2));

      // B10 — Jira 주소를 바꾸면 그 Jira 의 것이 아닌 유형 · 라벨 칸 여부 · 프로젝트를 걷는다 (붙여 넣은 주소에 프로젝트가 있으면 그것)
      const B10 = 'https://b10.example.com';
      await setMaps([MAP, { ...MAP, site: B10 }]);
      await panel.click('#settings');
      const row10 = `.map[data-site="${B10}"]`;
      await until(async () => ((await panel.$$(`${row10} .j-type option`)).length > 1 ? true : null), 6000);
      await wait(300);
      await panel.fill(`${row10} .j-base`, 'http://127.0.0.1:9/');
      await panel.press(`${row10} .j-base`, 'Tab');
      const m10 = await until(async () => (await maps()).find((m) => m.site === B10 && m.base === 'http://127.0.0.1:9') ?? null, 4000);
      check('Jira 주소를 바꾸면 — 프로젝트 · 유형 · 유형 이름 · 라벨 칸 여부를 걷는다', !!m10 && m10.project === '' && m10.type === '' && m10.typeName === undefined && m10.hasLabels === undefined, JSON.stringify(m10));
      await panel.fill(`${row10} .j-base`, `${jira.url}/browse/NOL-5`);
      await panel.press(`${row10} .j-base`, 'Tab');
      const m10b = await until(async () => (await maps()).find((m) => m.site === B10 && m.base === jira.url) ?? null, 4000);
      check('Jira 화면 주소를 붙여 넣으면 — 그 안의 프로젝트로', !!m10b && m10b.project === 'NOL' && m10b.type === '', JSON.stringify(m10b));
      await panel.fill(`${row10} .j-base`, `${jira.url}/`);
      await panel.press(`${row10} .j-base`, 'Tab');
      await wait(400);
      check('같은 Jira 주소를 다시 넣으면 — 걷지 않는다', (await maps()).find((m) => m.site === B10)?.project === 'NOL');
      await panel.keyboard.press('Escape');
      await setMaps([MAP]);

      // B11 — service worker 가 답하지 않는다(다시 켜지는 중): 여러 개는 카드마다 실패, 하나는 한 줄, 동기화는 조용히 — 멈춰 서지 않는다
      const ca = await save({ title: '끊김 A' });
      const cb = await save({ title: '끊김 B' });
      await page.bringToFront();
      await until(() => panel.$(`.card[data-id="${cb.id}"]`), 6000);
      // 글로 넘긴다 — evaluate 안에서 함수를 칸에 넣으면 tsx 가 __name 을 끼워 넣는다
      await panel.evaluate(`(() => {
        const real = chrome.runtime.sendMessage.bind(chrome.runtime);
        window.__realSend = real;
        Object.defineProperty(chrome.runtime, 'sendMessage', { configurable: true, writable: true, value: (m) => (m && (m.t === 'jiraSend' || m.t === 'jiraSync') ? Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')) : real(m)) });
      })()`);
      let p0 = panelWarns.length;
      await panel.click('#sel-mode');
      await panel.click(`.card[data-id="${ca.id}"] .sel`);
      await panel.click(`.card[data-id="${cb.id}"] .sel`);
      await panel.click('#sel-send');
      const bad2 = await until(async () => {
        const t = await panel.$$eval('.card .sst.err', (x) => x.map((s) => s.textContent ?? ''));
        return t.length === 2 && !(await panel.$eval('#sel-mode', (b) => (b as HTMLButtonElement).disabled)) ? t : null;
      }, 6000);
      check('끊김 — 여러 개: 카드마다 "실패 : …", 대기중으로 남지 않고 선택 단추가 다시 켜진다 · warn', !!bad2 && bad2.every((t) => t.startsWith('실패 : 확장과 연결이 끊겼습니다')) && (await warnedIn(panelWarns, p0, 'service worker 에 보내지 못했다', 'jiraSend', 'Receiving end does not exist')) && (await warnedIn(panelWarns, p0, '여러 개 보내기', ca.id)), JSON.stringify({ bad2, w: panelWarns.slice(p0) }));
      await panel.click('#sel-mode');
      await until(async () => ((await panel.$$('.card .sel')).length === 0 ? true : null), 3000);
      p0 = panelWarns.length;
      await panel.click(`.card[data-id="${ca.id}"] .btn.jira`);
      await until(() => panel.$('.jpop.send-pop'), 3000);
      await panel.click('.jpop button[type=submit]');
      const one = await until(async () => (!(await panel.$('.jpop')) && (await panel.isVisible('#jira-line')) ? panel.textContent('#jira-line .jl-text') : null), 6000);
      check('끊김 — 하나 보내기: 창이 닫히고 "보내는 중…" 에 멈추지 않는다, 한 줄 · warn', !!one && one.includes('확장과 연결이 끊겼습니다') && (await warnedIn(panelWarns, p0, 'Jira로 보내지 못했다', ca.id)), JSON.stringify({ one, w: panelWarns.slice(p0) }));
      p0 = panelWarns.length;
      const synced = await panel.evaluate(async () => {
        await (globalThis as unknown as { __jiraSync: () => Promise<void> }).__jiraSync();
        return true;
      });
      check('끊김 — 동기화: 던지지 않고 끝난다(처리 안 된 거부 없음) · warn', synced && (await warnedIn(panelWarns, p0, 'jiraSync')), JSON.stringify(panelWarns.slice(p0)));
      await panel.evaluate(() => {
        const real = (window as unknown as { __realSend: unknown }).__realSend;
        Object.defineProperty(chrome.runtime, 'sendMessage', { value: real, configurable: true, writable: true });
      });
      const ra = await send(ca.id);
      check('다시 이어지면 — 보내기 성공', /^QA-\d+$/.test(ra.key ?? ''), JSON.stringify(ra));

      check('패널 — 오류 없음', !errs.length, errs.join(' / '));
    },
  },
];
