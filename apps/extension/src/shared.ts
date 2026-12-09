/* 테라리움 크롬 확장 — 여러 부분(service worker · content script · 사이드 패널 · offscreen)이 같이 쓰는 것
 * 데이터는 테라리움 문서와 같은 모양이다(Annotation · Shot · Clip) — 내보내기가 serializeManna 한 번이 되게 (docs/EXTENSION_PLAN.md §5.2) */
import type { Annotation, Clip, Fingerprint, Region, Shot } from '@core';

/** 확장에 저장하는 Comment — 문서의 Annotation 에 어느 페이지 · 어느 프로젝트인지를 더한 것 */
export interface ExtComment extends Annotation {
  /** 화면(페이지) 열쇠 — origin + pathname */
  page: string;
  /** 달 때의 전체 주소 */
  url: string;
  /** 달 때의 페이지 제목 — 내보낸 문서의 화면 이름 */
  pageTitle?: string;
  /** 프로젝트 id */
  project: string;
  /** 손으로 넣은 프로젝트 — 주소 규칙이 바뀌어도 그대로 둔다 */
  manual?: boolean;
}

/** 프로젝트 = 테라리움 문서 하나 = 내보내는 파일 하나 */
export interface Project {
  id: string;
  name: string;
  /** 주소 규칙 — `호스트/경로 앞부분` (프로토콜 · 끝의 * 는 빼고 비교). 더 긴 규칙이 이긴다. 비면 손으로만 채운다 */
  rules: string[];
  createdAt: string;
}

/** 자유 노트 — 페이지마다 하나 (문서의 화면 노트) */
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
  author?: string;
  anchor?: { fp: Fingerprint; region?: Region; trail: string[]; props?: Record<string, string>; page: string; html?: string };
  shot?: Shot;
  clips?: Clip[];
  title?: string;
  body: string;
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

/** 규칙과 견줄 주소 — `호스트/경로` */
export function ruleKey(url: string): string {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return url;
  }
}
/** 사용자가 적은 규칙을 견줄 수 있게 — 프로토콜 · 끝의 * 를 뺀다 */
export function normRule(r: string): string {
  return r.trim().replace(/^[a-z]+:\/\//i, '').replace(/\*+$/, '');
}
/** 이 주소가 들어갈 프로젝트 — 맞는 규칙 중 가장 긴 것. 없으면 null */
export function classify(url: string, projects: Project[]): Project | null {
  const key = ruleKey(url);
  let best: Project | null = null;
  let len = -1;
  for (const p of projects) {
    for (const raw of p.rules) {
      const r = normRule(raw);
      if (r && key.startsWith(r) && r.length > len) {
        best = p;
        len = r.length;
      }
    }
  }
  return best;
}

export async function sha256(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** content script · 패널 → service worker */
export type ToWorker =
  | { t: 'capture' }
  | { t: 'save'; draft: Draft }
  | { t: 'list'; page: string }
  | { t: 'remove'; id: string }
  | { t: 'update'; id: string; title?: string; body?: string }
  | { t: 'move'; id: string; project: string }
  | { t: 'blob'; sha: string }
  | { t: 'count'; n: number }
  | { t: 'user' }
  | { t: 'setUser'; name: string }
  | { t: 'rec'; tabId?: number }
  | { t: 'recState' }
  | { t: 'enable'; origin: string; tabId?: number }
  | { t: 'disable'; origin: string; tabId?: number }
  | { t: 'saveProject'; project: Omit<Project, 'id' | 'createdAt'> & { id?: string } }
  | { t: 'removeProject'; id: string }
  | { t: 'setPin'; project: string | null }
  | { t: 'setNote'; note: Omit<Note, 'updatedAt'> };

/** service worker · 패널 → content script */
export type ToContent = { t: 'picker'; on?: boolean } | { t: 'esc' } | { t: 'select'; id: string } | { t: 'refresh' } | { t: 'trace'; on: boolean } | { t: 'off' } | { t: 'state' };

/** service worker → offscreen */
export type ToOffscreen = { to: 'offscreen'; t: 'start'; streamId: string; w: number; h: number } | { to: 'offscreen'; t: 'stop' };

/** 녹화 상태 — 패널 · 배지에 보인다 */
export interface RecState {
  on: boolean;
  tabId?: number;
  since?: number;
}

/** chrome.storage.local 에 두는 설정 */
export interface Settings {
  sites: string[];
  user: string;
  projects: Project[];
  /** 다음 Comment 를 넣을 프로젝트 — null 이면 주소 규칙대로 */
  pin: string | null;
}
export async function settings(): Promise<Settings> {
  const s = await chrome.storage.local.get(['sites', 'user', 'projects', 'pin']);
  return { sites: (s.sites as string[]) ?? [], user: (s.user as string) ?? '', projects: (s.projects as Project[]) ?? [], pin: (s.pin as string | null) ?? null };
}
