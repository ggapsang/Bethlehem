/* 테라리움 크롬 확장 — 여러 부분(service worker · content script · 사이드 패널 · offscreen)이 같이 쓰는 것
 * 데이터는 테라리움 문서와 같은 모양이다(Annotation · Shot · Clip) — 내보내기가 serializeManna 한 번이 되게 (docs/EXTENSION_PLAN.md §5.2) */
import type { Annotation, Clip, Fingerprint, ImageRef, JiraLink, Region, Shot } from '@core';

/** 확장에 저장하는 Comment — 문서의 Annotation 에 어느 페이지인지를 더한 것.
 *  group(Annotation 의 것) = 이 링크 안의 그룹 id — 없으면 그룹 밖. 내보내면 그대로 문서의 Comment 그룹이 된다 */
export interface ExtComment extends Annotation {
  /** 보낸 Jira 이슈 — 내보낼 때는 키 · 주소 · 사이트 · 보낸 시각 · 상태만 (jira.ts) */
  jira?: ExtJira;
  /** 화면(페이지) 열쇠 — origin + pathname. 링크 하나 = 패널 하나 = 내보내는 파일 하나 */
  page: string;
  /** 달 때의 전체 주소 */
  url: string;
  /** 달 때의 페이지 제목 */
  pageTitle?: string;
  /** 다른 Comment 의 답글로 옮겼다("답글로 넣기") — to = 그 Comment, reply = 만든 답글 id. 저장소에는 그대로 남아 번호 자리를 지키고 되돌리기(Ctrl+Z)로 돌아온다.
   *  목록 · 마커 · 동기화 · 내보내기에는 없다 (db.ts) */
  moved?: { to: string; reply: string; at: string; carried?: string[] };
}

/** Comment 에 둔 Jira 이슈 — 문서에 들어가는 것(JiraLink) + 확장만 쓰는 동기화 표시 */
export interface ExtJira extends JiraLink {
  /** 상태 분류 — new · indeterminate · done */
  cat?: string;
  /** Jira 에 올린 첨부(그림 · 영상 · 캡처)의 sha — 다시 올리지 않는다 */
  att?: string[];
  /** 너무 커서 Jira 가 받지 않은 첨부의 sha — 다시 올리지 않는다 */
  big?: string[];
  /** 완료를 바꿨는데 Jira 에 아직 못 넣었다 — 다음 동기화 때 다시 (그동안 Jira 상태로 덮지 않는다) */
  wantDone?: boolean;
  /** 제목 · 본문을 고쳤는데 Jira 에 아직 못 넣었다 */
  dirty?: boolean;
  /** Jira 에 이슈가 없다(로그인한 채 404) — 더 넣지 않고 동기화에서 뺀다. 열 때 다시 확인한다 */
  gone?: boolean;
  /** 올리지 못한 첨부 sha → 실패 횟수. 3 이 되면 다시 올리지 않는다 (4xx · 저장소에 없는 파일은 바로 3) */
  attFail?: Record<string, number>;
  /** Jira 가 댓글로 받지 않은(4xx) 답글 id — 다시 넣지 않는다 */
  badReplies?: string[];
  /** 그림 · 영상이 든 답글(옮겨 넣은 Comment)을 Jira 댓글로 넣을 때 — 답글 id 마다 올린 첨부(sha · Jira 파일 이름 · 첨부 id)와 올리지 않을 것(너무 큼 · 받지 않음 · 저장소에 없음).
   *  올린 것은 다시 올리지 않고, 댓글을 넣은 뒤에도 남긴다 */
  replyMedia?: Record<string, ReplyMedia>;
  /** 되돌리기로 걷은 답글의 Jira 댓글 id — Jira 에서 지우지 못했어도 다시 답글로 가져오지 않는다 */
  dropped?: string[];
  /** 완료를 Jira 상태로 넣을 수 없었다(전환 없음 · 전환 화면에 필요한 칸 …) — 그때의 Jira 상태 분류.
   *  Jira 상태 분류가 이것에서 바뀔 때까지 로컬 완료를 Jira 로 덮지 않는다 */
  doneHold?: string;
}

/** 답글 하나의 Jira 첨부 — up: 올린 것, skip: 올리지 않을 것(까닭), tries: 다시 해 볼 실패(5xx · 연결)가 난 횟수 */
export interface ReplyMedia {
  up: { sha: string; name: string; id?: string }[];
  skip: { sha: string; name: string; why: string }[];
  tries?: number;
}

/** 그룹 — 링크(page) 안에서만 산다. parent 가 있으면 그 그룹 안의 그룹 (몇 겹이든) */
export interface Group {
  id: string;
  name: string;
  page: string;
  parent?: string;
  createdAt: string;
}

/** 그 그룹까지의 이름 — "상태 표 › 지적" */
export function groupPath(id: string, groups: Group[]): string {
  const names: string[] = [];
  const seen = new Set<string>();
  for (let g = groups.find((x) => x.id === id); g && !seen.has(g.id); g = groups.find((x) => x.id === g!.parent)) {
    seen.add(g.id);
    names.unshift(g.name);
  }
  return names.join(' › ');
}
/** 그 그룹과 안의 그룹 모두 */
export function subtree(id: string, groups: Group[]): Set<string> {
  const out = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const g of groups) if (g.parent && out.has(g.parent) && !out.has(g.id)) out.add(g.id), (grew = true);
  }
  return out;
}

/** 예전 자유 노트 — 페이지마다 하나. 메모(memos.ts)로 옮겨 간다 */
export interface Note {
  page: string;
  url: string;
  pageTitle?: string;
  body: string;
  updatedAt: string;
}

/** content script 가 고른 것 — 저장할 때 service worker 가 id · 시각을 붙인다 */
export interface Draft {
  url: string;
  page: string;
  pageTitle?: string;
  anchor?: { fp: Fingerprint; region?: Region; trail: string[]; props?: Record<string, string>; page: string; html?: string };
  shot?: Shot;
  clips?: Clip[];
  /** 붙인 그림 — 문서의 Annotation.images 와 같다 */
  images?: ImageRef[];
  title?: string;
  body: string;
  /** 넣을 그룹 (이 링크의 것) */
  group?: string;
}

/** 페이지 열쇠 — 쿼리 · 해시는 뺀다 */
export function pageKey(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}
export const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};
/** 같은 사이트(origin)인가 — 열쇠가 예전 링크(origin + pathname)든 사이트(origin)든 */
export const sameSite = (a: string, b: string): boolean => !!a && originOf(a) === originOf(b);
/** 링크(페이지) · 사이트 열쇠로 둔 값들 중 그 사이트의 것 — 사이트 열쇠 먼저, 나머지는 둔 차례대로 */
export function siteValues<T>(rec: Record<string, T>, site: string): T[] {
  const keys = Object.keys(rec).filter((k) => sameSite(k, site));
  return [...keys.filter((k) => k === site), ...keys.filter((k) => k !== site)].map((k) => rec[k]!);
}
/** 화면에 보이는 주소 — `호스트/경로` */
export function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return url;
  }
}

/** 저장된 그림 · 영상을 가리키는 것인가 — sha 가 있어야 한다 (실패 응답 { error } 같은 것은 아니다) */
export const isRef = <T>(x: T | null | undefined): x is T & { sha: string } => {
  const o = x as unknown as { sha?: unknown; error?: unknown } | null | undefined;
  return !!o && typeof o === 'object' && typeof o.sha === 'string' && !!o.sha && !('error' in o);
};

export async function sha256(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** content script · 패널 → service worker */
export type ToWorker =
  | { t: 'capture' }
  /** 페이지(맨 위 프레임)의 피커가 켜지고 꺼졌다 · Alt 를 쥐고 뗐다(alt = 지금 Alt 로 고를 수 있다) — 패널이 단추를 따른다.
   *  service worker 는 받았다고만 답한다(패널이 닫혀 있어도 보내기가 실패하지 않게) */
  | { t: 'pickerState'; on: boolean; alt: boolean }
  | { t: 'save'; draft: Draft }
  | { t: 'screen'; tabId: number; title?: string; body: string; group?: string; images?: ImageRef[] }
  | { t: 'list'; page: string }
  | { t: 'remove'; id: string }
  | { t: 'update'; id: string; title?: string; body?: string; images?: ImageRef[] }
  | { t: 'storeImage'; data: string; name?: string; w: number; h: number }
  /** 찍기(captureVisibleTab)가 막혀 content script 가 페이지를 그린 화면(JPEG data URL) — 저장하고 { sha, w, h } (shot.ts) */
  | { t: 'storeShot'; data: string }
  /** 페이지를 그릴 때 페이지 출처로 받지 못한 그림 — service worker 가 받아 { data } / { error } */
  | { t: 'fetchImage'; url: string }
  | { t: 'move'; id: string; group: string | null }
  /** replay — 되돌리기가 부른 것: 되돌리기 목록에 다시 쌓지 않는다 */
  | { t: 'done'; id: string; on: boolean; replay?: boolean }
  /** 되돌리기(패널의 Ctrl+Z) — 그 사이트에서 마지막으로 지운 Comment · 바꾼 완료 하나 (undo.ts) */
  | { t: 'undo'; site: string }
  | { t: 'blob'; sha: string }
  /** display — 패널에서 눌렀다: tabCapture 가 막히면 화면 공유(getDisplayMedia)로 하라고 돌려준다 */
  | { t: 'rec'; tabId?: number; display?: boolean }
  | { t: 'recState' }
  /** 녹화 입력 표시(trace.ts) — 녹화하는 탭에 새 프레임이 열렸다: 모든 프레임에 trace.js 를 다시 넣는다(이미 있으면 그대로) */
  | { t: 'traceFrames' }
  /** 패널이 화면 공유로 녹화를 시작했다 / 끝냈다 (조각은 recdb 에 있다) */
  | { t: 'recStarted'; tabId?: number; w: number; h: number }
  | { t: 'recFinish'; ms?: number }
  | { t: 'enable'; origin: string; tabId?: number }
  | { t: 'disable'; origin: string; tabId?: number }
  | { t: 'addGroup'; page: string; name: string; parent?: string }
  | { t: 'renameGroup'; id: string; name: string }
  | { t: 'removeGroup'; id: string }
  /** 그룹 옮기기 — parent 안으로(null = 맨 위), before / after 그룹 옆에. 둘 다 없으면 그 자리 끝 */
  | { t: 'placeGroup'; id: string; parent: string | null; before?: string; after?: string }
  | { t: 'setSig'; sig: string }
  /** 답글 — 보낸 Comment 면 Jira 댓글로도 */
  | { t: 'reply'; id: string; body: string; author?: string }
  /** 답글로 넣기 — id 의 Comment(제목 · 본문 · 그림 · 영상 · 쓴 사람 · 단 시각)를 target 의 답글로 옮긴다. target 이 보낸 Comment 면 Jira 댓글 + 첨부로도 */
  | { t: 'toReply'; id: string; target: string }
  /* Jira (jira.ts) */
  | { t: 'jiraCheck'; map: JiraMap }
  | { t: 'jiraProjects'; base: string }
  | { t: 'jiraMeta'; base: string; project: string; type?: string }
  | { t: 'jiraSend'; id: string }
  | { t: 'jiraSendGroup'; group: string; mode: 'label' | 'parent' }
  | { t: 'jiraOpen'; id?: string; group?: string }
  | { t: 'jiraSync'; site: string };

/** service worker · 패널 → content script */
export type ToContent = { t: 'picker'; on?: boolean } | { t: 'esc' } | { t: 'select'; id: string } | { t: 'refresh' } | { t: 'trace'; on: boolean } | { t: 'off' } | { t: 'state' } | { t: 'traceState' };

/** service worker → offscreen */
export type ToOffscreen = { to: 'offscreen'; t: 'start'; streamId: string; w: number; h: number } | { to: 'offscreen'; t: 'stop' };

/** 녹화 상태 — 패널 · 배지에 보인다 */
export interface RecState {
  on: boolean;
  tabId?: number;
  since?: number;
  /** tab — tabCapture → offscreen(패널을 닫아도 계속). display — 패널의 화면 공유(패널을 닫으면 거기까지 저장) */
  mode?: 'tab' | 'display';
  w?: number;
  h?: number;
  /** 녹화를 시작할 때의 주소 · 제목 — 클립은 여기에 단다 (멈출 때 탭이 닫혔거나 다른 곳으로 갔어도) */
  url?: string;
  title?: string;
}
/** 패널에 화면 공유로 녹화하라 — 크기는 그 탭(기기 픽셀) */
export interface RecDisplay {
  display: true;
  w: number;
  h: number;
}

/* ── Jira — 사이트(origin)마다 Jira 한 곳 (chrome.storage.local jira · jiraAuth) ── */
/** 설정 창의 한 줄 */
export interface JiraMap {
  /** 테라리움을 쓰는 사이트(origin) */
  site: string;
  /** Jira 주소 (origin, 예: https://example.atlassian.net) */
  base: string;
  /** 프로젝트 키 */
  project: string;
  projectName?: string;
  /** 이슈 유형 id · 이름 */
  type: string;
  typeName?: string;
  /** 라벨 — 비어 있으면 보내지 않는다 */
  labels: string[];
  /** 프로젝트 만들기 화면에 라벨 칸이 있는가 — false 면 라벨 칸을 숨기고 보내지 않는다. 모르면 undefined */
  hasLabels?: boolean;
}
/** 그룹을 상위 이슈로 보낸 것 — 그룹 id → 이슈 */
export interface JiraGroupIssue {
  key: string;
  url: string;
  site: string;
  sentAt: string;
}
export interface JiraStore {
  maps: JiraMap[];
  groups: Record<string, JiraGroupIssue>;
  /** Jira 주소 → Cloud · Server(데이터 센터 포함) — serverInfo 로 한 번 */
  deploy: Record<string, 'Cloud' | 'Server'>;
  /** Jira 주소 → 로그인한 사람 이름 (연결 확인 때) */
  who: Record<string, string>;
}
/** 개인 API 토큰 — Jira 호스트마다. 로그인(쿠키)이 막힐 때만 쓴다. 내보내지 않는다 */
export interface JiraToken {
  /** Cloud — 이메일 + API 토큰(기본 인증). 비우면 데이터 센터 개인 토큰(Bearer) */
  email?: string;
  token: string;
}
export async function jiraStore(): Promise<JiraStore> {
  const r = (await chrome.storage.local.get('jira')).jira as Partial<JiraStore> | undefined;
  return { maps: r?.maps ?? [], groups: r?.groups ?? {}, deploy: r?.deploy ?? {}, who: r?.who ?? {} };
}
export async function setJiraStore(patch: Partial<JiraStore>): Promise<void> {
  await chrome.storage.local.set({ jira: { ...(await jiraStore()), ...patch } });
}
export async function jiraTokens(): Promise<Record<string, JiraToken>> {
  return ((await chrome.storage.local.get('jiraAuth')).jiraAuth as Record<string, JiraToken> | undefined) ?? {};
}
/** Jira 주소 → origin(+ 경로, 끝의 / 는 뗀다). 틀리면 빈 글 */
export function jiraBase(s: string): string {
  const t = s.trim();
  if (!t) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    if (!/^https?:$/.test(u.protocol) || !(u.hostname.includes('.') || u.hostname === 'localhost')) return '';
    // Cloud 는 늘 호스트 바로 아래 — 브라우저 주소창에서 통째로 붙여 넣은 경로(/jira/core/projects/…)는 버린다
    if (/\.atlassian\.net$/i.test(u.hostname)) return u.origin;
    // 데이터 센터는 경로 아래에 둘 때가 있다 (https://host/jira) — 화면 경로(/browse/ · /projects/ · /secure/ …)부터는 자르고 끝의 / 만 뗀다
    const ui = u.pathname.search(/\/(browse|projects|secure|issues|jira\/(software|core|servicedesk|your-work|dashboards|projects))(\/|$)|\/plugins\/servlet\//i);
    const path = ui >= 0 ? u.pathname.slice(0, ui) : u.pathname;
    return u.origin + path.replace(/\/+$/, '');
  } catch {
    return '';
  }
}
/** 그 사이트의 매핑 — 다 채워졌을 때만 (주소 · 프로젝트 · 유형) */
export const mapReady = (m: JiraMap | undefined): m is JiraMap => !!m && !!jiraBase(m.base) && !!m.project.trim() && !!m.type;
/** 동기화가 막혔을 때 패널에 한 줄 — chrome.storage.session jiraErr[site] */
export interface JiraErr {
  text: string;
  /** 로그인이 필요하면 Jira 주소 — "Jira Login" 단추 */
  login?: string;
}

/** chrome.storage.local 에 두는 것 */
export interface Settings {
  sites: string[];
  /** 그룹 — 링크마다 따로 (page) */
  groups: Group[];
  /** 내보낼 때 마지막으로 넣은 이름 */
  sig: string;
}
export async function settings(): Promise<Settings> {
  const s = await chrome.storage.local.get(['sites', 'groups', 'sig']);
  return { sites: (s.sites as string[]) ?? [], groups: (s.groups as Group[]) ?? [], sig: (s.sig as string) ?? '' };
}

/* 완료 — 프로그램과 같다: 지우지 않고 숨긴다, 번호는 그대로. "완료 보기" 는 사이트마다 (chrome.storage.local showDone — 예전 링크 열쇠도 그 사이트로 읽는다) */
export const CHECK_OFF = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/></svg>';
export const CHECK_ON = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M5 8.2l2 2 4-4.2" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export async function showDoneOf(key: string): Promise<boolean> {
  const r = await chrome.storage.local.get('showDone');
  return siteValues((r.showDone as Record<string, boolean> | undefined) ?? {}, key).some(Boolean);
}
/** 사이트 열쇠 하나로 — 같은 사이트의 예전 링크 열쇠는 걷는다(사이트 열쇠가 대신한다) */
export async function setShowDone(key: string, on: boolean): Promise<void> {
  const site = originOf(key);
  const r = await chrome.storage.local.get('showDone');
  const all = { ...((r.showDone as Record<string, boolean> | undefined) ?? {}) };
  for (const k of Object.keys(all)) if (sameSite(k, site)) delete all[k];
  if (on) all[site] = true;
  await chrome.storage.local.set({ showDone: all });
}

/* 키보드 단축키 — 사이트(origin)마다 멈춘다 (chrome.storage.local keysOff: 멈춘 사이트 목록, 없으면 모두 켬).
 * 멈추면 페이지에서 Alt+클릭 · Alt+드래그 · Alt 박스 · Alt 를 뗄 때 막기가 없다. 마우스(패널 피커 단추) · 테라리움 창 안의 키 · 열린 창의 Esc 는 그대로 */
/** 저장된 값을 읽는다 — 목록이 아니거나 사이트 주소가 아닌 칸은 버리고 경고한다(버린 만큼 켠 것으로) */
export function keysOffOf(v: unknown): string[] {
  if (v == null) return [];
  if (!Array.isArray(v)) {
    console.warn('테라리움: 키보드 단축키 설정(keysOff)이 목록이 아니다 — 모든 사이트를 켠 것으로 읽는다', v);
    return [];
  }
  const ok = v.filter((x): x is string => typeof x === 'string' && originOf(x) === x);
  if (ok.length !== v.length) console.warn('테라리움: 키보드 단축키 설정(keysOff)에 사이트 주소가 아닌 칸이 있다 — 그 칸은 버린다', v.filter((x) => !ok.includes(x as string)));
  return [...new Set(ok)];
}
export async function keysOff(): Promise<string[]> {
  const r = await chrome.storage.local.get('keysOff');
  return keysOffOf(r.keysOff);
}
/** 그 사이트의 키보드 단축키를 멈추거나(off) 다시 켠다 — 바뀐 목록 */
export async function setKeysOff(site: string, off: boolean): Promise<string[]> {
  const list = (await keysOff()).filter((s) => s !== site);
  if (off) list.push(site);
  await chrome.storage.local.set({ keysOff: list });
  return list;
}
