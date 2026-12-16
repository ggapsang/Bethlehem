/// <reference types="chrome" />
/* 테라리움 확장 — Jira 연동 (service worker 쪽)
 *
 * 사이트(origin)마다 Jira 한 곳(설정 창의 한 줄 — shared.ts JiraMap). Comment → 이슈 하나, 그룹 → 라벨 또는 상위 이슈.
 * 보낸 뒤에도 이어 둔다: 완료 ↔ 상태(전환), 답글 ↔ 댓글, 제목 · 본문 고침 → 이슈 고침, 나중에 붙인 그림 → 첨부.
 *
 * Jira Cloud(REST v3, 설명은 ADF) · Server/데이터 센터(REST v2, 설명은 글) — serverInfo 의 deploymentType 으로 알고 Jira 주소마다 기억한다.
 * 인증 — 먼저 이 브라우저에 로그인한 Jira 세션(쿠키, credentials: 'include'). 막히면(401) 그 호스트의 개인 API 토큰(설정 창에 넣었을 때만).
 * 쓰기에는 늘 X-Atlassian-Token: no-check. 확장 출처(Origin: chrome-extension://…) 때문에 "XSRF check failed" 로 막히면
 * 그 Jira 호스트 · 탭 밖(service worker) 요청만 Origin 을 Jira 자신으로 바꾸는 세션 규칙(declarativeNetRequest)을 걸고 한 번 더.
 *
 * 실패는 Comment 를 막지 않는다 — 고친 것 · 완료 · 답글은 표시를 남겨 다음 동기화 때 다시 넣는다.
 * 한 Comment 의 실패(이슈가 지워짐 · 전환 없음 · 받지 않는 첨부 · 답글 …)는 console.warn('테라리움: …') 에 남기고 그것만 건너뛴다 —
 * 다시 해도 같은 실패(4xx)는 표시를 지워 다시 넣지 않는다. 패널의 한 줄(jiraErr)은 사용자가 할 일이 있을 때(로그인 · 권한 · 연결)만. */
import type { Reply } from '@core';
import { boxedPng } from './shotbox';
import { allComments, commentsOfSite, getBlob, getComment, putComment } from './db';
import { isRef, groupPath, jiraBase, jiraStore, jiraTokens, mapReady, originOf, sameSite, setJiraStore, settings, subtree, type ExtComment, type ExtJira, type Group, type JiraErr, type JiraGroupIssue, type JiraMap, type ReplyMedia } from './shared';

type Deploy = 'Cloud' | 'Server';

export class JiraError extends Error {
  /** 전환을 찾을 때 본 Jira 상태 분류 (완료를 넣지 못했을 때 doneHold 로) */
  cat?: string;
  constructor(
    message: string,
    public status = 0,
    /** 로그인이 필요하다 — 패널이 "Jira Login" 을 보인다 */
    public login = false,
    /** site — 이 Jira 전체가 막혔다(권한 · 연결 · XSRF): 동기화를 멈추고 한 줄. perm — 다시 해도 같다(전환 없음 …) */
    public kind: '' | 'site' | 'perm' = '',
  ) {
    super(message);
  }
}

/** 실패를 남긴다 — 화면에 띄우지 않는 것도 여기에는 꼭 (원인 · 값) */
const warn = (what: string, ...v: unknown[]) => console.warn(`테라리움: ${what}`, ...v);
/** 오류 → 한 줄 (console 에서 객체가 접혀 보이지 않게) */
const why = (e: unknown) => (e instanceof JiraError ? `${e.message}${e.status ? ` [HTTP ${e.status}]` : ''}` : e instanceof Error ? `${e.name}: ${e.message}` : String(e));
/** 이 Jira 전체가 막힌 것 — 한 Comment 를 건너뛸 일이 아니다 (로그인 · 권한 · 연결 · XSRF · 너무 많은 요청) */
const siteWide = (e: unknown) => e instanceof JiraError && (e.login || e.kind === 'site' || e.status === 429);
/** 다시 넣어도 같은 결과 — 표시를 지워 다시 넣지 않는다 (404 는 따로: 이슈가 지워졌는지 로그인부터 본다) */
const permanent = (e: unknown) => e instanceof JiraError && !e.login && e.kind !== 'site' && (e.kind === 'perm' || (e.status >= 400 && e.status < 500 && e.status !== 404 && e.status !== 408 && e.status !== 429));
/** 첨부를 몇 번까지 다시 올리나 */
const TRIES = 3;

/** 바뀐 Comment 를 알린다 — background 가 패널 · 탭에 방송한다 */
export const hooks = { changed: (_page: string) => {} };
/** 동기화하는 동안은 모았다가 끝에 페이지마다 한 번 (Comment 마다 패널을 다시 그리지 않게) */
let quiet = 0;
const quietPages = new Set<string>();
function changed(page: string): void {
  if (quiet) quietPages.add(page);
  else hooks.changed(page);
}
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  quiet++;
  try {
    return await fn();
  } finally {
    if (!--quiet) {
      const pages = [...quietPages];
      quietPages.clear();
      for (const p of pages) hooks.changed(p);
    }
  }
}

/** Comment 마다 하나씩 — 보내기 · 고침 · 답글 · 완료 · 동기화가 같은 Comment 를 겹쳐 넣지 않게 (같은 첨부 · 댓글이 두 번 가지 않게) */
const locks = new Map<string, Promise<void>>();
function locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(id) ?? Promise.resolve()).then(fn);
  // 다음 차례는 앞의 것이 끝나기만 기다린다 — 앞의 것의 실패는 그것을 부른 곳(run)이 받는다
  const tail = run.then(
    () => {},
    () => {},
  );
  locks.set(id, tail);
  void tail.then(() => {
    if (locks.get(id) === tail) locks.delete(id);
  });
  return run;
}
/** 완료를 Jira 에 넣은 때 — 그 전에 시작한 동기화의 찾기 결과로 덮지 않게 */
const pushedAt = new Map<string, number>();

const enc = encodeURIComponent;
const api = (d: Deploy) => `/rest/api/${d === 'Cloud' ? '3' : '2'}`;
const originOfBase = (base: string) => new URL(base).origin;
/** 이슈 주소 → Jira 주소 (경로 아래에 둔 데이터 센터도) */
const baseOfIssue = (url: string) => {
  const i = url.indexOf('/browse/');
  return i > 0 ? url.slice(0, i) : originOf(url);
};
const b64 = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let out = '';
  for (const b of bytes) out += String.fromCharCode(b);
  return btoa(out);
};

/* ── 요청 ─────────────────────────────────────────────────────────── */
/** 토큰으로 된 Jira 주소 — 다음부터 토큰으로 먼저 (서비스 워커가 깨어 있는 동안) */
const viaToken = new Set<string>();

async function needPermission(base: string): Promise<void> {
  const ok = await chrome.permissions.contains({ origins: [`${originOfBase(base)}/*`] }).catch((e: unknown) => {
    warn('Jira 주소 권한을 확인하지 못했다 — 없는 것으로 본다', base, why(e));
    return false;
  });
  if (!ok) throw new JiraError('이 Jira 주소에 접근 권한이 없습니다 — 설정에서 연결 확인을 누릅니다', 0, false, 'site');
}
/** 로그인 대신 웹 페이지(SSO 프록시의 로그인 화면 …)가 200 으로 왔다 */
const isPage = (r: Response) => r.ok && /text\/html/i.test(r.headers.get('content-type') ?? '');

/** 확장 출처 때문에 XSRF 로 막혔을 때 — 그 Jira 호스트로 가는, 탭 밖(service worker) 요청만 Origin 을 Jira 자신으로 */
async function fixOrigin(base: string): Promise<void> {
  const u = new URL(base);
  let h = 0;
  for (const ch of u.host) h = (h * 31 + ch.charCodeAt(0)) | 0;
  const id = 1000 + (Math.abs(h) % 1_000_000);
  const rule = {
    id,
    priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'origin', operation: 'set', value: u.origin }] },
    // 그 Jira 주소(스킴 · 호스트 · 포트)로 시작하는 요청만 — IP 주소 호스트도 (requestDomains 는 IP 를 맞추지 않는다)
    condition: { urlFilter: `|${u.origin}/`, tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: ['xmlhttprequest', 'other'] },
  } as unknown as chrome.declarativeNetRequest.Rule;
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id], addRules: [rule] });
}

interface Init {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  json?: unknown;
  form?: FormData;
}
async function call(base: string, path: string, init: Init = {}): Promise<Response> {
  const method = init.method ?? 'GET';
  const host = new URL(base).host;
  const tok = (await jiraTokens())[host];
  const go = (token: boolean): Promise<Response> => {
    const headers: Record<string, string> = { Accept: 'application/json', 'X-Atlassian-Token': 'no-check' };
    if (init.json !== undefined) headers['Content-Type'] = 'application/json';
    if (token && tok) headers.Authorization = tok.email ? `Basic ${b64(`${tok.email}:${tok.token}`)}` : `Bearer ${tok.token}`;
    const body = init.form ?? (init.json !== undefined ? JSON.stringify(init.json) : undefined);
    return fetch(base + path, { method, headers, body, credentials: token ? 'omit' : 'include', cache: 'no-store' }).catch((e: Error) => {
      warn('Jira 요청이 닿지 않았다', method, base + path, why(e));
      throw new JiraError(`Jira 에 연결하지 못했습니다 — ${e.message}`, 0, false, 'site');
    });
  };
  let token = !!tok && viaToken.has(base);
  let r = await go(token);
  if ((r.status === 401 || isPage(r)) && !token && tok?.token) {
    token = true;
    r = await go(true);
  }
  const xsrf = async (x: Response) =>
    x.status === 403 &&
    method !== 'GET' &&
    /XSRF/i.test(
      await x
        .clone()
        .text()
        .catch((e: unknown) => {
          warn('403 응답 본문을 읽지 못했다 — XSRF 가 아닌 것으로 본다', method, base + path, why(e));
          return '';
        }),
    );
  if (await xsrf(r)) {
    await fixOrigin(base);
    r = await go(token);
    if (await xsrf(r)) {
      warn('Origin 을 고쳐도 XSRF 로 막혔다', method, base + path);
      throw new JiraError('Jira 가 확장에서 온 요청을 막았습니다 (XSRF) — 설정에서 개인 API 토큰을 넣습니다', 403, false, 'site');
    }
  }
  // SSO 프록시 — 세션이 끝나면 REST 대신 로그인 화면(HTML)을 200 으로 준다
  if (isPage(r)) {
    warn('Jira REST 가 JSON 대신 웹 페이지를 돌려줬다 — 로그인이 필요한 것으로 본다', method, base + path, `→ ${r.url}`, r.headers.get('content-type'));
    throw new JiraError('로그인 필요', 401, true);
  }
  if (token && r.ok) viaToken.add(base);
  return r;
}

/** 실패한 응답 → 사람이 읽는 한 줄 */
async function fail(r: Response, what: string): Promise<never> {
  let detail = '';
  try {
    const j = (await r.json()) as { errorMessages?: string[]; errors?: Record<string, string>; message?: string };
    detail = [...(j.errorMessages ?? []), ...Object.values(j.errors ?? {}), ...(j.message ? [j.message] : [])].join(' · ');
  } catch {
    /* 본문이 JSON 이 아니다 */
  }
  if (r.status === 401) throw new JiraError('로그인 필요', 401, true);
  if (r.status === 403) throw new JiraError(`권한 없음${detail ? ` — ${detail}` : ''}`, 403);
  if (r.status === 404) throw new JiraError(`${what} 없음`, 404);
  if (r.status === 413) throw new JiraError(`${what} — 파일이 너무 큽니다`, 413);
  throw new JiraError(`${what} — HTTP ${r.status}${detail ? ` · ${detail}` : ''}`, r.status);
}
async function json<T>(r: Response, what: string): Promise<T> {
  if (!r.ok) await fail(r, what);
  try {
    return (await r.json()) as T;
  } catch (e) {
    warn(`${what} — Jira 응답이 JSON 이 아니다`, r.url, r.status, r.headers.get('content-type'), why(e));
    throw new JiraError(`${what} — Jira 응답을 읽지 못했습니다`, r.status);
  }
}

async function deployOf(base: string): Promise<Deploy> {
  const st = await jiraStore();
  if (st.deploy[base]) return st.deploy[base];
  const r = await call(base, '/rest/api/2/serverInfo');
  if (!r.ok) {
    if (r.status === 404) throw new JiraError('이 주소에 Jira 가 없습니다 (serverInfo 없음)', 404, false, 'site');
    // 익명으로 serverInfo 를 막은 곳 — 호스트로 짐작하고 기억하지 않는다
    const guess: Deploy = /\.atlassian\.net$/i.test(new URL(base).hostname) ? 'Cloud' : 'Server';
    warn('serverInfo 를 읽지 못해 Jira 종류를 호스트로 짐작한다 (기억하지 않는다)', base, r.status, guess);
    return guess;
  }
  const d: Deploy = (await json<{ deploymentType?: string }>(r, 'serverInfo')).deploymentType === 'Cloud' ? 'Cloud' : 'Server';
  const now = await jiraStore();
  await setJiraStore({ deploy: { ...now.deploy, [base]: d } });
  return d;
}

async function myName(base: string, d: Deploy): Promise<string> {
  const me = await json<{ displayName?: string; name?: string }>(await call(base, `${api(d)}/myself`), '로그인');
  const name = me.displayName || me.name || '';
  const st = await jiraStore();
  if (name && st.who[base] !== name) await setJiraStore({ who: { ...st.who, [base]: name } });
  return name;
}

/* ── 설정 창 — 연결 확인 · 프로젝트 · 이슈 유형 ───────────────────────── */
export async function checkMap(map: JiraMap): Promise<{ ok: true; projectName: string; user: string }> {
  const base = jiraBase(map.base);
  if (!base) throw new JiraError(map.base.trim() ? 'Jira 주소가 올바르지 않습니다' : 'Jira 주소가 비어 있습니다');
  await needPermission(base);
  const d = await deployOf(base);
  const user = await myName(base, d);
  let projectName = '';
  if (map.project.trim()) {
    const key = map.project.trim();
    projectName = (await json<{ name: string }>(await call(base, `${api(d)}/project/${enc(key)}`), `프로젝트 ${key}`)).name;
  }
  return { ok: true, projectName, user };
}

export async function projects(base0: string): Promise<{ key: string; name: string }[]> {
  const base = jiraBase(base0);
  await needPermission(base);
  const d = await deployOf(base);
  if (d === 'Cloud') {
    const out: { key: string; name: string }[] = [];
    for (let at = 0; at < 1000; ) {
      const j = await json<{ values: { key: string; name: string }[]; isLast?: boolean }>(await call(base, `${api(d)}/project/search?maxResults=100&startAt=${at}&orderBy=name`), '프로젝트 목록');
      out.push(...j.values.map((p) => ({ key: p.key, name: p.name })));
      if (j.isLast !== false || !j.values.length) break;
      at += j.values.length;
    }
    return out;
  }
  return (await json<{ key: string; name: string }[]>(await call(base, `${api(d)}/project`), '프로젝트 목록')).map((p) => ({ key: p.key, name: p.name }));
}

export interface IssueType {
  id: string;
  name: string;
  /** 0 = 보통, 1 = 에픽급(상위), -1 = 하위 작업 */
  level: number;
}
type RawType = { id: string; name: string; subtask?: boolean; hierarchyLevel?: number };
/** 프로젝트의 이슈 유형(하위 작업 유형은 뺀다)과, type 을 주면 그 유형 만들기 화면에 라벨 칸이 있는지 */
export async function meta(base0: string, project: string, type?: string): Promise<{ types: IssueType[]; hasLabels?: boolean; d: Deploy }> {
  const base = jiraBase(base0);
  await needPermission(base);
  const d = await deployOf(base);
  const key = enc(project.trim());
  let raw: RawType[];
  const r = await call(base, `${api(d)}/issue/createmeta/${key}/issuetypes?maxResults=100`);
  if (r.ok) {
    const j = await json<{ issueTypes?: RawType[]; values?: RawType[] }>(r, `프로젝트 ${project} 의 이슈 유형`);
    raw = j.issueTypes ?? j.values ?? [];
  } else if (r.status === 404 || r.status === 405) {
    // 예전 Jira — 프로젝트에 딸린 유형으로
    raw = (await json<{ issueTypes?: RawType[] }>(await call(base, `${api(d)}/project/${key}`), `프로젝트 ${project}`)).issueTypes ?? [];
  } else return fail(r, `프로젝트 ${project} 의 이슈 유형`);
  const types = raw.filter((t) => !t.subtask && (t.hierarchyLevel ?? 0) >= 0).map((t) => ({ id: String(t.id), name: t.name, level: t.hierarchyLevel ?? 0 }));
  let hasLabels: boolean | undefined;
  const pick = type ?? types.find((t) => t.level === 0)?.id;
  if (pick) {
    const f = await call(base, `${api(d)}/issue/createmeta/${key}/issuetypes/${enc(pick)}?maxResults=200`);
    if (f.ok) {
      const j = await json<{ fields?: { fieldId?: string; key?: string }[]; values?: { fieldId?: string; key?: string }[] }>(f, `이슈 유형 ${pick} 의 칸`);
      const list = j.fields ?? j.values ?? [];
      hasLabels = list.some((x) => (x.fieldId ?? x.key) === 'labels');
    } else if (f.status === 401) await fail(f, `이슈 유형 ${pick} 의 칸`);
    // 모르면 라벨을 넣어 보내 보고, Jira 가 받지 않으면 그때 라벨 없이 (createIssue)
    else warn('라벨 칸이 있는지 모른다 — createmeta 를 읽지 못했다', base, project, pick, f.status);
  }
  return { types, hasLabels, d };
}

/* ── 이슈 내용 ─────────────────────────────────────────────────────── */
const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (iso: string) => {
  const t = new Date(iso);
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
};
/** 이슈 제목 — Comment 제목, 없으면 본문 첫 줄. 255자까지 */
export function summaryOf(c: Pick<ExtComment, 'title' | 'body'>): string {
  const s = c.title?.trim() || c.body.split('\n').map((x) => x.trim()).find(Boolean) || 'Comment';
  return s.length > 255 ? s.slice(0, 254) + '…' : s;
}
const pathOf = (u: string) => {
  try {
    const x = new URL(u);
    return x.pathname + x.search;
  } catch {
    return u;
  }
};
/** 설명 아래에 붙는 것 — [이름, 값, 링크?] */
function facts(c: ExtComment, groups: Group[], sig: string): [string, string, boolean?][] {
  const url = c.url || c.page;
  const out: [string, string, boolean?][] = [['페이지 주소', url, true], ['경로', pathOf(url)]];
  if (c.group && groups.some((g) => g.id === c.group)) out.push(['그룹', groupPath(c.group, groups)]);
  const author = c.author?.trim() || sig.trim();
  if (author) out.push(['작성자', author]);
  out.push(['작성 시간', stamp(c.createdAt)]);
  return out;
}
type Adf = Record<string, unknown>;
const text = (t: string, marks?: Adf[]): Adf => ({ type: 'text', text: t, ...(marks ? { marks } : {}) });
/** 글 → ADF 문단 (빈 줄로 문단, 줄바꿈은 hardBreak). 빈 글 조각은 넣지 않는다 */
function paragraphs(s: string): Adf[] {
  return s
    .split(/\n\s*\n/)
    .map((p) => p.split('\n'))
    .filter((ls) => ls.some((l) => l.trim()))
    .map((ls) => {
      const content: Adf[] = [];
      ls.forEach((l, i) => {
        if (i) content.push({ type: 'hardBreak' });
        if (l) content.push(text(l));
      });
      return { type: 'paragraph', content };
    });
}
function description(c: ExtComment, groups: Group[], sig: string, d: Deploy): unknown {
  const f = facts(c, groups, sig);
  if (d !== 'Cloud') return [c.body.trim(), f.map(([k, v]) => `${k}: ${v}`).join('\n')].filter(Boolean).join('\n\n');
  const content: Adf[] = paragraphs(c.body);
  if (content.length) content.push({ type: 'rule' });
  for (const [k, v, link] of f) content.push({ type: 'paragraph', content: [text(`${k}: `, [{ type: 'strong' }]), text(v, link ? [{ type: 'link', attrs: { href: v } }] : undefined)] });
  return { type: 'doc', version: 1, content };
}
const commentBody = (s: string, d: Deploy): unknown => (d === 'Cloud' ? { type: 'doc', version: 1, content: paragraphs(s).length ? paragraphs(s) : [{ type: 'paragraph', content: [text(s || ' ')] }] } : s);
/** ADF → 글 (가져온 Jira 댓글) */
function adfText(n: unknown): string {
  if (typeof n === 'string') return n;
  if (!n || typeof n !== 'object') return '';
  const x = n as { type?: string; text?: string; content?: unknown[]; attrs?: { text?: string } };
  if (x.type === 'text') return x.text ?? '';
  if (x.type === 'hardBreak') return '\n';
  if (x.type === 'mention') return x.attrs?.text ?? '';
  const inner = (x.content ?? []).map(adfText);
  if (x.type === 'doc' || x.type === 'bulletList' || x.type === 'orderedList') return inner.join('\n');
  if (x.type === 'paragraph' || x.type === 'heading') return inner.join('');
  return inner.join('');
}
/** 그룹 이름 → 라벨 (Jira 라벨에는 빈칸이 없다) */
const slug = (s: string) => s.trim().replace(/\s+/g, '-');

/* ── 첨부 — 단 순간의 화면(고른 영역에 붉은 상자) · 녹화 · 붙인 그림 ───── */
interface Att {
  /** Comment 에서의 열쇠 — 캡처는 shot:<sha> */
  sha: string;
  name: string;
  blob: Blob;
}
/** 찍은 화면 위에 고른 영역 — 내보낸 문서와 같은 붉은 3px 상자, 바깥은 조금 어둡게 (shotbox.ts) */
async function boxedShot(shot: NonNullable<ExtComment['shot']>): Promise<Blob | null> {
  if (!isRef(shot)) return null;
  const b = await getBlob(shot.sha);
  if (!b) return null;
  if (!shot.box) return b.data;
  try {
    return await boxedPng(b.data, shot.box);
  } catch (e) {
    // 깨진 그림 — 상자 없이 받은 그대로 올린다
    warn('화면 캡처를 그림으로 읽지 못했다 — 고른 영역 상자 없이 그대로 올린다', shot.sha, b.type, b.data?.size, why(e));
    return b.data;
  }
}
const extOf = (type: string) => (type.split('/')[1] ?? 'bin').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'bin';
/** 그림 · 영상을 가진 것 — Comment, 또는 옮겨 넣은 Comment 의 답글 */
type Media = Pick<ExtComment, 'shot' | 'clips' | 'images'> & { id: string };
/** Jira 첨부 이름에 쓸 수 없는 글자(위키 문법 · 경로) → _ */
const fileSafe = (s: string) => s.replace(/[\\/:*?"<>|!{}[\]^#~]+/g, '_').trim() || 'file';
/** 올릴 것 — 아직 올리지 않은 것만 (skip 의 sha 는 뺀다). 하나가 깨지거나 읽히지 않아도 나머지는 올린다.
 *  missing — 저장소에 없는 파일 (다시 찾지 않게 부른 곳이 기억한다). prefix — 파일 이름 앞(답글 첨부가 이슈의 다른 첨부와 겹치지 않게).
 *  labels — 살펴본 것마다 이름(올리지 못한 것을 댓글에 적을 때) */
async function attachments(c: Media, skip: Set<string>, prefix = ''): Promise<{ list: Att[]; missing: string[]; labels: Map<string, string> }> {
  const list: Att[] = [];
  const missing: string[] = [];
  const labels = new Map<string, string>();
  const add = async (sha: string, kind: string, label: string, make: () => Promise<Att | null>) => {
    if (skip.has(sha)) return;
    labels.set(sha, prefix + label);
    try {
      const a = await make();
      if (a) list.push({ ...a, name: prefix + a.name });
      else {
        missing.push(sha);
        warn('첨부할 파일이 저장소에 없다 — 빼고 올린다', c.id, kind, sha);
      }
    } catch (e) {
      // 저장소를 읽다 막힘 — 이번만 빼고 다음에 다시
      warn('첨부할 파일을 읽지 못했다 — 이번에는 빼고 올린다', c.id, kind, sha, why(e));
    }
  };
  // 자리만 있고 파일이 없는 것({ error } — 찍기 · 녹화 실패)은 첨부가 아니다
  const shot = c.shot;
  if (isRef(shot))
    await add(`shot:${shot.sha}`, '화면 캡처', '화면캡처.png', async () => {
      const blob = await boxedShot(shot);
      return blob ? { sha: `shot:${shot.sha}`, name: blob.type === 'image/png' ? '화면캡처.png' : `화면캡처.${extOf(blob.type)}`, blob } : null;
    });
  for (const [i, clip] of (c.clips ?? []).entries()) {
    if (!isRef(clip)) continue;
    const name = `녹화-${i + 1}.${extOf(clip.type)}`;
    await add(clip.sha, '녹화', name, async () => {
      const b = await getBlob(clip.sha);
      return b ? { sha: clip.sha, name, blob: b.data } : null;
    });
  }
  for (const [i, img] of (c.images ?? []).entries()) {
    if (!isRef(img)) continue;
    const name = prefix ? fileSafe(img.name?.trim() || `그림-${i + 1}.${extOf(img.type)}`) : img.name?.trim() || `그림-${i + 1}.${extOf(img.type)}`;
    await add(img.sha, '그림', name, async () => {
      const b = await getBlob(img.sha);
      return b ? { sha: img.sha, name, blob: b.data } : null;
    });
  }
  return { list, missing, labels };
}
interface Uploaded {
  /** 올린 것 */
  done: string[];
  /** 너무 커서(413) 받지 않은 것 */
  big: string[];
  /** 올리지 못한 것 → 다시 해도 같은가(4xx) */
  bad: Record<string, boolean>;
  /** 사람이 읽는 이름 (너무 큼 · HTTP …) */
  failed: string[];
  /** 중간에 멈춘 이유(로그인 · 연결 · 이슈 없음 …) — 그 전까지 올린 것은 done 에 있다 */
  err?: unknown;
  /** 올린 것의 Jira 첨부 id (응답에서 읽은 것만) — 되돌리기가 지운다 */
  ids: Record<string, string>;
}
/** 하나씩 올린다 — 어느 것이 막혔는지 알게. 중간에 막혀도 그때까지 올린 것을 돌려준다(던지지 않는다) */
async function upload(base: string, d: Deploy, key: string, list: Att[]): Promise<Uploaded> {
  const res: Uploaded = { done: [], big: [], bad: {}, failed: [], ids: {} };
  for (const a of list) {
    let form: FormData;
    try {
      form = new FormData();
      form.append('file', a.blob, a.name);
    } catch (e) {
      warn('첨부를 만들지 못했다 — 다시 올리지 않는다', key, a.name, a.sha, why(e));
      res.bad[a.sha] = true;
      res.failed.push(`${a.name} (파일 오류)`);
      continue;
    }
    let r: Response;
    try {
      r = await call(base, `${api(d)}/issue/${enc(key)}/attachments`, { method: 'POST', form });
    } catch (e) {
      res.err = e;
      break;
    }
    if (r.ok) {
      res.done.push(a.sha);
      const got = (await r.json().catch((e: unknown) => void warn('첨부 응답을 읽지 못했다 — 첨부 id 없이 기억한다', key, a.name, why(e)))) as { id?: string | number }[] | undefined;
      const id = Array.isArray(got) ? got[0]?.id : undefined;
      if (id != null) res.ids[a.sha] = String(id);
    } else if (r.status === 413) {
      res.big.push(a.sha);
      res.failed.push(`${a.name} (너무 큼)`);
      warn('첨부가 너무 커서 Jira 가 받지 않는다 — 다시 올리지 않는다', key, a.name, a.blob.size);
    } else if (r.status === 401 || r.status === 404 || r.status === 429) {
      // 로그인 · 이슈 없음 · 너무 많은 요청 — 이 파일 탓이 아니다. 멈추고 부른 곳이 가린다
      res.err = await fail(r, '첨부').catch((e: unknown) => e);
      break;
    } else {
      const perm = r.status >= 400 && r.status < 500;
      res.bad[a.sha] = perm;
      res.failed.push(`${a.name} (HTTP ${r.status})`);
      warn(`첨부를 Jira 가 받지 않았다 — ${perm ? '다시 올리지 않는다' : `다음 동기화 때 다시 (${TRIES}번까지)`}`, key, a.name, a.sha, r.status);
    }
  }
  if (res.err) warn('첨부 올리기가 중간에 멈췄다 — 올린 것은 기억하고 나머지는 다음에', key, `올림 ${res.done.length}/${list.length}`, why(res.err));
  return res;
}
/** 올린 결과를 Comment 에 — 올린 것 · 너무 큰 것 · 실패 횟수 (missing 은 저장소에 없는 파일) */
const recordUpload = (j: ExtJira, up: Pick<Uploaded, 'done' | 'big' | 'bad'>, missing: string[] = []): ExtJira => {
  const fails = { ...(j.attFail ?? {}) };
  for (const s of up.done) delete fails[s];
  for (const [s, perm] of Object.entries(up.bad)) fails[s] = perm ? TRIES : Math.min(TRIES, (fails[s] ?? 0) + 1);
  for (const s of missing) fails[s] = TRIES;
  const att = [...new Set([...(j.att ?? []), ...up.done])];
  const big = [...new Set([...(j.big ?? []), ...up.big])];
  const { attFail: _f, big: _b, ...rest } = j;
  return { ...rest, att, ...(big.length ? { big } : {}), ...(Object.keys(fails).length ? { attFail: fails } : {}) };
};

/* ── Comment 고치기 — 다른 곳(패널 · 페이지)이 그 사이에 고쳤을 수 있으니 늘 다시 읽는다 ── */
async function patch(id: string, fn: (c: ExtComment) => ExtComment | null): Promise<ExtComment | null> {
  const c = await getComment(id);
  if (!c) return null;
  const next = fn(c);
  if (!next) return c;
  await putComment(next);
  changed(next.page);
  return next;
}
const patchJira = (id: string, fn: (j: ExtJira) => ExtJira) => patch(id, (c) => (c.jira ? { ...c, jira: fn({ ...c.jira }) } : null));

/* ── 막힌 이유 한 줄 — 사이트마다 (chrome.storage.session jiraErr) ── */
export async function setErr(site: string, e: unknown, base?: string): Promise<void> {
  const all = ((await chrome.storage.session.get('jiraErr')).jiraErr as Record<string, JiraErr> | undefined) ?? {};
  if (e == null) {
    if (!all[site]) return;
    delete all[site];
  } else {
    const je = e instanceof JiraError ? e : null;
    all[site] = { text: `Jira 동기화 실패 — ${(e as Error).message}`, ...(je?.login && base ? { login: originOfBase(base) } : {}) };
  }
  await chrome.storage.session.set({ jiraErr: all });
}

/* ── 이슈가 지워졌나 — Jira 는 익명 · 끝난 세션에도 404("없거나 볼 권한이 없습니다")를 준다. 로그인부터 본다 ── */
/** 로그인 확인 — 한 번만 묻는다 (동기화 한 번 · 열기 한 번). 로그인이 안 됐으면 '로그인 필요' 를 던진다(토큰이 있으면 토큰으로 바꾼다) */
const confirmer = (base: string, d: Deploy) => {
  let p: Promise<void> | null = null;
  return () => (p ??= myName(base, d).then(() => {}));
};
/** 이슈 하나 — 지워졌으면(로그인한 채 404) null */
async function getIssue(base: string, d: Deploy, key: string, fields: string, confirm: () => Promise<void>): Promise<RawIssue | null> {
  for (let n = 0; n < 2; n++) {
    const tokBefore = viaToken.has(base);
    const r = await call(base, `${api(d)}/issue/${enc(key)}?fields=${fields}`);
    if (r.ok) return json<RawIssue>(r, `이슈 ${key}`);
    if (r.status !== 404) return fail(r, `이슈 ${key}`);
    await confirm();
    if (tokBefore || !viaToken.has(base)) return null;
    // 쿠키 세션은 끝났고 토큰으로 로그인됐다 — 토큰으로 다시 본다
    warn('쿠키로는 이슈가 보이지 않아 개인 API 토큰으로 다시 본다', key, base);
  }
  return null;
}
/** 이 Comment 의 이슈 요청이 404 — 로그인한 채면 지워진 것: gone 을 남기고 더 넣지 않는다. 토큰으로 처음 들어갔으면 다음에 다시 */
async function goneOn404(id: string, base: string, confirm: () => Promise<void>, tokBefore: boolean, what: string): Promise<void> {
  await confirm();
  const key = (await getComment(id))?.jira?.key;
  if (!tokBefore && viaToken.has(base)) return warn(`${what} — 쿠키로는 이슈가 보이지 않아 토큰으로 바꿨다, 다음에 다시`, key, id);
  warn(`${what} — Jira 에 이슈가 없다(로그인한 채 404) — 더 넣지 않고 동기화에서 뺀다`, key, id);
  await patchJira(id, (j) => ({ ...j, gone: true }));
}
/** 동기화 밖(보낸 뒤 · 완료 · 고침 · 답글)에서 한 Comment 를 넣다 막혔다 — 사용자가 할 일(로그인 · 권한 · 연결)이면 한 줄, 아니면 남기기만 */
async function settle(id: string, site: string, base: string, e: unknown, what: string, tokBefore: boolean): Promise<void> {
  try {
    if (e instanceof JiraError && e.status === 404 && !siteWide(e)) {
      const d = await deployOf(base);
      return await goneOn404(id, base, confirmer(base, d), tokBefore, what);
    }
    if (siteWide(e)) throw e;
    warn(`${what} — 넣지 못했다, 다음 동기화 때 다시`, id, why(e));
  } catch (e2) {
    warn(`${what} — Jira 가 막혔다`, id, why(e2));
    if (e2 instanceof JiraError && (e2.login || e2.kind === 'site')) await setErr(site, e2, base);
  }
}

/* ── 보내기 ───────────────────────────────────────────────────────── */
async function mapFor(page: string): Promise<JiraMap | undefined> {
  return (await jiraStore()).maps.find((m) => m.site === originOf(page));
}
/** 이 Comment 가 든 그룹(또는 그 위 그룹)이 상위 이슈로 보내졌으면 그 이슈 */
async function parentFor(c: ExtComment): Promise<JiraGroupIssue | undefined> {
  if (!c.group) return undefined;
  const st = await jiraStore();
  const groups = (await settings()).groups;
  const seen = new Set<string>();
  for (let g = groups.find((x) => x.id === c.group); g && !seen.has(g.id); g = groups.find((x) => x.id === g!.parent)) {
    seen.add(g.id);
    const p = st.groups[g.id];
    if (p) return p;
  }
  return undefined;
}


/** Jira 가 라벨을 받지 않는 사이트 — 앞으로 라벨 없이 (설정 창의 라벨 칸도 숨는다) */
async function noLabels(site: string): Promise<void> {
  const st = await jiraStore();
  await setJiraStore({ maps: st.maps.map((m) => (m.site === site ? { ...m, hasLabels: false } : m)) });
}
/** 이슈 만들기 — Jira 가 라벨을 받지 않으면 라벨 없이, 상위 이슈 연결을 받지 않으면 연결 없이(대신 라벨로) 한 번 더 */
async function createIssue(map: JiraMap, d: Deploy, fields: Record<string, unknown>, labels: string[], parent?: string, fallbackLabels: string[] = []): Promise<{ key: string; parentDropped: boolean }> {
  const base = jiraBase(map.base);
  let useLabels = map.hasLabels !== false;
  const withLabels = (ls: string[]) => useLabels && ls.length > 0;
  const body = (ls: string[], p?: string) => ({ fields: { ...fields, ...(withLabels(ls) ? { labels: [...new Set(ls)] } : {}), ...(p ? { parent: { key: p } } : {}) } });
  const post = (ls: string[], p?: string) => call(base, `${api(d)}/issue`, { method: 'POST', json: body(ls, p) });
  const text400 = async (x: Response) =>
    x.status !== 400
      ? ''
      : x
          .clone()
          .text()
          .catch((e: unknown) => {
            warn('이슈 만들기 400 — 응답 본문을 읽지 못했다', base, why(e));
            return '';
          });
  /** 라벨을 받지 않으면(라벨 칸이 화면에 없다 · 모르는 칸) 라벨 없이 다시 */
  const labelsRejected = async (r: Response, ls: string[]): Promise<Response> => {
    const t = await text400(r);
    if (!withLabels(ls) || !/labels/i.test(t)) return r;
    warn('Jira 가 라벨을 받지 않는다 — 라벨 없이 다시 만들고, 이 사이트는 앞으로 라벨 없이', map.site, map.project, ls.join(','), t.slice(0, 300));
    useLabels = false;
    await noLabels(map.site);
    return post(ls, ls === labels ? parent : undefined);
  };
  let r = await labelsRejected(await post(labels, parent), labels);
  if (!r.ok && parent && r.status === 400) {
    const t = await text400(r);
    if (/parent|상위/i.test(t)) {
      warn('Jira 가 상위 이슈 연결을 받지 않는다 — 연결 없이 그룹 라벨로 다시', map.site, parent, t.slice(0, 300));
      const ls = [...labels, ...fallbackLabels];
      r = await labelsRejected(await post(ls), ls);
      const j = await json<{ key: string }>(r, '이슈 만들기');
      return { key: j.key, parentDropped: true };
    }
  }
  const j = await json<{ key: string }>(r, '이슈 만들기');
  return { key: j.key, parentDropped: false };
}

export interface SendResult {
  key: string;
  url: string;
  /** 올리지 못한 첨부 */
  failed: string[];
  /** 이미 보낸 Comment — 새 이슈를 만들지 않았다 */
  already?: boolean;
  parent?: string;
  parentDropped?: boolean;
}
const sending = new Set<string>();
/** Comment 하나 → 이슈 하나. 이미 보냈으면 만들지 않는다 */
async function sendOne(id: string, opts: { labels?: string[]; parent?: string; fallbackLabels?: string[] } = {}): Promise<SendResult> {
  if (sending.has(id)) throw new JiraError('보내는 중입니다');
  sending.add(id);
  try {
    // 그 Comment 의 동기화 · 고침 · 답글이 도는 중이면 끝난 뒤 (첨부 · 댓글이 두 번 가지 않게)
    return await locked(id, () => sendNow(id, opts));
  } finally {
    sending.delete(id);
  }
}
async function sendNow(id: string, opts: { labels?: string[]; parent?: string; fallbackLabels?: string[] }): Promise<SendResult> {
  const c = await getComment(id);
  if (!c) throw new JiraError('Comment 없음');
  if (c.jira) return { key: c.jira.key, url: c.jira.url, failed: [], already: true };
  const map = await mapFor(c.page);
  if (!mapReady(map)) throw new JiraError('이 사이트의 Jira 연결 없음');
  const base = jiraBase(map.base);
  await needPermission(base);
  const d = await deployOf(base);
  const s = await settings();
  const fields = { project: { key: map.project.trim() }, issuetype: { id: map.type }, summary: summaryOf(c), description: description(c, s.groups, s.sig, d) };
  const { key, parentDropped } = await createIssue(map, d, fields, [...map.labels, ...(opts.labels ?? [])], opts.parent, opts.fallbackLabels);
  const url = `${base}/browse/${key}`;
  // 만든 즉시 기억한다 — 첨부가 막혀도 같은 Comment 로 다시 만들지 않게
  const jira: ExtJira = { key, url, site: originOf(c.page), sentAt: new Date().toISOString(), att: [] };
  await patch(id, (x) => ({ ...x, jira }));
  // 첨부 — 막혀도 그때까지 올린 것을 기억한다(다음 동기화가 나머지만)
  const { list, missing } = await attachments(c, new Set());
  const up = await upload(base, d, key, list);
  await patchJira(id, (j) => recordUpload(j, up, missing));
  const failed = [...up.failed, ...(up.err ? [`첨부 — ${(up.err as Error).message}`] : [])];
  // 보내기 전에 단 답글도 댓글로
  await repliesNow(id, base, d).catch((e: unknown) => warn('보낸 뒤 답글을 댓글로 넣지 못했다 — 다음 동기화 때 다시', key, why(e)));
  await refreshStatus(id, base, d).catch((e: unknown) => warn('보낸 이슈의 상태를 읽지 못했다 — 다음 동기화 때', key, why(e)));
  return { key, url, failed, ...(opts.parent && !parentDropped ? { parent: opts.parent } : {}), ...(parentDropped ? { parentDropped } : {}) };
}

/** 카드의 ✈ — 그룹이 상위 이슈로 보내졌으면 그 아래로 */
export async function sendComment(id: string): Promise<SendResult> {
  const c = await getComment(id);
  const parent = c && !c.jira ? await parentFor(c) : undefined;
  return sendOne(id, parent ? { parent: parent.key } : {});
}

export interface GroupResult {
  sent: string[];
  skipped: number;
  parent?: { key: string; url: string };
  note?: string;
  failed: string[];
  errors: string[];
}
/** 그룹(안쪽 그룹 포함)의 아직 안 보낸 Comment 를 한 번에 — 라벨로, 또는 그룹 이름의 상위 이슈 아래로 */
export async function sendGroup(groupId: string, mode: 'label' | 'parent'): Promise<GroupResult> {
  const groups = (await settings()).groups;
  const g = groups.find((x) => x.id === groupId);
  if (!g) throw new JiraError('그룹 없음');
  const site = originOf(g.page);
  const map = await mapFor(site);
  if (!mapReady(map)) throw new JiraError('이 사이트의 Jira 연결 없음');
  const base = jiraBase(map.base);
  await needPermission(base);
  const d = await deployOf(base);
  const tree = subtree(g.id, groups);
  const all = (await commentsOfSite(site)).filter((c) => c.group && tree.has(c.group));
  const todo = all.filter((c) => !c.jira);
  const res: GroupResult = { sent: [], skipped: all.length - todo.length, failed: [], errors: [] };
  // 라벨 — 보낸 그룹부터 그 Comment 의 그룹까지 이름 (로그인-화면 · 로그인-화면-입력-칸)
  const labelOf = (c: ExtComment) => {
    const chain: string[] = [];
    const seen = new Set<string>();
    for (let x = groups.find((y) => y.id === c.group); x && !seen.has(x.id); x = groups.find((y) => y.id === x!.parent)) {
      seen.add(x.id);
      chain.unshift(x.name);
      if (x.id === g.id) break;
    }
    return slug(chain.join(' '));
  };
  let parent: JiraGroupIssue | undefined;
  let labels = mode === 'label';
  if (mode === 'parent') {
    parent = (await jiraStore()).groups[g.id];
    if (!parent) {
      const epic = d === 'Cloud' ? (await meta(base, map.project)).types.find((t) => t.level === 1) : undefined;
      if (!epic) {
        labels = true;
        res.note = d === 'Cloud' ? '이 프로젝트에 상위 이슈 유형이 없어 그룹을 라벨로 보냈습니다' : '이 Jira(서버 · 데이터 센터)는 상위 이슈 연결을 쓰지 않아 그룹을 라벨로 보냈습니다';
      } else {
        const fields = {
          project: { key: map.project.trim() },
          issuetype: { id: epic.id },
          summary: g.name.slice(0, 255),
          description: d === 'Cloud' ? { type: 'doc', version: 1, content: paragraphs(`테라리움 그룹 · ${groupPath(g.id, groups)}\n사이트: ${site}`) } : `테라리움 그룹 · ${groupPath(g.id, groups)}\n사이트: ${site}`,
        };
        const { key } = await createIssue(map, d, fields, [...map.labels]);
        parent = { key, url: `${base}/browse/${key}`, site, sentAt: new Date().toISOString() };
        const st = await jiraStore();
        await setJiraStore({ groups: { ...st.groups, [g.id]: parent } });
      }
    }
  }
  if (labels && map.hasLabels === false) res.note = '이 프로젝트에는 라벨 칸이 없어 라벨 없이 보냈습니다';
  for (const c of todo) {
    try {
      const r = await sendOne(c.id, labels ? { labels: [labelOf(c)] } : { parent: parent?.key, fallbackLabels: [labelOf(c)] });
      res.sent.push(r.key);
      res.failed.push(...r.failed);
      if (r.parentDropped) res.note = 'Jira 가 상위 이슈 연결을 받지 않아 그룹을 라벨로 보냈습니다';
    } catch (e) {
      warn('그룹 보내기 — 이 Comment 는 보내지 못했다', g.id, c.id, why(e));
      res.errors.push(`${summaryOf(c).slice(0, 30)} — ${(e as Error).message}`);
      if (e instanceof JiraError && e.login) break;
    }
  }
  if (parent) res.parent = { key: parent.key, url: parent.url };
  hooks.changed(g.page);
  return res;
}


/* ── 열기 — 이슈가 지워졌으면(로그인한 채 404) 알리고 보내기 전으로. 로그인이 안 됐으면 지우지 않고 그대로 연다 ── */
export async function openIssue(id: string): Promise<{ url: string; gone?: false; error?: string } | { gone: true; key: string }> {
  const c = await getComment(id);
  if (!c?.jira) throw new JiraError('보낸 이슈가 없습니다');
  const base = baseOfIssue(c.jira.url);
  const key = c.jira.key;
  try {
    await needPermission(base);
    const d = await deployOf(base);
    const issue = await getIssue(base, d, key, 'status', confirmer(base, d));
    if (!issue) {
      warn('열려던 이슈가 Jira 에 없다(로그인한 채 404) — 보내기 전으로 돌린다', key, id);
      await locked(id, () =>
        patch(id, (x) => {
          const { jira: _j, ...rest } = x;
          return { ...rest, history: [...x.history, { at: new Date().toISOString(), by: '', field: 'jira', from: key, to: undefined }] } as ExtComment;
        }),
      );
      return { gone: true, key };
    }
    await locked(id, () => applyStatus(id, issue));
  } catch (e) {
    // 그래도 연다 — 로그인이 필요하면 Jira 가 그 탭에서 묻는다
    warn('이슈를 열기 전에 Jira 에서 확인하지 못했다 — 그대로 연다', key, why(e));
    return { url: c.jira.url, error: (e as Error).message };
  }
  return { url: c.jira.url };
}
export async function openGroupIssue(groupId: string): Promise<{ url: string; error?: string } | { gone: true; key: string }> {
  const p = (await jiraStore()).groups[groupId];
  if (!p) throw new JiraError('상위 이슈가 없습니다');
  const base = baseOfIssue(p.url);
  try {
    await needPermission(base);
    const d = await deployOf(base);
    const issue = await getIssue(base, d, p.key, 'status', confirmer(base, d));
    if (!issue) {
      warn('그룹의 상위 이슈가 Jira 에 없다(로그인한 채 404) — 그룹 보내기로 돌린다', p.key, groupId);
      const st = await jiraStore();
      const groups = { ...st.groups };
      delete groups[groupId];
      await setJiraStore({ groups });
      return { gone: true, key: p.key };
    }
  } catch (e) {
    warn('상위 이슈를 열기 전에 Jira 에서 확인하지 못했다 — 그대로 연다', p.key, why(e));
    return { url: p.url, error: (e as Error).message };
  }
  return { url: p.url };
}

/* ── 상태 ─────────────────────────────────────────────────────────── */
interface RawIssue {
  key: string;
  fields: {
    status?: { name: string; statusCategory?: { key: string } };
    comment?: { comments: { id: string; author?: { displayName?: string; name?: string }; created: string; body: unknown }[] };
  };
}
/** 읽은 상태를 Comment 에 — 이슈가 보였으니 gone 도 걷는다 */
async function applyStatus(id: string, issue: RawIssue): Promise<void> {
  const st = issue.fields.status;
  await patchJira(id, (j) => {
    const { gone: _g, ...rest } = j;
    return st ? { ...rest, status: st.name, cat: st.statusCategory?.key } : rest;
  });
}
async function refreshStatus(id: string, base: string, d: Deploy): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira) return;
  const r = await call(base, `${api(d)}/issue/${enc(c.jira.key)}?fields=status`);
  await applyStatus(id, await json<RawIssue>(r, `이슈 ${c.jira.key}`));
}

/** 완료 ↔ 상태 — 완료면 상태 분류 done 으로, 풀면 new(없으면 indeterminate)로. 이름이 Done · 완료 / To Do · 해야 할 일 같은 것을 먼저 */
async function transition(base: string, d: Deploy, key: string, done: boolean): Promise<{ status: string; cat: string } | null> {
  const cur = await json<RawIssue>(await call(base, `${api(d)}/issue/${enc(key)}?fields=status`), `이슈 ${key}`);
  const now = cur.fields.status?.statusCategory?.key;
  if (done ? now === 'done' : now && now !== 'done') return null;
  type T = { id: string; name: string; to?: { name: string; statusCategory?: { key: string } } };
  const { transitions } = await json<{ transitions: T[] }>(await call(base, `${api(d)}/issue/${enc(key)}/transitions`), `이슈 ${key} 의 전환`);
  const cat = (t: T) => t.to?.statusCategory?.key ?? '';
  const like = done ? /^(done|완료|closed|resolved|해결)/i : /(to ?do|해야 할 일|open|열림|reopen|backlog|백로그)/i;
  const pool = done ? transitions.filter((t) => cat(t) === 'done') : [...transitions.filter((t) => cat(t) === 'new'), ...transitions.filter((t) => cat(t) === 'indeterminate')];
  const pick = pool.find((t) => like.test(t.name) || like.test(t.to?.name ?? '')) ?? pool[0];
  if (!pick) {
    const e = new JiraError(done ? `이슈 ${key} 를 완료로 바꿀 전환이 없습니다` : `이슈 ${key} 를 되돌릴 전환이 없습니다`, 0, false, 'perm');
    e.cat = now;
    warn('Jira 에 맞는 전환이 없다', key, done ? '완료로' : '되돌리기', `지금 ${now ?? '?'}`, transitions.map((t) => `${t.name}→${cat(t)}`).join(', ') || '(전환 없음)');
    throw e;
  }
  const r = await call(base, `${api(d)}/issue/${enc(key)}/transitions`, { method: 'POST', json: { transition: { id: pick.id } } });
  if (!r.ok)
    await fail(r, `이슈 ${key} 전환`).catch((e: unknown) => {
      if (e instanceof JiraError) e.cat = now;
      throw e;
    });
  return { status: pick.to?.name ?? pick.name, cat: cat(pick) };
}
/** 넣으려는 완료(wantDone)를 Jira 상태로 — 다시 해도 안 되면(전환 없음 · 필요한 칸 · 권한) 다시 넣지 않고 그때 상태를 doneHold 로 */
async function doneNow(id: string, base: string, d: Deploy): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira || c.jira.gone || c.jira.wantDone === undefined) return;
  const want = c.jira.wantDone;
  const key = c.jira.key;
  let t: { status: string; cat: string } | null;
  try {
    t = await transition(base, d, key, want);
  } catch (e) {
    if (!permanent(e)) throw e;
    const hold = (e as JiraError).cat ?? c.jira.cat ?? '';
    warn('완료를 Jira 상태로 넣을 수 없다 — 다시 넣지 않고, Jira 상태가 바뀔 때까지 로컬 완료를 그대로 둔다', key, want ? '완료' : '풀기', `Jira 상태 분류 ${hold || '?'}`, why(e));
    pushedAt.set(id, Date.now());
    await patchJira(id, (j) => {
      if (j.wantDone !== want) return j;
      const { wantDone: _w, ...rest } = j;
      return { ...rest, doneHold: hold };
    });
    return;
  }
  pushedAt.set(id, Date.now());
  await patchJira(id, (j) => {
    const { wantDone: _w, doneHold: _h, ...rest } = j;
    const next = t ? { ...rest, status: t.status, cat: t.cat } : rest;
    // 그 사이 다시 바꿨으면 새로 넣을 것을 남긴다
    return j.wantDone === want ? next : { ...next, wantDone: j.wantDone };
  });
}

/** 완료를 바꿨다 — Jira 상태도. 넣는 동안 · 막히면 wantDone 을 남겨 동기화가 Jira 상태로 덮지 않게 */
export async function pushDone(id: string): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira || c.jira.gone) return;
  const site = c.jira.site;
  const base = baseOfIssue(c.jira.url);
  const tokBefore = viaToken.has(base);
  try {
    await locked(id, async () => {
      const cur = await getComment(id);
      if (!cur?.jira || cur.jira.gone) return;
      const want = !!cur.done;
      await patchJira(id, (j) => {
        const { doneHold: _h, ...rest } = j;
        return { ...rest, wantDone: want };
      });
      await needPermission(base);
      await doneNow(id, base, await deployOf(base));
    });
    await setErr(site, null);
  } catch (e) {
    await settle(id, site, base, e, '완료 → Jira 상태', tokBefore);
  }
}

/** 제목 · 본문을 고쳤다 / 그림을 붙였다 — 이슈 제목 · 설명을 고치고 새 첨부를 올린다 */
export async function pushEdit(id: string): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira || c.jira.gone) return;
  const site = c.jira.site;
  const base = baseOfIssue(c.jira.url);
  const tokBefore = viaToken.has(base);
  try {
    await locked(id, async () => {
      await needPermission(base);
      await editNow(id, base, await deployOf(base));
    });
    await setErr(site, null);
  } catch (e) {
    await settle(id, site, base, e, '고침 → Jira 이슈', tokBefore);
  }
}
async function editNow(id: string, base: string, d: Deploy): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira || c.jira.gone) return;
  if (c.jira.dirty) {
    const s = await settings();
    const r = await call(base, `${api(d)}/issue/${enc(c.jira.key)}`, { method: 'PUT', json: { fields: { summary: summaryOf(c), description: description(c, s.groups, s.sig, d) } } });
    if (!r.ok) {
      const e = await fail(r, `이슈 ${c.jira.key} 고치기`).catch((x: unknown) => x);
      if (!permanent(e)) throw e;
      warn('Jira 가 이슈 고치기를 받지 않는다 — 다시 넣지 않는다', c.jira.key, why(e));
    }
    // 그 사이 또 고쳤으면 dirty 를 남긴다 — 그 고침이 다음 차례에 넣는다
    await patch(id, (x) => {
      if (!x.jira || x.updatedAt !== c.updatedAt) return null;
      const { dirty: _d, ...rest } = x.jira;
      return { ...x, jira: rest };
    });
  }
  await pushAttachments(id, base, d);
}
async function pushAttachments(id: string, base: string, d: Deploy): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira || c.jira.gone) return;
  // 이미 올린 것 · 너무 컸던 것 · 다시 올리지 않기로 한 것은 빼고 — 보낼 때 막힌 화면 캡처도 여기서 다시
  const skip = new Set([...(c.jira.att ?? []), ...(c.jira.big ?? []), ...Object.entries(c.jira.attFail ?? {}).filter(([, n]) => n >= TRIES).map(([s]) => s)]);
  const { list, missing } = await attachments(c, skip);
  if (!list.length && !missing.length) return;
  const up: Uploaded = list.length ? await upload(base, d, c.jira.key, list) : { done: [], big: [], bad: {}, failed: [], ids: {} };
  await patchJira(id, (j) => recordUpload(j, up, missing));
  if (up.err) throw up.err;
}

/** 그림 · 영상 · 제목이 있거나 다른 Comment 를 옮겨 넣은 답글 — 첨부를 이슈에 올리고 위키 문법 댓글(REST v2)로 넣는다 */
const rich = (r: Reply) => !!(r.shot || r.clips?.length || r.images?.length || r.title || r.from);
const hasMedia = (r: Reply) => !!(r.shot || r.clips?.length || r.images?.length);

/** Jira 댓글이 없는 답글을 댓글로 — Jira 가 받지 않는 답글(4xx)은 badReplies 에 남겨 다시 넣지 않는다 */
async function repliesNow(id: string, base: string, d: Deploy): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira || c.jira.gone) return;
  const bad = new Set(c.jira.badReplies ?? []);
  const todo = c.replies.filter((r) => !r.jira && (r.body.trim() || rich(r)) && !bad.has(r.id));
  for (const r of todo) {
    if (rich(r)) {
      await richReply(id, r, base, d);
      continue;
    }
    const resp = await call(base, `${api(d)}/issue/${enc(c.jira.key)}/comment`, { method: 'POST', json: { body: commentBody(r.body, d) } });
    if (!(await posted(id, c.jira.key, r, resp))) continue;
  }
}
/** 댓글 POST 의 결과 — 받았으면 그 댓글 id 를 답글에. 다시 해도 같은 실패(4xx)면 badReplies 에 두고 false, 다시 해 볼 실패는 던진다 */
async function posted(id: string, key: string, r: Reply, resp: Response): Promise<boolean> {
  if (!resp.ok) {
    const e = await fail(resp, '댓글').catch((x: unknown) => x);
    if (!permanent(e)) throw e;
    warn('Jira 가 답글을 댓글로 받지 않는다 — 다시 넣지 않는다', key, r.id, why(e));
    await patchJira(id, (j) => ({ ...j, badReplies: [...new Set([...(j.badReplies ?? []), r.id])] }));
    return false;
  }
  const res = await json<{ id: string }>(resp, '댓글');
  await patch(id, (x) => ({ ...x, replies: x.replies.map((y) => (y.id === r.id ? { ...y, jira: String(res.id) } : y)) }));
  return true;
}

/* ── 그림 · 영상이 든 답글 → Jira ─────────────────────────────────────
 * Jira 댓글 자체에는 파일을 붙일 수 없다. 그래서 그 답글의 그림 · 영상을 먼저 이슈의 첨부로 올리고(이름 앞에 답글 id — 이슈의 다른 첨부와 겹치지 않게),
 * 댓글은 REST v2(위키 문법)로 넣어 그 첨부를 가리킨다 — Cloud · 데이터 센터 모두 v2 댓글 본문은 위키 문법 글이다.
 *   그림 · 캡처  !이름|thumbnail!  — 댓글 안에 작은 그림으로 보이고 누르면 크게
 *   영상        [^이름]           — 첨부 링크 (위키의 !영상! 넣기는 Jira 가 "Unable to embed resource" 로 그리지 못한다 — JRACLOUD-65818)
 * Cloud 의 v3(ADF) 댓글은 첨부를 media 노드로 넣으려면 공개 API 로 얻을 수 없는 Media 파일 id 가 있어야 해 쓰지 않는다.
 * 올린 것은 replyMedia[답글 id] 에 기억해 다시 올리지 않는다. 너무 큰 것(413) · 받지 않는 것(4xx) · 저장소에 없는 것은 올리지 않고 댓글에 이름을 적는다.
 * 다시 해 볼 실패(5xx)는 댓글을 미루고 다음 동기화 때 그것만 다시 — TRIES 번이 넘으면 올리지 않은 것으로 적고 댓글을 넣는다 */
async function richReply(id: string, r: Reply, base: string, d: Deploy): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira) return;
  const key = c.jira.key;
  const prior: ReplyMedia = c.jira.replyMedia?.[r.id] ?? { up: [], skip: [] };
  const rec: ReplyMedia = { up: [...prior.up], skip: [...prior.skip], ...(prior.tries ? { tries: prior.tries } : {}) };
  const save = () => patchJira(id, (j) => ({ ...j, replyMedia: { ...(j.replyMedia ?? {}), [r.id]: rec } }));
  if (hasMedia(r)) {
    const seen = new Set([...rec.up, ...rec.skip].map((x) => x.sha));
    const { list, missing, labels } = await attachments({ id: r.id, shot: r.shot, clips: r.clips, images: r.images }, seen, `r${r.id.replace(/-/g, '').slice(0, 8)}-`);
    const names = new Map(list.map((a) => [a.sha, a.name]));
    const nameOf = (sha: string) => names.get(sha) ?? labels.get(sha) ?? sha.slice(0, 12);
    const up: Uploaded = list.length ? await upload(base, d, key, list) : { done: [], big: [], bad: {}, failed: [], ids: {} };
    for (const sha of up.done) rec.up.push({ sha, name: nameOf(sha), ...(up.ids[sha] ? { id: up.ids[sha] } : {}) });
    for (const sha of up.big) rec.skip.push({ sha, name: nameOf(sha), why: '너무 큼' });
    for (const sha of missing) rec.skip.push({ sha, name: nameOf(sha), why: '저장소에 없음' });
    const retry: string[] = [];
    for (const [sha, perm] of Object.entries(up.bad)) {
      if (perm) rec.skip.push({ sha, name: nameOf(sha), why: 'Jira 가 받지 않음' });
      else retry.push(sha);
    }
    if (up.err) {
      await save();
      throw up.err;
    }
    if (retry.length) {
      rec.tries = (rec.tries ?? 0) + 1;
      if (rec.tries < TRIES) {
        warn('답글 첨부 일부를 Jira 가 받지 않았다 — 댓글은 다음 동기화 때 (그것만 다시 올린다)', key, r.id, `${rec.tries}/${TRIES}`, retry.map(nameOf).join(', '));
        return void (await save());
      }
      warn(`답글 첨부를 ${TRIES}번 올리지 못했다 — 올리지 않은 것으로 적고 댓글을 넣는다`, key, r.id, retry.map(nameOf).join(', '));
      for (const sha of retry) rec.skip.push({ sha, name: nameOf(sha), why: 'Jira 가 받지 않음' });
    }
    if (rec.skip.length > prior.skip.length) warn('답글 첨부 중 올리지 않은 것 — 댓글에 이름을 적는다', key, r.id, rec.skip.map((x) => `${x.name}(${x.why})`).join(', '));
    await save();
  }
  const resp = await call(base, `/rest/api/2/issue/${enc(key)}/comment`, { method: 'POST', json: { body: wikiReply(r, rec) } });
  await posted(id, key, r, resp);
}
/** 위키 문법의 특별한 글자를 글자 그대로 — 본문이 링크 · 그림 · 매크로로 바뀌지 않게 */
const wikiText = (s: string) => s.replace(/([\\{}[\]!|])/g, '\\$1');
/** 그림 · 영상이 든 답글의 Jira 댓글 (REST v2 위키 문법) */
export function wikiReply(r: Pick<Reply, 'title' | 'body' | 'from' | 'shot' | 'images' | 'clips'>, rec: ReplyMedia): string {
  const out: string[] = [];
  if (r.title?.trim()) out.push(`*${wikiText(r.title.trim())}*`);
  if (r.body.trim()) out.push(wikiText(r.body.trim()));
  const video = (n: string) => /\.(webm|mp4|mov|mkv|ogv)$/i.test(n);
  const pics = rec.up.filter((x) => !video(x.name)).map((x) => `!${x.name}|thumbnail!`);
  const clips = rec.up.filter((x) => video(x.name)).map((x) => `[^${x.name}]`);
  if (pics.length) out.push(pics.join(' '));
  if (clips.length) out.push(clips.join('\n'));
  if (r.from?.jira) out.push(`원래 Jira 이슈: [${r.from.jira.key}|${r.from.jira.url}]`);
  if (rec.skip.length) out.push(`첨부하지 않은 파일: ${rec.skip.map((x) => `${wikiText(x.name)} (${x.why})`).join(', ')}`);
  return out.join('\n\n') || ' ';
}

/** 답글 — 저장하고, 보낸 Comment 면 Jira 댓글로 */
export async function addReply(id: string, body: string, author: string): Promise<ExtComment | null> {
  const text0 = body.trim();
  if (!text0) return getComment(id).then((c) => c ?? null);
  const reply: Reply = { id: crypto.randomUUID(), author: author.trim(), at: new Date().toISOString(), body: text0 };
  const next = await patch(id, (c) => ({ ...c, replies: [...c.replies, reply] }));
  if (next) pushReplies(next, '답글 → Jira 댓글');
  return next;
}

/** 보낸 Comment 의 답글을 지금 Jira 에 — 기다리지 않는다. 막히면 다음 동기화 때 다시 (원인은 settle 이 남긴다) */
function pushReplies(c: ExtComment, what: string): void {
  if (!c.jira || c.jira.gone) return;
  const site = c.jira.site;
  const base = baseOfIssue(c.jira.url);
  const tokBefore = viaToken.has(base);
  void (async () => {
    try {
      await locked(c.id, async () => {
        await needPermission(base);
        await repliesNow(c.id, base, await deployOf(base));
      });
      await setErr(site, null);
    } catch (e) {
      await settle(c.id, site, base, e, what, tokBefore);
    }
  })();
}

/* ── 답글로 넣기 — Comment 하나를 다른 Comment 의 답글로 ──────────────────
 * 옮긴 Comment 는 지우지 않고 moved 표시만 한다(db.ts 가 목록 · 마커 · 동기화 · 내보내기에서 뺀다) — 번호 자리를 지키고, 되돌리면 그대로 돌아온다.
 * 그 Comment 의 Jira 이슈는 건드리지 않는다(동기화에서도 빠진다) — 답글의 from 에 키 · 주소를 두어 댓글에 적는다.
 * 그 Comment 에 달렸던 답글도 따라간다(바로 뒤에, 같은 id) */
export type MoveResult = { ok: true; reply: string; target: ExtComment; moved: ExtComment } | { error: string };
export async function moveToReply(id: string, targetId: string, sig: string): Promise<MoveResult> {
  if (id === targetId) return { error: '같은 Comment 입니다' };
  const src = await getComment(id);
  const tgt = await getComment(targetId);
  if (!src || src.moved) return { error: '옮길 Comment 가 없습니다' };
  if (!tgt || tgt.moved) return { error: '넣을 Comment 가 없습니다' };
  if (!sameSite(src.page, tgt.page)) return { error: '다른 사이트의 Comment 입니다' };
  const clips = (src.clips ?? []).filter(isRef);
  const images = (src.images ?? []).filter(isRef);
  const reply: Reply = {
    id: crypto.randomUUID(),
    author: src.author?.trim() || sig.trim(),
    at: src.createdAt,
    body: src.body,
    ...(src.title?.trim() ? { title: src.title.trim() } : {}),
    ...(isRef(src.shot) ? { shot: src.shot } : {}),
    ...(clips.length ? { clips } : {}),
    ...(images.length ? { images } : {}),
    from: { id: src.id, ...(src.jira ? { jira: { key: src.jira.key, url: src.jira.url } } : {}) },
  };
  const carried = src.replies.filter((r) => r.body.trim() || rich(r));
  // 넣을 Comment 의 Jira 일(보내기 · 동기화 · 답글)과 겹치지 않게
  const target = await locked(targetId, () => patch(targetId, (c) => ({ ...c, replies: [...c.replies, reply, ...carried.filter((r) => !c.replies.some((y) => y.id === r.id))] })));
  if (!target) return { error: '넣을 Comment 가 없습니다' };
  const at = new Date().toISOString();
  const moved = await locked(id, () => patch(id, (c) => ({ ...c, moved: { to: targetId, reply: reply.id, at, ...(carried.length ? { carried: carried.map((r) => r.id) } : {}) } })));
  if (!moved?.moved) {
    warn('답글로 넣기 — 넣은 뒤 옮긴 Comment 에 표시하지 못했다(그 사이 지워졌다)', id, targetId, reply.id);
    return { error: '옮길 Comment 가 없습니다' };
  }
  if (target.jira && !target.jira.gone) pushReplies(target, '답글로 넣기 → Jira 댓글 · 첨부');
  return { ok: true, reply: reply.id, target, moved };
}

/** 답글로 넣기를 되돌린다 — 넣은 답글(과 따라간 답글)을 걷고 옮긴 Comment 를 그대로 돌려놓는다.
 *  Jira 에 이미 넣었으면 그 댓글과 올린 첨부를 지운다(못 지우면 남기고, 그 댓글을 다시 답글로 가져오지 않게 dropped 에 둔다) */
export async function unmoveReply(id: string): Promise<'ok' | 'gone'> {
  const src = await getComment(id);
  if (!src?.moved) return 'gone';
  const { to, reply } = src.moved;
  const ids = new Set([reply, ...(src.moved.carried ?? [])]);
  let removed: Reply[] = [];
  let media: ReplyMedia | undefined;
  const target = await locked(to, () =>
    patch(to, (c) => {
      removed = c.replies.filter((r) => ids.has(r.id));
      if (!removed.length) return null;
      const next: ExtComment = { ...c, replies: c.replies.filter((r) => !ids.has(r.id)) };
      if (c.jira) {
        media = c.jira.replyMedia?.[reply];
        const { [reply]: _m, ...rest } = c.jira.replyMedia ?? {};
        const posted = removed.map((r) => r.jira).filter((x): x is string => !!x);
        const { replyMedia: _rm, ...j } = c.jira;
        next.jira = { ...j, ...(Object.keys(rest).length ? { replyMedia: rest } : {}), ...(posted.length ? { dropped: [...new Set([...(c.jira.dropped ?? []), ...posted])] } : {}) };
      }
      return next;
    }),
  );
  if (!target) warn('답글로 넣기 되돌리기 — 넣었던 Comment 가 없다(지워졌다). 옮긴 Comment 만 돌려놓는다', id, to);
  else if (!removed.length) warn('답글로 넣기 되돌리기 — 넣었던 답글이 이미 없다. 옮긴 Comment 만 돌려놓는다', id, to, reply);
  await locked(id, () =>
    patch(id, (c) => {
      const { moved: _m, ...rest } = c;
      return rest as ExtComment;
    }),
  );
  if (target?.jira && (removed.some((r) => r.jira) || media?.up.some((x) => x.id))) void unpost(target, removed, media);
  return 'ok';
}
/** 되돌린 답글의 Jira 댓글 · 첨부를 지운다 — 못 지운 것은 남기고 원인을 남긴다 */
async function unpost(c: ExtComment, removed: Reply[], media: ReplyMedia | undefined): Promise<void> {
  const key = c.jira!.key;
  const base = baseOfIssue(c.jira!.url);
  try {
    await needPermission(base);
    const d = await deployOf(base);
    for (const r of removed) {
      if (!r.jira) continue;
      const resp = await call(base, `${api(d)}/issue/${enc(key)}/comment/${enc(r.jira)}`, { method: 'DELETE' });
      if (!resp.ok && resp.status !== 404) warn('되돌린 답글의 Jira 댓글을 지우지 못했다 — Jira 에 남는다(다시 답글로 가져오지는 않는다)', key, r.jira, resp.status);
    }
    for (const a of media?.up ?? []) {
      if (!a.id) {
        warn('되돌린 답글의 Jira 첨부 — 첨부 id 를 몰라 지우지 못했다', key, a.name);
        continue;
      }
      const resp = await call(base, `${api(d)}/attachment/${enc(a.id)}`, { method: 'DELETE' });
      if (!resp.ok && resp.status !== 404) warn('되돌린 답글의 Jira 첨부를 지우지 못했다 — Jira 에 남는다', key, a.name, a.id, resp.status);
    }
  } catch (e) {
    warn('되돌린 답글의 Jira 댓글 · 첨부를 지우지 못했다 — Jira 에 남는다', key, why(e));
  }
}

/* ── 동기화 — 패널이 보일 때 그 사이트의 보낸 이슈를 JQL 로 (50개씩) ── */
const CHUNK = 50;
/** 키들의 이슈 — 지워진 키(gone)는 따로. 찾기가 400(지워진 · 볼 수 없는 키)이면 오류에 나온 키만 하나씩 보고 나머지를 다시 찾는다 */
async function search(base: string, d: Deploy, keys: string[], confirm: () => Promise<void>): Promise<{ issues: Map<string, RawIssue>; gone: string[] }> {
  const out = new Map<string, RawIssue>();
  const gone: string[] = [];
  const one = async (k: string) => {
    try {
      const i = await getIssue(base, d, k, 'status,comment', confirm);
      if (i) out.set(k, i);
      else gone.push(k);
    } catch (e) {
      if (siteWide(e)) throw e;
      warn('동기화 — 이슈를 읽지 못했다, 이번에는 건너뛴다', k, why(e));
    }
  };
  for (let at = 0; at < keys.length; at += CHUNK) {
    let left = keys.slice(at, at + CHUNK);
    while (left.length) {
      const q = `?jql=${enc(`key in (${left.join(',')})`)}&fields=status,comment&maxResults=${left.length}`;
      let r = await call(base, d === 'Cloud' ? `${api(d)}/search/jql${q}` : `${api(d)}/search${q}`);
      if (d === 'Cloud' && r.status === 404) r = await call(base, `${api(d)}/search${q}`);
      if (r.ok) {
        for (const i of (await json<{ issues?: RawIssue[] }>(r, '이슈 찾기')).issues ?? []) out.set(i.key, i);
        const rest = left.filter((k) => !out.has(k));
        // Jira 가 maxResults 를 줄였다 — 나머지를 다시
        if (rest.length && rest.length < left.length) {
          left = rest;
          continue;
        }
        if (rest.length) {
          warn('동기화 — 찾기에 나오지 않은 이슈를 하나씩 본다', rest.join(','));
          for (const k of rest) await one(k);
        }
        break;
      }
      if (r.status !== 400) await fail(r, '이슈 찾기');
      // 지워진 · 볼 수 없는 키가 섞이면 JQL 이 통째로 막힌다 — 오류에 나온 키만 하나씩 (못 알아보면 모두)
      const t = await r.text().catch((e: unknown) => {
        warn('이슈 찾기 400 — 응답 본문을 읽지 못했다', base, why(e));
        return '';
      });
      const named = left.filter((k) => t.includes(`'${k}'`) || t.includes(`"${k}"`));
      const check = named.length ? named : left;
      warn('동기화 — 찾기가 400 이라 이 키들을 하나씩 본다', check.join(','), t.slice(0, 300));
      for (const k of check) await one(k);
      left = left.filter((k) => !check.includes(k));
    }
  }
  return { issues: out, gone };
}

export async function sync(site: string): Promise<{ ok: true; changed: number } | { error: string; login?: string }> {
  const sent = (await commentsOfSite(site)).filter((c) => c.jira && !c.jira.gone);
  if (!sent.length) {
    await setErr(site, null);
    return { ok: true, changed: 0 };
  }
  const byBase = new Map<string, ExtComment[]>();
  for (const c of sent) {
    const b = baseOfIssue(c.jira!.url);
    byBase.set(b, [...(byBase.get(b) ?? []), c]);
  }
  let changedN = 0;
  return quietly(async () => {
    for (const [base, list] of byBase) {
      try {
        await needPermission(base);
        const d = await deployOf(base);
        const confirm = confirmer(base, d);
        const goneIds = new Set<string>();
        // 못 넣은 것부터 다시 — 완료 · 고침 · 답글 · 첨부. 한 Comment 가 막혀도 나머지는 한다
        for (const c of list) {
          const tokBefore = viaToken.has(base);
          try {
            await locked(c.id, async () => {
              await doneNow(c.id, base, d);
              await editNow(c.id, base, d);
              await repliesNow(c.id, base, d);
            });
          } catch (e) {
            if (siteWide(e)) throw e;
            if (e instanceof JiraError && e.status === 404) {
              await goneOn404(c.id, base, confirm, tokBefore, '동기화');
              if ((await getComment(c.id))?.jira?.gone) goneIds.add(c.id);
            } else warn('동기화 — 이 Comment 는 넣지 못해 건너뛴다(다음에 다시)', c.jira!.key, c.id, why(e));
          }
        }
        const live = list.filter((c) => !goneIds.has(c.id));
        let who = (await jiraStore()).who[base] || '';
        if (!who)
          who = await myName(base, d).catch((e: unknown) => {
            if (siteWide(e)) throw e;
            warn('동기화 — Jira 이름을 읽지 못해 기록에 "Jira" 로 남긴다', base, why(e));
            return '';
          });
        who ||= 'Jira';
        // 이 때 뒤에 로컬에서 바꾼 완료 · 넣은 상태는 찾기 결과(그 전 모습)로 덮지 않는다
        const started = Date.now();
        const { issues, gone } = await search(base, d, live.map((c) => c.jira!.key), confirm);
        for (const k of gone) {
          const c = live.find((x) => x.jira!.key === k);
          if (!c) continue;
          warn('동기화 — Jira 에 이슈가 없다(로그인한 채 404) — 더 넣지 않고 동기화에서 뺀다', k, c.id);
          await locked(c.id, () => patchJira(c.id, (j) => ({ ...j, gone: true })));
        }
        for (const c0 of live) {
          const issue = issues.get(c0.jira!.key);
          if (!issue) continue;
          try {
            await locked(c0.id, () => pull(c0.id, issue, who, started).then((n) => void (changedN += n)));
          } catch (e) {
            warn('동기화 — 이 Comment 에 Jira 상태 · 댓글을 넣지 못했다', c0.jira!.key, c0.id, why(e));
          }
        }
        await setErr(site, null);
      } catch (e) {
        warn('Jira 동기화 실패', site, base, why(e));
        await setErr(site, e, base);
        return { error: `Jira 동기화 실패 — ${(e as Error).message}`, ...(e instanceof JiraError && e.login ? { login: originOfBase(base) } : {}) };
      }
    }
    return { ok: true as const, changed: changedN };
  });
}
/** 찾은 이슈 → Comment (상태 · 완료 · 댓글). 바뀌었으면 1 */
async function pull(id: string, issue: RawIssue, who: string, started: number): Promise<number> {
  let n = 0;
  await patch(id, (c) => {
    if (!c.jira || c.jira.gone) return null;
    let dirty = false;
    const next: ExtComment = { ...c, jira: { ...c.jira }, history: [...c.history], replies: [...c.replies] };
    const j = next.jira!;
    const st = issue.fields.status;
    // 찾은 뒤에 로컬에서 바꿨다 — 그 상태 · 완료는 다음 동기화 때
    const fresh = Date.parse(c.updatedAt) >= started || (pushedAt.get(id) ?? 0) >= started;
    if (st && !fresh && (j.status !== st.name || j.cat !== st.statusCategory?.key)) {
      j.status = st.name;
      j.cat = st.statusCategory?.key;
      dirty = true;
    }
    // 완료 — 넣으려는 것이 없을 때만 Jira 를 따른다. 넣을 수 없었던 완료(doneHold)는 Jira 상태가 바뀔 때까지 그대로
    if (st?.statusCategory && !fresh && j.wantDone === undefined) {
      const cat = st.statusCategory.key;
      let follow = true;
      if (j.doneHold !== undefined) {
        if (cat === j.doneHold) follow = false;
        else {
          delete j.doneHold;
          dirty = true;
        }
      }
      const done = cat === 'done';
      if (follow && done !== !!next.done) {
        const at = new Date().toISOString();
        const to = done ? { by: who, at } : undefined;
        next.history.push({ at, by: who, field: 'done', from: next.done, to });
        if (to) next.done = to;
        else delete next.done;
        next.updatedAt = at;
        dirty = true;
      }
    }
    // 댓글 → 답글 (Jira 댓글 id 로 한 번만)
    // 되돌리기로 걷은 답글의 댓글(dropped)은 다시 가져오지 않는다
    const have = new Set([...next.replies.map((r) => r.jira).filter(Boolean), ...(j.dropped ?? [])]);
    for (const jc of issue.fields.comment?.comments ?? []) {
      if (have.has(String(jc.id))) continue;
      next.replies.push({ id: crypto.randomUUID(), author: jc.author?.displayName || jc.author?.name || 'Jira', at: new Date(jc.created).toISOString(), body: adfText(jc.body).trim(), jira: String(jc.id) });
      dirty = true;
    }
    if (dirty) n = 1;
    return dirty ? next : null;
  });
  return n;
}

/** 그 사이트의 Jira 주소 */
export const baseForSite = async (site: string): Promise<string | undefined> => (await jiraStore()).maps.find((m) => m.site === site)?.base;

/** 패널에 돌려줄 오류 */
export const asError = (e: unknown, base?: string) => ({ error: (e as Error).message, ...(e instanceof JiraError && e.login && base ? { login: originOfBase(jiraBase(base) || base) } : {}) });

/** 테스트 — 지금 모든 보낸 Comment */
export const sentComments = async () => (await allComments()).filter((c) => c.jira);
