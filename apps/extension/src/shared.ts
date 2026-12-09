/* 테라리움 크롬 확장 — 여러 부분(service worker · content script · 사이드 패널 · offscreen)이 같이 쓰는 것
 * 데이터는 테라리움 문서와 같은 모양이다(Annotation · Shot · Clip) — 내보내기가 serializeManna 한 번이 되게 (docs/EXTENSION_PLAN.md §5.2) */
import type { Annotation, Clip, Fingerprint, Region, Shot } from '@core';

/** 확장에 저장하는 Comment — 문서의 Annotation 에 어느 페이지 · 어느 프로젝트인지를 더한 것 */
export interface ExtComment extends Annotation {
  /** 화면(페이지) 열쇠 — origin + pathname */
  page: string;
  /** 달 때의 전체 주소 */
  url: string;
  /** 프로젝트 — 0단계는 사이트(origin) 하나가 프로젝트 하나 */
  project: string;
}

/** content script 가 고른 것 — 저장할 때 service worker 가 id · 시각 · 쓴 사람을 붙인다 */
export interface Draft {
  url: string;
  page: string;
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
  | { t: 'blob'; sha: string }
  | { t: 'count'; n: number }
  | { t: 'user' }
  | { t: 'setUser'; name: string }
  | { t: 'rec'; tabId?: number }
  | { t: 'recState' };

/** service worker → content script */
export type ToContent = { t: 'picker' } | { t: 'refresh' } | { t: 'trace'; on: boolean } | { t: 'off' } | { t: 'state' };

/** service worker → offscreen */
export type ToOffscreen = { to: 'offscreen'; t: 'start'; streamId: string; w: number; h: number } | { to: 'offscreen'; t: 'stop' };

/** 녹화 상태 — 패널 · 배지에 보인다 */
export interface RecState {
  on: boolean;
  tabId?: number;
  since?: number;
}
