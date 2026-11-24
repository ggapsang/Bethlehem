/* 화면 버전 하나를 iframe 으로 — docs/ARCHITECTURE.md §5.1
 *
 * 작성 프로그램은 화면 iframe 을 따로 된 출처(terr-screen://)에 띄운다. 출처가 테라리움과 달라 Chromium 이 따로 프로세스에
 * 두므로, 화면 스크립트(3D 등)와 테라리움 UI 가 한 스레드를 두고 다투지 않는다(ARCHITECTURE D-66). 다른 출처는 테라리움이
 * 만든 Blob URL 을 못 읽으므로 iframe 에는 작은 부트 문서(boot.ts)를 먼저 띄우고, 파일 내용을 보내 그 안에서 화면을 짓게 한다.
 * 브라우저로 연 문서는 같은 부트를 srcdoc 으로 띄운다(같은 출처).
 */
import type { BlobStore, ScreenVersion } from '@core';
import { buildIndex, decodeBlob, entryUrlOf, pkgUrl } from '@core';
import type { BootFiles } from './boot-protocol';
import shimSource from './shim.js?raw';
// 에이전트 · 부트는 먼저 단독으로 빌드된다 (npm run build:agent) — 화면 안에 문자열로 넣는다
import agentSource from '../../../../out/agent/agent.js?raw';
import bootSource from '../../../../out/agent/boot.js?raw';

/** 화면을 어디에 띄우나
 *  - origin : 따로 된 출처의 주소(host.screenUrl) — 다른 프로세스. 하위 페이지 · localStorage 가 그 출처 안에서 그대로 (작성 프로그램)
 *  - inline : srcdoc, 테라리움과 같은 출처 — 같은 프로세스 (브라우저로 연 문서)
 *  - sandbox: srcdoc + sandbox — 다른 프로세스지만 하위 페이지가 서로 닿지 못한다. 시험용 (localStorage terr.screenSandbox = 1) */
export type Isolation = 'origin' | 'inline' | 'sandbox';

/** 문서마다 출처 하나 — 한 문서의 화면들은 한 사이트처럼 localStorage 를 같이 쓴다. 호스트 이름으로 쓸 수 있게 짧은 해시 */
export function screenKey(docId: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < docId.length; i++) {
    const c = docId.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 + c, 2246822519) >>> 0;
  }
  return `d${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/** 화면 iframe 의 sandbox(시험용) — allow-same-origin 이 없어 출처가 갈린다(= 다른 프로세스). 그 밖에 화면이 하던 일은 그대로 */
export const SCREEN_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-pointer-lock allow-downloads allow-presentation';
export const SCREEN_ALLOW = 'fullscreen; clipboard-read; clipboard-write; autoplay; gamepad';

export interface Prepared {
  files: BootFiles;
  warnings: string[];
}

/* 디코딩 결과는 버전을 바꿔도 재사용한다 (같은 sha = 같은 내용) */
const decoded = new Map<string, Uint8Array>();

async function bytesOf(sha: string, blobs: BlobStore): Promise<Uint8Array> {
  let b = decoded.get(sha);
  if (!b) {
    const enc = blobs.get(sha);
    if (!enc) throw new Error(`문서에 파일 내용이 없습니다 (sha ${sha.slice(0, 12)}…)`);
    b = await decodeBlob(enc);
    decoded.set(sha, b);
  }
  return b;
}

/** 화면의 localStorage — 화면이 다른 출처라 테라리움이 대신 기억한다 (문서 · 화면마다, 새로 고침 · 다시 열기에도) */
const STORE_PREFIX = 'terr.screenStore.';
const stores = new Map<string, Record<string, string>>();
export function screenStorage(key: string): Record<string, string> | null {
  const hit = stores.get(key);
  if (hit) return hit;
  try {
    const raw = localStorage.getItem(STORE_PREFIX + key);
    if (raw) {
      const v = JSON.parse(raw) as Record<string, string>;
      stores.set(key, v);
      return v;
    }
  } catch {
    /* 막힌 저장소 · 깨진 값 */
  }
  return null;
}
export function saveScreenStorage(key: string, data: Record<string, string>): void {
  stores.set(key, data);
  try {
    if (Object.keys(data).length) localStorage.setItem(STORE_PREFIX + key, JSON.stringify(data));
    else localStorage.removeItem(STORE_PREFIX + key);
  } catch {
    /* 가득 찼다 — 이 창이 살아 있는 동안은 메모리에 남는다 */
  }
}

/** page 를 주면 시작 페이지 대신 패키지 안의 그 HTML 을 연다 (페이지 사이 이동) */
export async function prepareScreen(version: ScreenVersion, blobs: BlobStore, page?: string, storageKey?: string): Promise<Prepared> {
  const index = buildIndex(version);
  const types = new Map<string, string>();
  for (const [p, f] of Object.entries(version.files)) types.set(pkgUrl(p), f.type);
  for (const e of version.external) if (e.sha) types.set(e.url, e.type ?? '');

  const files: [string, string, Uint8Array][] = await Promise.all(
    [...index].map(async ([url, sha]) => [url, types.get(url) ?? '', await bytesOf(sha, blobs)] as [string, string, Uint8Array]),
  );
  const entryUrl = page && version.files[page] ? pkgUrl(page) : entryUrlOf(version);
  const entry = files.find((f) => f[0] === entryUrl);
  if (!entry) throw new Error(`시작 파일 '${page ?? version.entry}' 이 문서에 없습니다.`);
  const warnings: string[] = [];
  if (/<script\b[^>]*\btype\s*=\s*["']?module\b/i.test(new TextDecoder().decode(entry[2]))) {
    warnings.push('모듈 스크립트(type="module")가 있습니다. 파일로 연 문서에서는 브라우저가 막으므로 번들된 결과물을 넣어야 합니다.');
  }
  return {
    files: { files, entry: entryUrl, shim: shimSource, agent: agentSource, storage: storageKey ? screenStorage(storageKey) : null },
    warnings,
  };
}

let bootNo = 0;
/** 부트 문서 — 매번 조금 다르게 해서(번호) 같은 iframe 에 다시 넣어도 새로 뜨게 */
export function bootSrcdoc(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><script>${bootSource.replace(/<\/(script)/gi, '<\\/$1')}</script></head><body><!--${++bootNo}--></body></html>`;
}

/** iframe 에 화면을 띄운다 — 부트 문서가 준비를 알리면 파일을 보낸다. 돌려준 함수로 기다리기를 그만둔다.
 *  url 을 주면 그 주소(따로 된 출처, 부트 문서를 준다)로, 없으면 srcdoc 으로 */
export function loadInto(frame: HTMLIFrameElement, p: Prepared, onError: (message: string) => void, url?: string): () => void {
  const onMsg = (e: MessageEvent) => {
    if (e.source !== frame.contentWindow) return;
    const m = (e.data as { __terrBoot?: string; message?: string } | null)?.__terrBoot;
    if (m === 'ready') frame.contentWindow!.postMessage({ __terrBootFiles: p.files }, '*');
    else if (m === 'error') onError(e.data.message ?? '화면을 짓지 못했습니다');
    else return;
    if (m === 'ready' || m === 'error') window.removeEventListener('message', onMsg);
  };
  window.addEventListener('message', onMsg);
  if (url) frame.src = `${url}?n=${++bootNo}`;
  else frame.srcdoc = bootSrcdoc();
  return () => window.removeEventListener('message', onMsg);
}
