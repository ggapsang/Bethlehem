/// <reference types="chrome" />
/* 테라리움 확장 — Jira 연동 (사이드 패널 쪽)
 *   - 머리의 톱니(설정) → 패널 위에 설정 창: 사이트(origin)마다 Jira 주소 · 프로젝트 · 이슈 유형 · 라벨(선택), 연결 확인, 개인 API 토큰(막힐 때만)
 *   - 카드의 ✈ "Jira로 보내기" → 확인 창(프로젝트 · 유형 · 제목 · 첨부) → 보내면 같은 자리가 "Jira에서 보기 · 키" (새 탭 열기 아이콘) + 상태 이름
 *   - 그룹 머리의 ✈ → 안 보낸 Comment 를 한 번에 (그룹을 라벨로 / 상위 이슈로)
 *   - 동기화(완료 ↔ 상태 · 댓글 ↔ 답글)는 패널이 보일 때 — 사이트가 바뀔 때와 60초마다. 막히면 패널에 한 줄
 * 권한 묻기(Jira 호스트)는 누른 클릭 안에서 await 앞에 부른다. 실제 요청은 service worker(jira.ts) 가 한다 */
import { srcOf } from './attach';
import { drawKeys } from './keys-ui';
import { jiraBase, jiraStore, jiraTokens, mapReady, originOf, setJiraStore, subtree, type ExtComment, type Group, type JiraErr, type JiraMap, type JiraStore, type JiraToken, type ToWorker } from './shared';

export interface JiraCtx {
  send<T = unknown>(m: ToWorker): Promise<T>;
  say(text: string, err?: boolean): void;
  render(): Promise<void>;
  /** 지금 사이트(origin) */
  site(): string;
  groups(): Group[];
  comments(): Promise<ExtComment[]>;
}
let ctx: JiraCtx;
export let store: JiraStore = { maps: [], groups: {}, deploy: {}, who: {} };

type Err = { error: string; login?: string };
const isErr = (x: unknown): x is Err => !!x && typeof x === 'object' && 'error' in x;
/** 실패를 남긴다 — 화면에 띄우지 않는 것도 여기에는 꼭 (원인 · 값) */
const warn = (what: string, ...v: unknown[]) => console.warn(`테라리움: ${what}`, ...v);
/** service worker 에 묻는다 — 다시 켜지는 중이라 답이 없거나 끊겨도 던지지 않고 오류로 돌려준다 (부른 곳이 멈춰 서지 않게) */
async function ask<T>(m: ToWorker): Promise<T | Err> {
  try {
    const r = await ctx.send<T | Err | undefined>(m);
    if (r != null) return r;
    warn('service worker 가 답하지 않았다', m.t);
  } catch (e) {
    warn('service worker 에 보내지 못했다', m.t, (e as Error)?.message ?? String(e));
  }
  return { error: '확장과 연결이 끊겼습니다 — 다시 누릅니다' };
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const svg = (size: number, body: string, sw = 1.6) => `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
export const PLANE = svg(16, '<path d="M14 2 7 9"/><path d="M14 2 9.6 14 7 9 2 6.4z"/>');
export const PLANE14 = svg(14, '<path d="M14 2 7 9"/><path d="M14 2 9.6 14 7 9 2 6.4z"/>');
export const OPEN = svg(16, '<path d="M7 3H3v10h10V9"/><path d="M10 3h3v3M13 3 7.5 8.5"/>');
export const OPEN14 = svg(14, '<path d="M7 3H3v10h10V9"/><path d="M10 3h3v3M13 3 7.5 8.5"/>');
const OPEN10 = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.5H1.5v7h7V6"/><path d="M6 1.5h2.5V4M8.5 1.5 4.5 5.5"/></svg>';
export const GEAR = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" aria-hidden="true"><path d="M12.73 6.73 L14.62 6.95 L14.62 9.05 L12.73 9.27 L12.24 10.45 L13.42 11.94 L11.94 13.42 L10.45 12.24 L9.27 12.73 L9.05 14.62 L6.95 14.62 L6.73 12.73 L5.55 12.24 L4.06 13.42 L2.58 11.94 L3.76 10.45 L3.27 9.27 L1.38 9.05 L1.38 6.95 L3.27 6.73 L3.76 5.55 L2.58 4.06 L4.06 2.58 L5.55 3.76 L6.73 3.27 L6.95 1.38 L9.05 1.38 L9.27 3.27 L10.45 3.76 L11.94 2.58 L13.42 4.06 L12.24 5.55 Z"/><circle cx="8" cy="8" r="2.1"/></svg>';
const TRASH = svg(15, '<path d="M2.5 4h11"/><path d="M6 4V2.5h4V4"/><path d="M4 4l.7 9.5h6.6L12 4"/><path d="M6.7 6.5v4.5M9.3 6.5v4.5"/>');
const PLAY = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.5 2.2v7.6L9.8 6z" fill="#fff"/></svg>';

const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};
export const mapOf = (site: string): JiraMap | undefined => store.maps.find((m) => m.site === site);
/** Jira 호스트 권한 — 누른 클릭 안에서 await 앞에. 이미 있으면 묻지 않고 true */
const askHost = (base: string): Promise<boolean> => {
  const b = jiraBase(base);
  if (!b) return Promise.resolve(false);
  return chrome.permissions.request({ origins: [`${new URL(b).origin}/*`] }).catch((e: Error) => {
    warn('Jira 주소 권한을 묻지 못했다', b, e?.message ?? String(e));
    return false;
  });
};
const openTab = (url: string) => void chrome.tabs.create({ url });

export async function loadJira(): Promise<void> {
  store = await jiraStore();
}

/* ── Jira 표시 보이기 · 숨기기 — 사이트마다 (chrome.storage.local jiraHide[사이트] = true 면 숨김, 없으면 보임) ── */
let jiraShown = true;
export const jiraVisible = () => jiraShown;
const hiddenSites = async (): Promise<Record<string, boolean>> => ((await chrome.storage.local.get('jiraHide')).jiraHide as Record<string, boolean> | undefined) ?? {};
export async function loadJiraVis(site: string): Promise<boolean> {
  jiraShown = !site || !(await hiddenSites())[site];
  return jiraShown;
}
export async function setJiraVis(site: string, on: boolean): Promise<void> {
  const all = { ...(await hiddenSites()) };
  if (on) delete all[site];
  else all[site] = true;
  jiraShown = on;
  await chrome.storage.local.set({ jiraHide: all });
}
/** 툴바 단추 아이콘 — 키 칩(알약 + 새 탭 화살표), 끄면 빗금 */
const CHIP = '<rect x="1.25" y="4.25" width="13.5" height="7.5" rx="3.75"/><path d="M4.25 8h3"/><path d="M9.6 9.6 11.9 7.3M9.9 7h2.3v2.3"/>';
export const JIRA_VIS_ON = svg(16, CHIP, 1.5);
export const JIRA_VIS_OFF = svg(16, `${CHIP}<path class="jv-gap" d="M2.25 2.25l11.5 11.5" stroke-width="3.5"/><path d="M2.25 2.25l11.5 11.5"/>`, 1.5);
async function saveMaps(maps: JiraMap[]): Promise<void> {
  store = { ...store, maps };
  await setJiraStore({ maps });
}
async function setMap(site: string, patch: Partial<JiraMap>): Promise<JiraMap> {
  const cur = mapOf(site) ?? { site, base: '', project: '', type: '', labels: [] };
  const next = { ...cur, ...patch };
  await saveMaps(store.maps.some((m) => m.site === site) ? store.maps.map((m) => (m.site === site ? next : m)) : [...store.maps, next]);
  return next;
}

/* ── 막힌 이유 한 줄 (#jira-line) ───────────────────────────────── */
let lineFor = '';
export async function showLine(): Promise<void> {
  const site = ctx.site();
  const all = ((await chrome.storage.session.get('jiraErr')).jiraErr as Record<string, JiraErr> | undefined) ?? {};
  const e = site ? all[site] : undefined;
  setLine(e?.text ?? '', e?.login);
  lineFor = site;
}
function setLine(text: string, login?: string): void {
  const box = document.getElementById('jira-line')!;
  box.hidden = !text;
  box.querySelector('.jl-text')!.textContent = text;
  const b = box.querySelector<HTMLButtonElement>('.jl-login')!;
  b.hidden = !login;
  b.onclick = () => login && openTab(login);
}
/** 보내기 · 열기에서 막힌 것 — 그 자리에서 한 줄 */
function failLine(r: Err): void {
  setLine(r.error.startsWith('Jira') ? r.error : `Jira — ${r.error}`, r.login);
}

/* ── 동기화 — 사이트가 바뀔 때 · 60초마다(패널이 보일 때만) ─────────── */
let syncedFor = '';
let running: Promise<void> | null = null;
let again = false;
/** 지금 사이트 동기화 — 도는 중이면 끝난 뒤 한 번 더 (그 사이 바뀐 것을 놓치지 않게) */
function syncNow(): Promise<void> {
  if (running) {
    again = true;
    // 도는 것이 끝나며 한 번 더 돌고, 그것까지 끝나야 풀린다
    return running;
  }
  const site = ctx.site();
  if (!site || !mapOf(site)) return Promise.resolve();
  running = (async () => {
    try {
      // 막힌 이유(로그인 …)는 service worker 가 jiraErr 로 — 여기서는 끊긴 것만 (ask 가 남긴다)
      await ask({ t: 'jiraSync', site });
    } finally {
      running = null;
      if (again) {
        again = false;
        await syncNow();
      }
    }
  })();
  return running;
}
/** 패널이 다시 그릴 때 — 사이트가 바뀌었으면 한 번 */
export function maybeSync(): void {
  const site = ctx.site();
  if (lineFor !== site) void showLine();
  if (site && site !== syncedFor) {
    syncedFor = site;
    void syncNow();
  }
}

/* ── 설정 창 ──────────────────────────────────────────────────────── */
interface RowState {
  state?: 'ok' | 'err' | 'wait';
  text?: string;
  login?: string;
  projects?: { key: string; name: string }[];
  types?: { id: string; name: string; level: number }[];
}
const rows = new Map<string, RowState>();
/** 보내려다 연결이 없어 연 설정 — 그 Comment(여러 개 선택이면 고른 것 모두), 새로 만든 줄 */
let pending: { id: string; no: number; site: string; created: boolean; batch?: { ids: string[]; hooks: BatchHooks } } | null = null;
let focusBase = false;
const sheet = () => document.getElementById('jira-sheet')!;
const scrim = () => document.getElementById('jira-scrim')!;
export const sheetOpen = () => !sheet().hidden;

export function openSheet(): void {
  const head = document.querySelector('header.head')!.getBoundingClientRect();
  sheet().style.top = scrim().style.top = `${Math.round(head.bottom)}px`;
  sheet().hidden = scrim().hidden = false;
  const g = document.getElementById('settings')!;
  g.classList.add('is-on');
  g.setAttribute('aria-expanded', 'true');
  void drawSheet();
  // 권한이 이미 있는 줄은 프로젝트 · 유형 목록을 바로 불러온다
  for (const m of store.maps) void preload(m);
}
export function closeSheet(): void {
  if (pending?.created) {
    const m = mapOf(pending.site);
    if (m && !m.base.trim() && !m.project.trim()) void saveMaps(store.maps.filter((x) => x.site !== pending!.site));
  }
  pending = null;
  sheet().hidden = scrim().hidden = true;
  const g = document.getElementById('settings')!;
  g.classList.remove('is-on');
  g.setAttribute('aria-expanded', 'false');
}

async function preload(m: JiraMap): Promise<void> {
  const base = jiraBase(m.base);
  if (!base) return;
  const ok = await chrome.permissions.contains({ origins: [`${new URL(base).origin}/*`] }).catch((e: Error) => {
    warn('Jira 주소 권한을 확인하지 못했다 — 목록을 미리 불러오지 않는다', base, e?.message ?? String(e));
    return false;
  });
  if (ok) await loadLists(m.site);
}
/** 프로젝트 목록 · 그 프로젝트의 이슈 유형(라벨 칸 여부) */
async function loadLists(site: string): Promise<void> {
  const m = mapOf(site);
  if (!m) return;
  const base = jiraBase(m.base);
  if (!base) return;
  const st = rows.get(site) ?? {};
  const pr = await ask<{ list: { key: string; name: string }[] }>({ t: 'jiraProjects', base });
  // 못 불러오면 프로젝트 키를 쳐 넣는 칸 그대로
  if (isErr(pr)) warn('프로젝트 목록을 불러오지 못했다 — 키를 쳐 넣는 칸으로 둔다', site, base, pr.error);
  else st.projects = pr.list;
  rows.set(site, st);
  // 프로젝트 칸에 키 대신 이름(예: "모두의 AI 공장장")을 쳐 두었으면 불러온 목록에서 그 이름의 키로 바꾼다
  const typed = m.project.trim();
  if (typed && st.projects && !st.projects.some((p) => p.key === typed.toUpperCase())) {
    const hit = st.projects.find((p) => p.name.trim().toLowerCase() === typed.toLowerCase());
    if (hit) await setMap(site, { project: hit.key });
  } else if (typed && typed !== typed.toUpperCase() && st.projects?.some((p) => p.key === typed.toUpperCase())) {
    await setMap(site, { project: typed.toUpperCase() });
  }
  if (mapOf(site)?.project.trim()) await loadTypes(site);
  else if (sheetOpen()) await drawSheet();
}
async function loadTypes(site: string): Promise<void> {
  let m = mapOf(site);
  if (!m?.project.trim()) return;
  const st = rows.get(site) ?? {};
  const r = await ask<{ types: { id: string; name: string; level: number }[]; hasLabels?: boolean }>({ t: 'jiraMeta', base: m.base, project: m.project, ...(m.type ? { type: m.type } : {}) });
  if (isErr(r)) warn('이슈 유형을 불러오지 못했다 — 고른 유형을 그대로 둔다', site, m.project, r.error);
  else {
    st.types = r.types;
    const keep = r.types.find((t) => t.id === m!.type);
    const pick = keep ?? r.types.find((t) => t.level === 0) ?? r.types[0];
    m = await setMap(site, { ...(pick ? { type: pick.id, typeName: pick.name } : {}), ...(r.hasLabels !== undefined ? { hasLabels: r.hasLabels } : {}) });
    // 유형을 바꿔 골랐으면 그 유형의 라벨 칸을 다시 본다
    if (pick && !keep && m.type) {
      const r2 = await ask<{ hasLabels?: boolean }>({ t: 'jiraMeta', base: m.base, project: m.project, type: m.type });
      if (isErr(r2)) warn('고른 유형의 라벨 칸을 알아보지 못했다', site, m.type, r2.error);
      else if (r2.hasLabels !== undefined) await setMap(site, { hasLabels: r2.hasLabels });
    }
  }
  rows.set(site, st);
  if (sheetOpen()) await drawSheet();
}

async function check(site: string, asked: Promise<boolean>): Promise<void> {
  const st = rows.get(site) ?? {};
  st.state = 'wait';
  st.text = '확인 중…';
  st.login = undefined;
  rows.set(site, st);
  await drawSheet();
  const m = mapOf(site);
  if (!m || !jiraBase(m.base)) {
    Object.assign(st, { state: 'err', text: m?.base.trim() ? 'Jira 주소가 올바르지 않습니다' : 'Jira 주소가 비어 있습니다' });
    return void drawSheet();
  }
  if (!(await asked)) {
    Object.assign(st, { state: 'err', text: 'Jira 주소 권한을 받지 못했습니다' });
    return void drawSheet();
  }
  const r = await ask<{ ok: true; projectName: string; user: string }>({ t: 'jiraCheck', map: m });
  if (isErr(r)) Object.assign(st, { state: 'err', text: r.login ? '로그인 필요' : r.error, login: r.login });
  else {
    Object.assign(st, { state: 'ok', text: ['연결됨', r.projectName || m.project, r.user].filter(Boolean).join(' · ') });
    if (r.projectName) await setMap(site, { projectName: r.projectName });
  }
  await drawSheet();
  if (!isErr(r)) await loadLists(site);
}
// 로그인하고 돌아오면(패널에 다시 포커스) 로그인이 필요했던 줄을 다시 확인한다
addEventListener('focus', () => {
  if (!sheetOpen()) return;
  for (const [site, st] of rows) if (st.login) void check(site, Promise.resolve(true));
});

async function drawSheet(): Promise<void> {
  const box = sheet();
  const tokens = await jiraTokens();
  const here = ctx.site();
  const focused = document.activeElement instanceof HTMLElement && box.contains(document.activeElement) ? document.activeElement.dataset.f : undefined;
  const head = el('div', 'sheet-head');
  const x = el('button', 'btn icon', '×');
  x.type = 'button';
  x.title = '닫기 (Esc)';
  x.setAttribute('aria-label', '닫기');
  x.onclick = closeSheet;
  head.append(el('span', 'sheet-title', '설정'), el('span', 'grow'), x);
  const body = el('div', 'sheet-body');
  // 키보드 단축키(keys-ui.ts) — 맨 위, Jira 와 선으로 나눈다. Jira 연결을 채우려고 연 창(보내기)에는 넣지 않는다
  if (!pending) body.append(drawKeys(), el('hr', 'sheet-sep'));
  if (pending) {
    const msg = el('div', 'sheet-msg');
    msg.append(el('b', '', hostOf(pending.site)), document.createTextNode(` 은 Jira 연결이 없습니다. 아래 줄을 채우면 ${pending.batch ? `고른 Comment ${pending.batch.ids.length}개를` : `Comment ${pending.no} 을`} 이어서 보냅니다.`));
    body.append(msg);
  }
  const lbl = el('div', 'sec-lbl', '사이트 → Jira 프로젝트');
  lbl.append(el('span', 'grow'), el('span', 'sec-n', `${store.maps.length}개`));
  body.append(lbl);
  // 지금 사이트 줄이 맨 위
  const maps = [...store.maps.filter((m) => m.site === here), ...store.maps.filter((m) => m.site !== here)];
  for (const m of maps) body.append(row(m, m.site === here, tokens[hostOf(jiraBase(m.base))]));
  const add = el('button', 'add-site', '+ 사이트 추가');
  add.type = 'button';
  add.onclick = async () => {
    // 지금 사이트에 줄이 없으면 그 사이트, 있으면 사이트를 쳐 넣을 빈 줄
    const site = here && !mapOf(here) ? here : '';
    if (site) await setMap(site, {});
    else if (!mapOf('')) await saveMaps([...store.maps, { site: '', base: '', project: '', type: '', labels: [] }]);
    focusBase = true;
    await drawSheet();
  };
  body.append(add);
  const foot = el('div', 'sheet-foot');
  if (pending) {
    const no = el('button', 'btn small', '취소');
    no.type = 'button';
    no.onclick = closeSheet;
    const go = el('button', 'btn small primary', '저장하고 보내기');
    go.type = 'button';
    go.className += ' j-go';
    const m = mapOf(pending.site);
    go.disabled = !mapReady(m);
    go.onclick = () => {
      const p = pending;
      const mm = mapOf(p?.site ?? '');
      if (!p || !mapReady(mm)) return;
      const asked = askHost(mm.base);
      pending = null;
      closeSheet();
      if (p.batch) return void runBatch(p.batch.ids, asked, p.batch.hooks);
      void asked.then(() => {
        const btn = document.querySelector<HTMLElement>(`.btn.jira[data-card="${CSS.escape(p.id)}"]`);
        void ctx.comments().then((list) => {
          const c = list.find((y) => y.id === p.id);
          if (c && btn) openSendPop(btn, c, p.no);
        });
      });
    };
    foot.append(el('span', 'grow'), no, go);
  } else foot.append(el('span', 'sheet-note', '보내기는 이 브라우저에 로그인된 Jira 계정으로 합니다. 로그인이 막히면 개인 API 토큰을 씁니다.'));
  box.replaceChildren(head, body, foot);
  if (focusBase) {
    focusBase = false;
    const empty = box.querySelector<HTMLInputElement>('.map.is-cur .j-base') ?? [...box.querySelectorAll<HTMLInputElement>('.site-in, .j-base')].find((i) => !i.value);
    empty?.focus();
  } else if (focused) box.querySelector<HTMLElement>(`[data-f="${CSS.escape(focused)}"]`)?.focus();
}

function row(m: JiraMap, cur: boolean, tok: JiraToken | undefined): HTMLElement {
  const st = rows.get(m.site) ?? {};
  const key = m.site || 'new';
  const box = el('div', `map${cur ? ' is-cur' : ''}`);
  box.dataset.site = m.site;
  const head = el('div', 'map-head');
  if (m.site) head.append(el('span', 'site', hostOf(m.site)));
  else {
    const si = el('input', 'field site-in');
    si.placeholder = 'https://사이트 주소';
    si.setAttribute('aria-label', '사이트');
    si.dataset.f = `${key}:site`;
    si.onchange = async () => {
      const o = originOf(/^https?:\/\//i.test(si.value.trim()) ? si.value.trim() : `https://${si.value.trim()}`);
      if (!o || mapOf(o)) return ctx.say(o ? `${hostOf(o)} 은 이미 줄이 있습니다` : '사이트 주소가 올바르지 않습니다', true);
      await saveMaps(store.maps.map((x) => (x === m || x.site === '' ? { ...x, site: o } : x)));
      await drawSheet();
    };
    head.append(si);
  }
  if (cur) head.append(el('span', 'cur-badge', pending?.created && pending.site === m.site ? '지금 사이트 · 새 줄' : '지금 사이트'));
  head.append(el('span', 'grow'));
  const del = el('button', 'btn icon map-del');
  del.type = 'button';
  del.title = '이 줄 지우기';
  del.setAttribute('aria-label', '이 줄 지우기');
  del.innerHTML = TRASH;
  del.onclick = async () => {
    if (m.base.trim() && !confirm(`${hostOf(m.site) || '이 줄'} 의 Jira 연결 지우기`)) return;
    rows.delete(m.site);
    await saveMaps(store.maps.filter((x) => x.site !== m.site));
    await drawSheet();
  };
  head.append(del);

  const grid = el('div', 'map-grid');
  const baseIn = el('input', 'field j-base');
  baseIn.value = m.base;
  baseIn.placeholder = 'https://example.atlassian.net';
  baseIn.setAttribute('aria-label', 'Jira 주소');
  baseIn.dataset.f = `${key}:base`;
  baseIn.onchange = async () => {
    const b = jiraBase(baseIn.value) || baseIn.value.trim();
    // Jira 화면 주소를 통째로 붙여 넣었으면 그 안의 프로젝트 키(/projects/MODU/ · /browse/MODU-3)로 프로젝트 칸을 채운다
    const k = /\/(?:projects|browse)\/([A-Z][A-Z0-9_]+)(?:[-/?#]|$)/i.exec(baseIn.value)?.[1]?.toUpperCase();
    const cur = mapOf(m.site) ?? m;
    const was = jiraBase(cur.base) || cur.base.trim();
    rows.set(m.site, {});
    // 다른 Jira 로 바꿨다 — 그 Jira 의 프로젝트 · 유형 id · 라벨 칸 여부가 아니다 (그대로 두면 보낼 때 400). 붙여 넣은 주소에 프로젝트가 있으면 그것으로
    if (was && was !== b) await setMap(m.site, { base: b, project: k ?? '', projectName: undefined, type: '', typeName: undefined, hasLabels: undefined });
    else await setMap(m.site, { base: b, ...(k && !cur.project.trim() ? { project: k } : {}) });
    await drawSheet();
  };
  grid.append(el('span', 'lbl', 'Jira 주소'), baseIn);

  // 프로젝트 — 불러왔으면 고르기, 못 불러왔으면 키를 친다
  let proj: HTMLInputElement | HTMLSelectElement;
  if (st.projects?.length) {
    const s = el('select', 'field j-project');
    s.append(new Option('프로젝트 고르기', ''));
    for (const p of st.projects) s.append(new Option(`${p.name} (${p.key})`, p.key, false, p.key === m.project));
    if (m.project && !st.projects.some((p) => p.key === m.project)) s.append(new Option(m.project, m.project, false, true));
    proj = s;
  } else {
    const i = el('input', 'field j-project');
    i.value = m.project;
    i.placeholder = '예: QA';
    proj = i;
  }
  proj.setAttribute('aria-label', '프로젝트');
  proj.dataset.f = `${key}:project`;
  proj.onchange = async () => {
    const k = proj.value.trim().toUpperCase();
    const p = st.projects?.find((x) => x.key === k);
    st.types = undefined;
    await setMap(m.site, { project: k, projectName: p?.name, type: '', typeName: undefined, hasLabels: undefined });
    await drawSheet();
    if (k && jiraBase(m.base)) await loadTypes(m.site);
  };
  grid.append(el('span', 'lbl', '프로젝트'), proj);

  const type = el('select', 'field j-type');
  type.setAttribute('aria-label', '이슈 유형');
  type.dataset.f = `${key}:type`;
  const types = st.types ?? (m.type ? [{ id: m.type, name: m.typeName ?? m.type, level: 0 }] : []);
  if (!types.length) type.append(new Option(m.project ? '연결 확인 뒤 고릅니다' : '프로젝트를 먼저', ''));
  for (const t of types) type.append(new Option(t.name, t.id, false, t.id === m.type));
  type.disabled = !types.length;
  type.onchange = async () => {
    const t = types.find((x) => x.id === type.value);
    await setMap(m.site, { type: type.value, typeName: t?.name });
    const r = await ask<{ hasLabels?: boolean }>({ t: 'jiraMeta', base: m.base, project: m.project, type: type.value });
    if (isErr(r)) warn('고른 유형의 라벨 칸을 알아보지 못했다', m.site, type.value, r.error);
    else if (r.hasLabels !== undefined) await setMap(m.site, { hasLabels: r.hasLabels });
    await drawSheet();
  };
  grid.append(el('span', 'lbl', '이슈 유형'), type);

  // 라벨 — 비우면 보내지 않는다. 프로젝트 만들기 화면에 라벨 칸이 없으면 숨긴다
  if (m.hasLabels !== false) {
    const chips = el('div', 'chips');
    if (!m.labels.length) chips.append(el('span', 'chip-none', '없음'));
    for (const l of m.labels) {
      const c = el('span', 'chip', l);
      const xx = el('button', 'chip-x', '×');
      xx.type = 'button';
      xx.title = `라벨 ${l} 빼기`;
      xx.onclick = async () => {
        await setMap(m.site, { labels: m.labels.filter((y) => y !== l) });
        await drawSheet();
      };
      c.append(xx);
      chips.append(c);
    }
    const addL = el('button', 'chip add', '+ 라벨');
    addL.type = 'button';
    addL.onclick = () => {
      const i = el('input', 'field chip-in');
      i.placeholder = '라벨';
      i.maxLength = 60;
      let done = false;
      const finish = async (ok: boolean) => {
        if (done) return;
        done = true;
        const v = i.value.trim().replace(/\s+/g, '-');
        if (ok && v && !m.labels.includes(v)) await setMap(m.site, { labels: [...m.labels, v] });
        await drawSheet();
      };
      i.onkeydown = (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') void finish(true);
        if (e.key === 'Escape') void finish(false);
      };
      i.onblur = () => void finish(true);
      addL.replaceWith(i);
      i.focus();
    };
    chips.append(addL);
    grid.append(el('span', 'lbl', '라벨 (선택)'), chips);
  }

  // 개인 API 토큰 — 접어 둔다. 로그인(쿠키)이 막힐 때만 쓴다
  const tokBox = el('details', 'tok');
  tokBox.open = !!tok?.token && false;
  const sum = el('summary', '', tok?.token ? '개인 API 토큰 · 넣음' : '개인 API 토큰 (로그인이 막힐 때만)');
  const tg = el('div', 'tok-grid');
  const email = el('input', 'field j-email');
  email.placeholder = 'Cloud — 이메일 (데이터 센터는 비움)';
  email.autocomplete = 'off';
  email.value = tok?.email ?? '';
  email.setAttribute('aria-label', '토큰 이메일');
  const secret = el('input', 'field j-token');
  secret.type = 'password';
  secret.autocomplete = 'new-password';
  secret.placeholder = tok?.token ? '•••••• (바꾸려면 새로 넣는다)' : 'API 토큰 · 개인 토큰';
  secret.setAttribute('aria-label', 'API 토큰');
  const keep = async () => {
    const host = hostOf(jiraBase(m.base));
    if (!host) return ctx.say('Jira 주소를 먼저 넣습니다', true);
    const all = await jiraTokens();
    const token = secret.value.trim() || all[host]?.token || '';
    if (token) all[host] = { ...(email.value.trim() ? { email: email.value.trim() } : {}), token };
    else delete all[host];
    await chrome.storage.local.set({ jiraAuth: all });
    secret.value = '';
    await drawSheet();
  };
  email.onchange = () => void keep();
  secret.onchange = () => void keep();
  const clear = el('button', 'btn small', '토큰 지우기');
  clear.type = 'button';
  clear.hidden = !tok?.token;
  clear.onclick = async () => {
    const all = await jiraTokens();
    delete all[hostOf(jiraBase(m.base))];
    await chrome.storage.local.set({ jiraAuth: all });
    await drawSheet();
  };
  tg.append(email, secret, clear);
  tokBox.append(sum, tg);

  const foot = el('div', 'map-foot');
  const chk = el('button', 'btn small j-check', '연결 확인');
  chk.type = 'button';
  chk.onclick = () => {
    const asked = askHost(mapOf(m.site)?.base ?? m.base);
    void check(m.site, asked);
  };
  foot.append(chk);
  const state = el('span', `state ${st.state ?? 'wait'}`);
  state.append(el('span', 'dot'), document.createTextNode(st.text ?? (pending?.site === m.site && !mapReady(m) ? 'Jira 주소와 프로젝트를 넣으면 연결을 확인합니다.' : '확인 전')));
  foot.append(state);
  if (st.login) {
    const lg = el('button', 'btn small primary j-login', 'Jira Login');
    lg.type = 'button';
    lg.onclick = () => openTab(st.login!);
    foot.append(lg);
  }
  box.append(head, grid, tokBox, foot);
  return box;
}

/* ── 보내기 확인 · 그룹 보내기 — body 에 붙인 fixed 작은 창 ──────────── */
let pop: { node: HTMLElement; anchor: HTMLElement; key: string } | null = null;
export function closePop(): void {
  if (!pop) return;
  pop.node.remove();
  pop.anchor.classList.remove('is-on');
  pop = null;
}
function placePop(): void {
  if (!pop) return;
  const { node, anchor } = pop;
  const r = anchor.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = innerHeight - 8;
  node.style.maxHeight = '';
  const w = node.offsetWidth;
  const h = node.offsetHeight;
  const below = vh - r.bottom - 6;
  const above = r.top - 6;
  const up = h > below && above > below;
  const room = Math.max(120, (up ? above : below) - 4);
  if (h > room) node.style.maxHeight = `${room}px`;
  node.style.left = `${Math.max(4, Math.min(r.right - w + 4, vw - w - 4))}px`;
  node.style.top = `${up ? r.top - 6 - Math.min(h, room) : r.bottom + 6}px`;
}
function showPop(anchor: HTMLElement, key: string, node: HTMLElement): void {
  closePop();
  node.classList.add('pop', 'jpop');
  node.setAttribute('role', 'dialog');
  document.body.append(node);
  pop = { node, anchor, key };
  anchor.classList.add('is-on');
  placePop();
  node.querySelector<HTMLElement>('button[type=submit]')?.focus({ preventScroll: true });
}
/** 다시 그린 뒤 — 같은 단추가 있으면 그 자리로, 없으면 닫는다 */
export function reanchorPop(): void {
  if (!pop) return;
  const b = document.querySelector<HTMLElement>(`[data-jpop="${CSS.escape(pop.key)}"]`);
  if (!b) return closePop();
  pop.anchor = b;
  b.classList.add('is-on');
  placePop();
}
addEventListener('pointerdown', (e) => {
  if (pop && !(e.target as Element).closest?.('.jpop, [data-jpop]')) closePop();
}, true);
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (pop) {
    e.preventDefault();
    e.stopPropagation();
    const a = pop.anchor;
    closePop();
    if (a.isConnected) a.focus();
  } else if (sheetOpen()) {
    e.preventDefault();
    e.stopPropagation();
    closeSheet();
    document.getElementById('settings')?.focus();
  }
}, true);
addEventListener('scroll', (e) => {
  if (pop && !pop.node.contains(e.target as Node)) placePop();
}, true);
addEventListener('resize', () => placePop());

/** 그 Comment 의 그룹(또는 위 그룹)이 상위 이슈로 보내졌으면 그 키 */
function parentKeyOf(c: ExtComment): string | undefined {
  const gs = ctx.groups();
  const seen = new Set<string>();
  for (let g = gs.find((x) => x.id === c.group); g && !seen.has(g.id); g = gs.find((x) => x.id === g!.parent)) {
    seen.add(g.id);
    if (store.groups[g.id]) return store.groups[g.id]!.key;
  }
  return undefined;
}
const summary = (c: ExtComment) => {
  const s = c.title?.trim() || c.body.split('\n').map((x) => x.trim()).find(Boolean) || 'Comment';
  return s.length > 255 ? s.slice(0, 254) + '…' : s;
};

/** 카드의 ✈ — 연결이 없으면 설정 창(지금 사이트 새 줄, Jira 주소 칸에 커서) */
export function sendClicked(anchor: HTMLElement, c: ExtComment, no: number): void {
  const site = originOf(c.page);
  const m = mapOf(site);
  if (!mapReady(m)) {
    const created = !m;
    pending = { id: c.id, no, site, created };
    void (async () => {
      if (created) await setMap(site, {});
      focusBase = true;
      openSheet();
    })();
    return;
  }
  if (pop?.key === `c:${c.id}`) return closePop();
  openSendPop(anchor, c, no);
}

function kv(k: string, v: Node | string): HTMLElement[] {
  const vv = el('span', 'v');
  vv.append(typeof v === 'string' ? document.createTextNode(v) : v);
  return [el('span', 'k', k), vv];
}
function projLine(m: JiraMap): HTMLElement {
  const s = el('span', '');
  s.append(el('b', '', m.project), document.createTextNode(` · ${m.typeName ?? m.type}`));
  return s;
}
async function thumb(sha: string, video = false, box?: { x: number; y: number; w: number; h: number }): Promise<HTMLElement> {
  const t = el('span', 'thumb');
  const src = await srcOf(sha);
  if (src) {
    if (video) {
      const v = el('video');
      v.muted = true;
      v.preload = 'metadata';
      v.src = src;
      t.append(v);
      const p = el('span', 'play');
      p.innerHTML = PLAY;
      t.append(p);
    } else {
      const i = el('img');
      i.alt = '';
      i.src = src;
      t.append(i);
    }
  }
  if (box) {
    const b = el('span', 'tbox');
    Object.assign(b.style, { left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` });
    t.append(b);
  }
  return t;
}
function attRow(th: HTMLElement, name: string, meta: string): HTMLElement {
  const r = el('div', 'att-row');
  const tx = el('span', 'att-txt');
  tx.append(el('span', 'att-name', name), el('span', 'att-meta', meta));
  r.append(th, tx);
  return r;
}

export function openSendPop(anchor: HTMLElement, c: ExtComment, no: number): void {
  const m = mapOf(originOf(c.page));
  if (!mapReady(m)) return;
  const node = el('form', 'send-pop');
  node.setAttribute('aria-label', 'Jira로 보내기');
  const h = el('div', 'pop-h', 'Jira로 보내기');
  h.append(el('span', 'grow'), el('span', 'kbd', hostOf(jiraBase(m.base))));
  const grid = el('div', 'kv');
  grid.append(...kv('프로젝트', projLine(m)));
  const labels = m.hasLabels === false ? [] : m.labels;
  if (labels.length) grid.append(...kv('라벨', labels.join(', ')));
  const parent = parentKeyOf(c);
  if (parent) grid.append(...kv('상위 이슈', parent));
  grid.append(el('span', 'k', '제목'), el('span', 'v-title', summary(c)));
  const att = el('div', 'att');
  grid.append(el('span', 'k', '첨부'), att);
  const fill = async () => {
    if (c.shot) att.append(attRow(await thumb(c.shot.sha, false, c.shot.box), '화면 캡처', `단 순간의 화면${c.shot.box ? ' · 고른 영역 상자' : ''} · PNG`));
    for (const clip of c.clips ?? []) att.append(attRow(await thumb(clip.sha, true), `녹화 영상 ${Math.round(clip.ms / 1000)}초`, `WebM · ${clip.w}×${clip.h}`));
    const imgs = c.images ?? [];
    if (imgs.length) {
      const ts = el('span', 'thumbs');
      for (const i of imgs.slice(0, 3)) ts.append(await thumb(i.sha));
      att.append(attRow(ts, `이미지 ${imgs.length}`, imgs.map((i, k) => i.name || `그림-${k + 1}`).join(' · ')));
    }
    if (!att.childElementCount) att.append(el('span', 'att-meta', '없음'));
    placePop();
  };
  void fill();
  const acts = el('div', 'pop-acts');
  const no2 = el('button', 'btn small', '취소');
  no2.type = 'button';
  no2.onclick = () => closePop();
  const go = el('button', 'btn small primary', '보내기');
  go.type = 'submit';
  acts.append(no2, go);
  node.append(h, grid, el('div', 'pop-sep'), acts);
  node.onsubmit = (e) => {
    e.preventDefault();
    const asked = askHost(m.base);
    go.disabled = true;
    go.textContent = '보내는 중…';
    void (async () => {
      if (!(await asked)) {
        closePop();
        return failLine({ error: 'Jira 주소 권한을 받지 못했습니다' });
      }
      const r = await ask<{ key: string; url: string; failed: string[]; already?: boolean; parentDropped?: boolean }>({ t: 'jiraSend', id: c.id });
      closePop();
      if (isErr(r)) {
        warn('Jira로 보내지 못했다', c.id, r.error);
        return failLine(r);
      }
      setLine('');
      const extra = [r.failed.length ? `첨부를 올리지 못했습니다 — ${r.failed.join(', ')}` : '', r.parentDropped ? 'Jira 가 상위 이슈 연결을 받지 않아 연결 없이 만들었습니다' : ''].filter(Boolean);
      ctx.say(`${r.already ? '이미 보낸 Comment' : 'Jira로 보냄'} — #${no} → ${r.key}${extra.length ? `\n${extra.join('\n')}` : ''}`, !!r.failed.length);
      await ctx.render();
    })();
  };
  showPop(anchor, `c:${c.id}`, node);
}

/** 보낸 이슈 열기 — 지워졌으면 알리고 'Jira로 보내기' 로 */
export async function openClicked(c: ExtComment): Promise<void> {
  const r = await ask<{ url: string; error?: string } | { gone: true; key: string }>({ t: 'jiraOpen', id: c.id });
  if ('gone' in r && r.gone) {
    ctx.say(`Jira 에 이슈 ${r.key} 가 없습니다 — 'Jira로 보내기'로 돌아갑니다`, true);
    return ctx.render();
  }
  if (isErr(r) && !('url' in r)) {
    // 끊겼어도 이슈 주소는 안다 — 그대로 연다
    warn('Jira 이슈를 확인하지 못했다 — 기억한 주소로 연다', c.jira?.key, r.error);
    if (c.jira) return openTab(c.jira.url);
    return failLine(r);
  }
  // 로그인이 필요하면 그 탭에서 Jira 가 묻는다 (service worker 가 이유를 남겼다)
  openTab((r as { url: string }).url);
}

/* ── 여러 개 선택 → 보내기 — 고른 Comment 를 하나씩 (카드의 ✈ 와 같은 길, 확인 창 없이) ── */
export interface BatchHooks {
  /** 보내기 시작 — 고른 것 모두 대기중 */
  start(ids: string[]): void;
  /** 하나 끝 — 성공이면 text 는 덧말(첨부를 못 올렸을 때), 실패면 짧은 이유 */
  result(id: string, ok: boolean, text: string, done: number, total: number): void;
  end(): void;
}
let batching = false;

/** Jira 오류 한 줄 → 카드의 짧은 이유 (로그인 필요 · 권한 없음 · 용량 초과 …) */
export function reasonOf(e: string): string {
  if (/로그인/.test(e)) return '로그인 필요';
  if (/XSRF/.test(e)) return 'XSRF 막힘';
  if (/권한/.test(e)) return '권한 없음';
  if (/너무 큽|너무 큼/.test(e)) return '용량 초과';
  if (/연결하지 못했/.test(e)) return 'Jira 연결 안 됨';
  if (/연결 없음/.test(e)) return 'Jira 연결 없음';
  if (/보내는 중/.test(e)) return '보내는 중';
  const http = /— HTTP (\d+)(?: · (.+))?$/.exec(e);
  if (http) e = http[2] ? `HTTP ${http[1]} · ${http[2]}` : `HTTP ${http[1]}`;
  else if (/^이슈 만들기 없음$/.test(e)) e = '프로젝트 없음';
  return e.length > 40 ? `${e.slice(0, 39)}…` : e;
}
/** 올리지 못한 첨부 → 덧말 */
const attNote = (failed: string[]) => (failed.every((f) => /너무 큼/.test(f)) ? '첨부 용량 초과' : `첨부 ${failed.length}개 못 올림`);

/** 툴바의 ✈ — 누른 클릭 안에서. 연결이 없으면 카드의 ✈ 처럼 설정 창(저장하고 보내기로 이어서 모두) */
export function sendMany(ids: string[], h: BatchHooks): void {
  if (!ids.length || batching) return;
  const site = ctx.site();
  const m = mapOf(site);
  if (!mapReady(m)) {
    const created = !m;
    pending = { id: ids[0]!, no: ids.length, site, created, batch: { ids, hooks: h } };
    void (async () => {
      if (created) await setMap(site, {});
      focusBase = true;
      openSheet();
    })();
    return;
  }
  void runBatch(ids, askHost(m.base), h);
}

async function runBatch(ids: string[], asked: Promise<boolean>, h: BatchHooks): Promise<void> {
  if (batching) return;
  batching = true;
  h.start(ids);
  try {
    if (!(await asked)) {
      ids.forEach((id, i) => h.result(id, false, '권한 없음', i + 1, ids.length));
      return failLine({ error: 'Jira 주소 권한을 받지 못했습니다' });
    }
    let login: Err | null = null;
    let any = false;
    const notes: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      // ask 는 던지지 않는다 — service worker 가 다시 켜지는 중이어도 이 카드는 실패, 다음 카드로
      const r = await ask<{ key: string; url: string; failed: string[]; already?: boolean; parentDropped?: boolean }>({ t: 'jiraSend', id });
      if (isErr(r)) {
        warn('여러 개 보내기 — 이 Comment 는 보내지 못했다', id, r.error);
        if (r.login) login = r;
        h.result(id, false, reasonOf(r.error), i + 1, ids.length);
        continue;
      }
      any = true;
      if (r.failed.length) notes.push(`${r.key} 첨부를 올리지 못했습니다 — ${r.failed.join(', ')}`);
      if (r.parentDropped) notes.push(`${r.key} — Jira 가 상위 이슈 연결을 받지 않아 연결 없이 만들었습니다`);
      h.result(id, true, r.failed.length ? attNote(r.failed) : '', i + 1, ids.length);
    }
    if (login) failLine(login);
    else if (any) setLine('');
    if (notes.length) ctx.say(notes.join('\n'), notes.some((n) => n.includes('첨부')));
  } finally {
    batching = false;
    h.end();
    await ctx.render();
  }
}

/* ── 그룹 ─────────────────────────────────────────────────────────── */
export function groupButton(g: Group): HTMLButtonElement {
  const sent = store.groups[g.id];
  const b = el('button', `btn icon gsend${sent ? ' sent' : ''}`);
  b.type = 'button';
  b.dataset.jpop = `g:${g.id}`;
  b.title = sent ? `Jira에서 보기 · ${sent.key}` : '그룹을 Jira로 보내기';
  b.setAttribute('aria-label', b.title);
  b.innerHTML = sent ? OPEN14 : PLANE14;
  b.onclick = (e) => {
    e.stopPropagation();
    if (sent) return void openGroupClicked(g);
    if (pop?.key === `g:${g.id}`) return closePop();
    void openGroupPop(b, g);
  };
  return b;
}
async function openGroupClicked(g: Group): Promise<void> {
  const r = await ask<{ url: string; error?: string } | { gone: true; key: string }>({ t: 'jiraOpen', group: g.id });
  if ('gone' in r && r.gone) {
    await loadJira();
    ctx.say(`Jira 에 이슈 ${r.key} 가 없습니다 — 그룹 보내기로 돌아갑니다`, true);
    return ctx.render();
  }
  if (isErr(r) && !('url' in r)) {
    const p = store.groups[g.id];
    warn('그룹의 상위 이슈를 확인하지 못했다 — 기억한 주소로 연다', p?.key, r.error);
    if (p) return openTab(p.url);
    return failLine(r);
  }
  openTab((r as { url: string }).url);
}

async function openGroupPop(anchor: HTMLElement, g: Group): Promise<void> {
  const site = originOf(g.page);
  const m = mapOf(site);
  if (!mapReady(m)) {
    pending = null;
    if (!m) await setMap(site, {});
    focusBase = true;
    return openSheet();
  }
  const gs = ctx.groups();
  const tree = subtree(g.id, gs);
  const inside = (await ctx.comments()).filter((c) => c.group && tree.has(c.group));
  const todo = inside.filter((c) => !c.jira);
  const sent = inside.filter((c) => c.jira);
  let mode: 'label' | 'parent' = 'label';
  const node = el('form', 'send-pop group-pop');
  node.setAttribute('aria-label', '그룹 보내기');
  node.append(el('div', 'pop-h', `그룹 ‘${g.name}’ Comment ${todo.length}개 보내기`));
  node.append(el('div', 'pop-note', sent.length ? `아직 안 보낸 Comment 만 보낸다. 이미 보낸 ${sent.length}개 (${sent.map((c) => c.jira!.key).slice(0, 4).join(', ')}${sent.length > 4 ? ' …' : ''}) 는 뺀다.` : '아직 안 보낸 Comment 만 보낸다.'));
  const grid = el('div', 'kv');
  grid.append(...kv('프로젝트', projLine(m)));
  node.append(grid);
  const blk = el('div', 'pop-blk');
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', '그룹 처리');
  const bl = el('button', 'is-on', '그룹을 라벨로');
  const bp = el('button', '', '그룹을 상위 이슈로');
  const note = el('div', 'pop-note seg-note');
  const slug = (s: string) => s.trim().replace(/\s+/g, '-');
  const inner = gs.filter((x) => tree.has(x.id) && x.id !== g.id);
  const explain = () => {
    bl.classList.toggle('is-on', mode === 'label');
    bp.classList.toggle('is-on', mode === 'parent');
    bl.setAttribute('aria-checked', String(mode === 'label'));
    bp.setAttribute('aria-checked', String(mode === 'parent'));
    note.replaceChildren();
    if (mode === 'label') {
      if (m.hasLabels === false) return void note.append('이 프로젝트에는 라벨 칸이 없어 라벨 없이 보냅니다.');
      note.append(`이슈 ${todo.length}개에 라벨 `, el('b', '', slug(g.name)), ' 을 붙입니다.');
      for (const x of inner.slice(0, 2)) {
        const path: string[] = [];
        for (let y: Group | undefined = x; y && path.length < 10; y = y.id === g.id ? undefined : gs.find((z) => z.id === y!.parent)) path.unshift(y.name);
        note.append(` 안쪽 그룹 ‘${x.name}’ 은 라벨 `, el('b', '', slug(path.join(' '))), '.');
      }
    } else {
      const p = store.groups[g.id];
      if (p) note.append(`상위 이슈 ${p.key} 아래에 하위 이슈 ${todo.length}개를 만듭니다.`);
      else note.append(`그룹 이름 ‘${g.name}’ 으로 상위 이슈 하나를 만들고 ${todo.length}개를 그 아래 하위 이슈로 만듭니다.`);
    }
  };
  for (const [b, v] of [[bl, 'label'], [bp, 'parent']] as const) {
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.onclick = () => {
      mode = v;
      explain();
      placePop();
    };
  }
  seg.append(bl, bp);
  explain();
  blk.append(el('span', 'lbl', '그룹은'), seg, note);
  node.append(blk, el('div', 'pop-sep'));
  const acts = el('div', 'pop-acts');
  const no = el('button', 'btn small', '취소');
  no.type = 'button';
  no.onclick = () => closePop();
  const go = el('button', 'btn small primary', `${todo.length}개 보내기`);
  go.type = 'submit';
  go.disabled = !todo.length;
  acts.append(no, go);
  node.append(acts);
  node.onsubmit = (e) => {
    e.preventDefault();
    const asked = askHost(m.base);
    go.disabled = true;
    go.textContent = '보내는 중…';
    void (async () => {
      if (!(await asked)) {
        closePop();
        return failLine({ error: 'Jira 주소 권한을 받지 못했습니다' });
      }
      const r = await ask<{ sent: string[]; skipped: number; parent?: { key: string }; note?: string; failed: string[]; errors: string[] }>({ t: 'jiraSendGroup', group: g.id, mode });
      closePop();
      if (isErr(r)) {
        warn('그룹을 Jira로 보내지 못했다', g.id, mode, r.error);
        return failLine(r);
      }
      await loadJira();
      setLine('');
      const lines = [`그룹 ‘${g.name}’ — ${r.sent.length}개 보냄${r.parent ? ` · 상위 이슈 ${r.parent.key}` : ''}${r.skipped ? ` · 이미 보낸 ${r.skipped}개는 뺐습니다` : ''}`];
      if (r.note) lines.push(r.note);
      if (r.failed.length) lines.push(`첨부를 올리지 못했습니다 — ${r.failed.join(', ')}`);
      if (r.errors.length) lines.push(`보내지 못했습니다 — ${r.errors.join(' / ')}`);
      ctx.say(lines.join('\n'), !!(r.errors.length || r.failed.length));
      await ctx.render();
    })();
  };
  showPop(anchor, `g:${g.id}`, node);
}

/* ── 카드 조각 ────────────────────────────────────────────────────── */
/** 카드 줄의 ✈ / 보낸 뒤 새 탭 열기 + 상태 이름 */
export function cardButtons(c: ExtComment, no: number): HTMLElement[] {
  // Jira 표시를 끈 사이트 — 보낸 카드의 Jira에서 보기 · 상태를 숨긴다 (안 보낸 카드의 ✈ 는 그대로)
  if (c.jira && !jiraShown) return [];
  const b = el('button', `btn ico jira${c.jira ? ' sent' : ''}`);
  b.type = 'button';
  b.dataset.card = c.id;
  b.dataset.jpop = `c:${c.id}`;
  if (c.jira) {
    b.title = `Jira에서 보기 · ${c.jira.key}`;
    b.innerHTML = OPEN;
    b.onclick = (e) => {
      e.stopPropagation();
      void openClicked(c);
    };
  } else {
    b.title = 'Jira로 보내기';
    b.innerHTML = PLANE;
    b.onclick = (e) => {
      e.stopPropagation();
      sendClicked(b, c, no);
    };
  }
  b.setAttribute('aria-label', b.title);
  const out: HTMLElement[] = [b];
  if (c.jira?.status) out.push(el('span', `jira-st${c.jira.cat === 'done' ? ' is-done' : ''}`, c.jira.status));
  return out;
}
/** 접은 카드 — 제목 옆 이슈 키 */
export function keyChip(c: ExtComment): HTMLElement | null {
  if (!c.jira || !jiraShown) return null;
  const a = el('a', 'jira-key', c.jira.key);
  a.href = c.jira.url;
  a.title = `${c.jira.url} 열기`;
  a.insertAdjacentHTML('beforeend', OPEN10);
  a.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    void openClicked(c);
  };
  return a;
}

export function initJira(c: JiraCtx): void {
  ctx = c;
  const g = document.getElementById('settings')!;
  g.innerHTML = GEAR;
  g.onclick = () => (sheetOpen() ? closeSheet() : openSheet());
  scrim().onclick = closeSheet;
  // 설정 · 동기화 결과가 바뀌면 (다른 창의 패널 · service worker)
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.jira) {
      store = { maps: [], groups: {}, deploy: {}, who: {}, ...(ch.jira.newValue as Partial<JiraStore>) } as JiraStore;
      void ctx.render();
    }
    if (area === 'session' && ch.jiraErr) void showLine();
  });
  // 패널이 보일 때만 60초마다
  setInterval(() => {
    if (document.visibilityState === 'visible') void syncNow();
  }, 60_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void syncNow();
  });
}

/** 테스트 — 지금 바로 동기화 */
Object.assign(globalThis, { __jiraSync: syncNow });
