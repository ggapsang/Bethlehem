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
 * 실패는 Comment 를 막지 않는다 — 고친 것 · 완료 · 답글은 표시를 남겨 다음 동기화 때 다시 넣는다. 막힌 이유는 패널에 한 줄(jiraErr). */
import type { Reply } from '@core';
import { allComments, commentsOfSite, getBlob, getComment, putComment } from './db';
import { isRef, groupPath, jiraBase, jiraStore, jiraTokens, mapReady, originOf, setJiraStore, settings, subtree, type ExtComment, type ExtJira, type Group, type JiraErr, type JiraGroupIssue, type JiraMap } from './shared';

type Deploy = 'Cloud' | 'Server';

export class JiraError extends Error {
  constructor(
    message: string,
    public status = 0,
    /** 로그인이 필요하다 — 패널이 "Jira Login" 을 보인다 */
    public login = false,
  ) {
    super(message);
  }
}

/** 바뀐 Comment 를 알린다 — background 가 패널 · 탭에 방송한다 */
export const hooks = { changed: (_page: string) => {} };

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
  const ok = await chrome.permissions.contains({ origins: [`${originOfBase(base)}/*`] }).catch(() => false);
  if (!ok) throw new JiraError('이 Jira 주소에 접근 권한이 없습니다 — 설정에서 연결 확인을 누릅니다');
}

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
  method?: 'GET' | 'POST' | 'PUT';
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
      throw new JiraError(`Jira 에 연결하지 못했습니다 — ${e.message}`);
    });
  };
  let token = !!tok && viaToken.has(base);
  let r = await go(token);
  if (r.status === 401 && !token && tok?.token) {
    token = true;
    r = await go(true);
  }
  const xsrf = async (x: Response) => x.status === 403 && method !== 'GET' && /XSRF/i.test(await x.clone().text().catch(() => ''));
  if (await xsrf(r)) {
    await fixOrigin(base);
    r = await go(token);
    if (await xsrf(r)) throw new JiraError('Jira 가 확장에서 온 요청을 막았습니다 (XSRF) — 설정에서 개인 API 토큰을 넣습니다', 403);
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
  return (await r.json()) as T;
}

async function deployOf(base: string): Promise<Deploy> {
  const st = await jiraStore();
  if (st.deploy[base]) return st.deploy[base];
  const r = await call(base, '/rest/api/2/serverInfo');
  if (!r.ok) {
    if (r.status === 404) throw new JiraError('이 주소에 Jira 가 없습니다 (serverInfo 없음)', 404);
    // 익명으로 serverInfo 를 막은 곳 — 호스트로 짐작하고 기억하지 않는다
    return /\.atlassian\.net$/i.test(new URL(base).hostname) ? 'Cloud' : 'Server';
  }
  const d: Deploy = ((await r.json()) as { deploymentType?: string }).deploymentType === 'Cloud' ? 'Cloud' : 'Server';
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
    const j = (await r.json()) as { issueTypes?: RawType[]; values?: RawType[] };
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
      const j = (await f.json()) as { fields?: { fieldId?: string; key?: string }[]; values?: { fieldId?: string; key?: string }[] };
      const list = j.fields ?? j.values ?? [];
      hasLabels = list.some((x) => (x.fieldId ?? x.key) === 'labels');
    }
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
/** 찍은 화면 위에 고른 영역 — 내보낸 문서와 같은 붉은 3px 상자, 바깥은 조금 어둡게 */
async function boxedShot(shot: NonNullable<ExtComment['shot']>): Promise<Blob | null> {
  if (!isRef(shot)) return null;
  const b = await getBlob(shot.sha);
  if (!b) return null;
  if (!shot.box) return b.data;
  const bmp = await createImageBitmap(b.data);
  const cv = new OffscreenCanvas(bmp.width, bmp.height);
  const g = cv.getContext('2d')!;
  g.drawImage(bmp, 0, 0);
  const W = bmp.width;
  const H = bmp.height;
  bmp.close();
  const x = shot.box.x * W;
  const y = shot.box.y * H;
  const w = shot.box.w * W;
  const h = shot.box.h * H;
  g.fillStyle = 'rgba(0,0,0,0.18)';
  g.fillRect(0, 0, W, Math.max(0, y));
  g.fillRect(0, y + h, W, Math.max(0, H - y - h));
  g.fillRect(0, y, Math.max(0, x), h);
  g.fillRect(x + w, y, Math.max(0, W - x - w), h);
  const lw = Math.max(3, Math.round(W / 640));
  g.strokeStyle = '#dc2626';
  g.lineWidth = lw;
  g.strokeRect(x - lw / 2, y - lw / 2, w + lw, h + lw);
  return cv.convertToBlob({ type: 'image/png' });
}
const extOf = (type: string) => (type.split('/')[1] ?? 'bin').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'bin';
/** 올릴 것 — 아직 올리지 않은 것만 (skip 의 sha 는 뺀다) */
async function attachments(c: ExtComment, skip: Set<string>): Promise<Att[]> {
  const out: Att[] = [];
  if (c.shot && !skip.has(`shot:${c.shot.sha}`)) {
    const blob = await boxedShot(c.shot);
    if (blob) out.push({ sha: `shot:${c.shot.sha}`, name: blob.type === 'image/png' ? '화면캡처.png' : `화면캡처.${extOf(blob.type)}`, blob });
  }
  for (const [i, clip] of (c.clips ?? []).entries()) {
    if (skip.has(clip.sha)) continue;
    const b = await getBlob(clip.sha);
    if (b) out.push({ sha: clip.sha, name: `녹화-${i + 1}.${extOf(clip.type)}`, blob: b.data });
  }
  for (const [i, img] of (c.images ?? []).entries()) {
    if (skip.has(img.sha)) continue;
    const b = await getBlob(img.sha);
    if (b) out.push({ sha: img.sha, name: img.name?.trim() || `그림-${i + 1}.${extOf(img.type)}`, blob: b.data });
  }
  return out;
}
/** 하나씩 올린다 — 어느 것이 막혔는지 알게. 너무 크면(413) 그 이름을 돌려주고 이슈는 그대로 둔다 */
async function upload(base: string, d: Deploy, key: string, list: Att[]): Promise<{ done: string[]; big: string[]; failed: string[] }> {
  const res = { done: [] as string[], big: [] as string[], failed: [] as string[] };
  for (const a of list) {
    const form = new FormData();
    form.append('file', a.blob, a.name);
    const r = await call(base, `${api(d)}/issue/${enc(key)}/attachments`, { method: 'POST', form });
    if (r.ok) res.done.push(a.sha);
    else if (r.status === 413) {
      res.big.push(a.sha);
      res.failed.push(`${a.name} (너무 큼)`);
    } else if (r.status === 401) await fail(r, '첨부');
    else res.failed.push(`${a.name} (HTTP ${r.status})`);
  }
  return res;
}

/* ── Comment 고치기 — 다른 곳(패널 · 페이지)이 그 사이에 고쳤을 수 있으니 늘 다시 읽는다 ── */
async function patch(id: string, fn: (c: ExtComment) => ExtComment | null): Promise<ExtComment | null> {
  const c = await getComment(id);
  if (!c) return null;
  const next = fn(c);
  if (!next) return c;
  await putComment(next);
  hooks.changed(next.page);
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

/** 이슈 만들기 — 상위 이슈 연결을 Jira 가 받지 않으면 연결 없이(대신 라벨로) 한 번 더 */
async function createIssue(map: JiraMap, d: Deploy, fields: Record<string, unknown>, labels: string[], parent?: string, fallbackLabels: string[] = []): Promise<{ key: string; parentDropped: boolean }> {
  const base = jiraBase(map.base);
  const useLabels = map.hasLabels !== false;
  const body = (ls: string[], p?: string) => ({ fields: { ...fields, ...(useLabels && ls.length ? { labels: [...new Set(ls)] } : {}), ...(p ? { parent: { key: p } } : {}) } });
  let r = await call(base, `${api(d)}/issue`, { method: 'POST', json: body(labels, parent) });
  if (!r.ok && parent && r.status === 400) {
    const t = await r.clone().text().catch(() => '');
    if (/parent|상위/i.test(t)) {
      r = await call(base, `${api(d)}/issue`, { method: 'POST', json: body([...labels, ...fallbackLabels]) });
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
    let failed: string[] = [];
    try {
      const up = await upload(base, d, key, await attachments(c, new Set()));
      failed = up.failed;
      await patchJira(id, (j) => ({ ...j, att: [...(j.att ?? []), ...up.done], ...(up.big.length ? { big: up.big } : {}) }));
    } catch (e) {
      failed = [`첨부 — ${(e as Error).message}`];
    }
    // 보내기 전에 단 답글도 댓글로
    await pushReplies(id).catch(() => {});
    await refreshStatus(id, base, d).catch(() => {});
    return { key, url, failed, ...(opts.parent && !parentDropped ? { parent: opts.parent } : {}), ...(parentDropped ? { parentDropped } : {}) };
  } finally {
    sending.delete(id);
  }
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
      res.errors.push(`${summaryOf(c).slice(0, 30)} — ${(e as Error).message}`);
      if (e instanceof JiraError && e.login) break;
    }
  }
  if (parent) res.parent = { key: parent.key, url: parent.url };
  hooks.changed(g.page);
  return res;
}

/* ── 열기 — 이슈가 지워졌으면 알리고 보내기 전으로 ─────────────────── */
export async function openIssue(id: string): Promise<{ url: string; gone?: false; error?: string } | { gone: true; key: string }> {
  const c = await getComment(id);
  if (!c?.jira) throw new JiraError('보낸 이슈가 없습니다');
  const base = baseOfIssue(c.jira.url);
  try {
    await needPermission(base);
    const d = await deployOf(base);
    const r = await call(base, `${api(d)}/issue/${enc(c.jira.key)}?fields=status`);
    if (r.status === 404) {
      const key = c.jira.key;
      await patch(id, (x) => {
        const { jira: _j, ...rest } = x;
        return { ...rest, history: [...x.history, { at: new Date().toISOString(), by: '', field: 'jira', from: key, to: undefined }] } as ExtComment;
      });
      return { gone: true, key };
    }
    if (r.ok) await applyStatus(id, (await r.json()) as RawIssue);
    else return { url: c.jira.url, error: (await fail(r, '이슈').catch((e: Error) => e.message)) as string };
  } catch (e) {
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
    const r = await call(base, `${api(d)}/issue/${enc(p.key)}?fields=status`);
    if (r.status === 404) {
      const st = await jiraStore();
      const groups = { ...st.groups };
      delete groups[groupId];
      await setJiraStore({ groups });
      return { gone: true, key: p.key };
    }
  } catch (e) {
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
async function applyStatus(id: string, issue: RawIssue): Promise<void> {
  const st = issue.fields.status;
  if (!st) return;
  await patchJira(id, (j) => (j.status === st.name && j.cat === st.statusCategory?.key ? j : { ...j, status: st.name, cat: st.statusCategory?.key }));
}
async function refreshStatus(id: string, base: string, d: Deploy): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira) return;
  const r = await call(base, `${api(d)}/issue/${enc(c.jira.key)}?fields=status`);
  if (r.ok) await applyStatus(id, (await r.json()) as RawIssue);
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
  if (!pick) throw new JiraError(done ? `이슈 ${key} 를 완료로 바꿀 전환이 없습니다` : `이슈 ${key} 를 되돌릴 전환이 없습니다`);
  const r = await call(base, `${api(d)}/issue/${enc(key)}/transitions`, { method: 'POST', json: { transition: { id: pick.id } } });
  if (!r.ok) await fail(r, `이슈 ${key} 전환`);
  return { status: pick.to?.name ?? pick.name, cat: cat(pick) };
}

/** 완료를 바꿨다 — Jira 상태도. 넣는 동안 · 막히면 wantDone 을 남겨 동기화가 Jira 상태로 덮지 않게 */
export async function pushDone(id: string): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira) return;
  const want = !!c.done;
  await patchJira(id, (j) => ({ ...j, wantDone: want }));
  const base = baseOfIssue(c.jira.url);
  try {
    await needPermission(base);
    const d = await deployOf(base);
    const t = await transition(base, d, c.jira.key, want);
    await patchJira(id, (j) => {
      const { wantDone: _w, ...rest } = j;
      return t ? { ...rest, status: t.status, cat: t.cat } : rest;
    });
    await setErr(c.jira.site, null);
  } catch (e) {
    await setErr(c.jira.site, e, base);
  }
}

/** 제목 · 본문을 고쳤다 / 그림을 붙였다 — 이슈 제목 · 설명을 고치고 새 첨부를 올린다 */
export async function pushEdit(id: string): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira) return;
  const base = baseOfIssue(c.jira.url);
  try {
    await needPermission(base);
    await editNow(id, base, await deployOf(base));
    await setErr(c.jira.site, null);
  } catch (e) {
    await setErr(c.jira.site, e, base);
  }
}
async function editNow(id: string, base: string, d: Deploy): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira) return;
  if (c.jira.dirty) {
    const s = await settings();
    const r = await call(base, `${api(d)}/issue/${enc(c.jira.key)}`, { method: 'PUT', json: { fields: { summary: summaryOf(c), description: description(c, s.groups, s.sig, d) } } });
    if (!r.ok) await fail(r, `이슈 ${c.jira.key} 고치기`);
    await patchJira(id, (j) => {
      const { dirty: _d, ...rest } = j;
      return rest;
    });
  }
  await pushAttachments(id, base, d);
}
async function pushAttachments(id: string, base: string, d: Deploy): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira) return;
  // 이미 올린 것 · 너무 컸던 것 · 캡처(보낼 때 한 번)는 빼고
  const skip = new Set([...(c.jira.att ?? []), ...(c.jira.big ?? []), ...(c.shot ? [`shot:${c.shot.sha}`] : [])]);
  const list = await attachments(c, skip);
  if (!list.length) return;
  const up = await upload(base, d, c.jira.key, list);
  await patchJira(id, (j) => ({ ...j, att: [...(j.att ?? []), ...up.done], big: [...(j.big ?? []), ...up.big] }));
  if (up.failed.length) throw new JiraError(`첨부를 올리지 못했습니다 — ${up.failed.join(', ')}`);
}

/** Jira 댓글이 없는 답글을 댓글로 */
async function pushReplies(id: string): Promise<void> {
  const c = await getComment(id);
  if (!c?.jira) return;
  const todo = c.replies.filter((r) => !r.jira && r.body.trim());
  if (!todo.length) return;
  const base = baseOfIssue(c.jira.url);
  const d = await deployOf(base);
  for (const r of todo) {
    const res = await json<{ id: string }>(await call(base, `${api(d)}/issue/${enc(c.jira.key)}/comment`, { method: 'POST', json: { body: commentBody(r.body, d) } }), '댓글');
    await patch(id, (x) => ({ ...x, replies: x.replies.map((y) => (y.id === r.id ? { ...y, jira: String(res.id) } : y)) }));
  }
}

/** 답글 — 저장하고, 보낸 Comment 면 Jira 댓글로 */
export async function addReply(id: string, body: string, author: string): Promise<ExtComment | null> {
  const text0 = body.trim();
  if (!text0) return getComment(id).then((c) => c ?? null);
  const reply: Reply = { id: crypto.randomUUID(), author: author.trim(), at: new Date().toISOString(), body: text0 };
  const next = await patch(id, (c) => ({ ...c, replies: [...c.replies, reply] }));
  if (next?.jira) {
    const site = next.jira.site;
    const base = baseOfIssue(next.jira.url);
    void (async () => {
      try {
        await needPermission(base);
        await pushReplies(id);
        await setErr(site, null);
      } catch (e) {
        await setErr(site, e, base);
      }
    })();
  }
  return next;
}

/* ── 동기화 — 패널이 열려 있을 때 그 사이트의 보낸 이슈를 JQL 한 번으로 ── */
async function search(base: string, d: Deploy, keys: string[]): Promise<Map<string, RawIssue>> {
  const out = new Map<string, RawIssue>();
  const jql = enc(`key in (${keys.join(',')})`);
  const q = `?jql=${jql}&fields=status,comment&maxResults=${Math.min(100, keys.length)}`;
  let r = await call(base, d === 'Cloud' ? `${api(d)}/search/jql${q}` : `${api(d)}/search${q}`);
  if (d === 'Cloud' && r.status === 404) r = await call(base, `${api(d)}/search${q}`);
  if (r.ok) {
    for (const i of ((await r.json()) as { issues: RawIssue[] }).issues) out.set(i.key, i);
    return out;
  }
  if (r.status !== 400) await fail(r, '이슈 찾기');
  // 지워진 키가 섞이면 JQL 이 통째로 막힌다 — 하나씩
  for (const k of keys) {
    const one = await call(base, `${api(d)}/issue/${enc(k)}?fields=status,comment`);
    if (one.ok) out.set(k, (await one.json()) as RawIssue);
    else if (one.status !== 404) await fail(one, `이슈 ${k}`);
  }
  return out;
}

export async function sync(site: string): Promise<{ ok: true; changed: number } | { error: string; login?: string }> {
  const sent = (await commentsOfSite(site)).filter((c) => c.jira);
  if (!sent.length) {
    await setErr(site, null);
    return { ok: true, changed: 0 };
  }
  const byBase = new Map<string, ExtComment[]>();
  for (const c of sent) {
    const b = baseOfIssue(c.jira!.url);
    byBase.set(b, [...(byBase.get(b) ?? []), c]);
  }
  let changed = 0;
  for (const [base, list] of byBase) {
    try {
      await needPermission(base);
      const d = await deployOf(base);
      // 못 넣은 것부터 다시 — 완료 · 고침 · 답글 · 첨부
      for (const c of list) {
        if (c.jira!.wantDone !== undefined) {
          const t = await transition(base, d, c.jira!.key, c.jira!.wantDone);
          await patchJira(c.id, (j) => {
            const { wantDone: _w, ...rest } = j;
            return t ? { ...rest, status: t.status, cat: t.cat } : rest;
          });
        }
        await editNow(c.id, base, d);
        await pushReplies(c.id);
      }
      const who = (await jiraStore()).who[base] || (await myName(base, d).catch(() => '')) || 'Jira';
      const issues = await search(base, d, list.map((c) => c.jira!.key));
      for (const c0 of list) {
        const issue = issues.get(c0.jira!.key);
        if (!issue) continue;
        await patch(c0.id, (c) => {
          if (!c.jira) return null;
          let dirty = false;
          const next: ExtComment = { ...c, jira: { ...c.jira }, history: [...c.history], replies: [...c.replies] };
          const st = issue.fields.status;
          if (st && (next.jira!.status !== st.name || next.jira!.cat !== st.statusCategory?.key)) {
            next.jira!.status = st.name;
            next.jira!.cat = st.statusCategory?.key;
            dirty = true;
          }
          // 완료 — 넣으려는 것이 없을 때만 Jira 를 따른다
          if (st?.statusCategory && next.jira!.wantDone === undefined) {
            const done = st.statusCategory.key === 'done';
            if (done !== !!next.done) {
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
          const have = new Set(next.replies.map((r) => r.jira).filter(Boolean));
          for (const jc of issue.fields.comment?.comments ?? []) {
            if (have.has(String(jc.id))) continue;
            next.replies.push({ id: crypto.randomUUID(), author: jc.author?.displayName || jc.author?.name || 'Jira', at: new Date(jc.created).toISOString(), body: adfText(jc.body).trim(), jira: String(jc.id) });
            dirty = true;
          }
          if (dirty) changed++;
          return dirty ? next : null;
        });
      }
      await setErr(site, null);
    } catch (e) {
      await setErr(site, e, base);
      return { error: `Jira 동기화 실패 — ${(e as Error).message}`, ...(e instanceof JiraError && e.login ? { login: originOfBase(base) } : {}) };
    }
  }
  return { ok: true, changed };
}

/** 그 사이트의 Jira 주소 */
export const baseForSite = async (site: string): Promise<string | undefined> => (await jiraStore()).maps.find((m) => m.site === site)?.base;

/** 패널에 돌려줄 오류 */
export const asError = (e: unknown, base?: string) => ({ error: (e as Error).message, ...(e instanceof JiraError && e.login && base ? { login: originOfBase(jiraBase(base) || base) } : {}) });

/** 테스트 — 지금 모든 보낸 Comment */
export const sentComments = async () => (await allComments()).filter((c) => c.jira);
