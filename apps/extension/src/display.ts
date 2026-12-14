/// <reference types="chrome" />
/* 패널의 화면 공유 녹화 — tabCapture 가 막힌 탭(패널의 ● 만 누름)에서.
 * 크롬의 탭 고르기 창으로 탭을 한 번 고르면 패널이 webm 으로 담는다. 조각은 0.5초마다 recdb 에 — 패널을 닫으면 service worker 가 거기까지 저장한다.
 * offscreen 문서의 getDisplayMedia 는 고르기 창이 뜨지 않아(기다리기만 한다) 쓰지 않는다. 비트레이트 · 최소 길이는 탭 녹화와 같다 */
import { bitrateFor, MAX_W } from '@manna/stage/record';
import { addChunk, clearChunks } from './recdb';
import type { RecDisplay, RecState, ToWorker } from './shared';

const MIN_MS = 600;
const send = <T = unknown>(m: ToWorker): Promise<T> => chrome.runtime.sendMessage(m);
const pickMime = () => ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m)) ?? 'video/webm';

interface Rec {
  mr: MediaRecorder;
  stream: MediaStream;
  started: number;
  writes: Promise<void>;
  port: chrome.runtime.Port | null;
  ping: number;
  stopping: Promise<RecState | { error: string }> | null;
}
let cur: Rec | null = null;

export const displayRecording = () => !!cur;

/** 고르기 창을 닫았다 — 조용히 끝낸다 */
export const cancelled = (e: unknown) => /^(NotAllowedError|AbortError)$/.test((e as Error)?.name ?? '');

/** 화면 공유로 녹화를 시작한다 — 누른 클릭 안에서 부른다(고르기 창). fallback = 누를 때 패널이 보던 탭 */
export async function startDisplay(want: RecDisplay, fallback: chrome.tabs.Tab | undefined, onEnd: (r: RecState | { error: string }) => void): Promise<RecState | { error: string }> {
  if (cur) return { error: '이미 녹화 중입니다.' };
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: 'browser', width: { ideal: want.w, max: MAX_W }, height: { ideal: want.h }, frameRate: { ideal: 30, max: 30 } },
    audio: false,
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    preferCurrentTab: false,
  } as DisplayMediaStreamOptions);
  const track = stream.getVideoTracks()[0];
  const s = track.getSettings();
  const w = s.width ?? want.w;
  const h = s.height ?? want.h;
  // 고른 탭 — 크롬은 고른 탭을 앞으로 가져온다. 그 창의 앞 탭, 웹 페이지가 아니면 누를 때 보던 탭
  await new Promise((ok) => setTimeout(ok, 300));
  const [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [] as chrome.tabs.Tab[]);
  const target = /^https?:/.test(front?.url ?? '') ? front : fallback;
  await clearChunks();
  const type = pickMime();
  const mr = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: bitrateFor(w, h) });
  const rec: Rec = { mr, stream, started: performance.now(), writes: Promise.resolve(), port: null, ping: 0, stopping: null };
  cur = rec;
  mr.ondataavailable = (e) => {
    if (!e.data.size) return;
    const b = e.data;
    rec.writes = rec.writes.then(() => addChunk(b)).catch(() => {});
  };
  mr.start(500);
  // 공유를 끝냈다(크롬의 '공유 중지' · 탭 닫힘) — 거기까지 저장
  track.addEventListener('ended', () => void stopDisplay().then(onEnd));
  const r = await send<RecState | { error: string }>({ t: 'recStarted', ...(target?.id != null ? { tabId: target.id } : {}), w, h });
  if ('error' in r) {
    cur = null;
    mr.stop();
    stream.getTracks().forEach((t) => t.stop());
    await clearChunks();
    return r;
  }
  connect(rec);
  rec.ping = window.setInterval(() => rec.port?.postMessage('ping'), 20_000);
  return r;
}

/** service worker 와 이어 둔다 — 패널이 닫히면 끊겨 service worker 가 저장한다. service worker 가 다시 뜨면 다시 잇는다 */
function connect(rec: Rec): void {
  rec.port = chrome.runtime.connect({ name: 'rec' });
  rec.port.onDisconnect.addListener(() => {
    rec.port = null;
    if (cur === rec && !rec.stopping) connect(rec);
  });
}

/** 멈추고 조각을 다 넣은 뒤 service worker 에 저장을 맡긴다 */
export function stopDisplay(): Promise<RecState | { error: string }> {
  const rec = cur;
  if (!rec) return Promise.resolve({ on: false });
  rec.stopping ??= (async () => {
    const short = MIN_MS - (performance.now() - rec.started);
    if (short > 0) await new Promise((ok) => setTimeout(ok, short));
    const ms = Math.round(performance.now() - rec.started);
    await new Promise<void>((ok) => {
      if (rec.mr.state === 'inactive') return ok();
      rec.mr.addEventListener('stop', () => ok(), { once: true });
      rec.mr.stop();
    });
    rec.stream.getTracks().forEach((t) => t.stop());
    await rec.writes;
    clearInterval(rec.ping);
    const r = await send<RecState | { error: string }>({ t: 'recFinish', ms });
    cur = null;
    rec.port?.disconnect();
    return r;
  })();
  return rec.stopping;
}

/* 단축키 · 메뉴로 멈추기 — service worker 가 묻는다. 녹화하는 패널만 답한다 */
chrome.runtime.onMessage.addListener((m: { to?: string; t?: string }, _s, reply) => {
  if (m?.to !== 'panel' || m.t !== 'recStop' || !cur) return false;
  stopDisplay().then(reply, (e: Error) => reply({ error: e.message }));
  return true;
});
