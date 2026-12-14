/* 테라리움 크롬 확장 — 여러 부분(service worker · content script · 사이드 패널 · offscreen)이 같이 쓰는 것
 * 데이터는 테라리움 문서와 같은 모양이다(Annotation · Shot · Clip) — 내보내기가 serializeManna 한 번이 되게 (docs/EXTENSION_PLAN.md §5.2) */
import type { Annotation, Clip, Fingerprint, ImageRef, Region, Shot } from '@core';

/** 확장에 저장하는 Comment — 문서의 Annotation 에 어느 페이지인지를 더한 것.
 *  group(Annotation 의 것) = 이 링크 안의 그룹 id — 없으면 그룹 밖. 내보내면 그대로 문서의 Comment 그룹이 된다 */
export interface ExtComment extends Annotation {
  /** 화면(페이지) 열쇠 — origin + pathname. 링크 하나 = 패널 하나 = 내보내는 파일 하나 */
  page: string;
  /** 달 때의 전체 주소 */
  url: string;
  /** 달 때의 페이지 제목 */
  pageTitle?: string;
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

export async function sha256(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** content script · 패널 → service worker */
export type ToWorker =
  | { t: 'capture' }
  | { t: 'save'; draft: Draft }
  | { t: 'screen'; tabId: number; title?: string; body: string; group?: string; images?: ImageRef[] }
  | { t: 'list'; page: string }
  | { t: 'remove'; id: string }
  | { t: 'update'; id: string; title?: string; body?: string; images?: ImageRef[] }
  | { t: 'storeImage'; data: string; name?: string; w: number; h: number }
  | { t: 'move'; id: string; group: string | null }
  | { t: 'done'; id: string; on: boolean }
  | { t: 'blob'; sha: string }
  /** display — 패널에서 눌렀다: tabCapture 가 막히면 화면 공유(getDisplayMedia)로 하라고 돌려준다 */
  | { t: 'rec'; tabId?: number; display?: boolean }
  | { t: 'recState' }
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
  | { t: 'setSig'; sig: string };

/** service worker · 패널 → content script */
export type ToContent = { t: 'picker'; on?: boolean } | { t: 'esc' } | { t: 'select'; id: string } | { t: 'refresh' } | { t: 'trace'; on: boolean } | { t: 'off' } | { t: 'state' };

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
}
/** 패널에 화면 공유로 녹화하라 — 크기는 그 탭(기기 픽셀) */
export interface RecDisplay {
  display: true;
  w: number;
  h: number;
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
