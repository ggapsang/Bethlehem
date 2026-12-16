/// <reference types="chrome" />
/* 테라리움 확장 — offscreen 문서: 탭 녹화
 * service worker 가 tabCapture 로 받은 스트림 id 를 넘기면 그 탭을 webm 으로 담는다.
 * 비트레이트 · 최대 폭은 테라리움 프로그램과 같다(stage/record.ts). 커서 · 클릭 · 키는 content script 가 페이지 위에 그려 함께 찍힌다.
 *
 * 조각은 받는 대로 recdb 에 — 메모리에 모아 두면 긴 녹화에서 모자라거나(RangeError) offscreen 이 죽을 때 녹화를 통째로 잃는다.
 * 멈추면 조각을 다 넣은 뒤 길이 · 크기만 돌려준다. 클립 저장(조금씩 해시 · 저장 · Comment)은 service worker 가 화면 공유 녹화와 같은 길로 */
import { bitrateFor } from '@manna/stage/record';
import { errText } from './log';
import { addChunk, SLICE_MS } from './recdb';
import type { ToOffscreen } from './shared';

const MIN_MS = 600;
let rec: { mr: MediaRecorder; stream: MediaStream; started: number; w: number; h: number; got: number; writes: Promise<void>; fails: number } | null = null;

const pickMime = () => ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m)) ?? 'video/webm';

async function start(streamId: string, tw: number, th: number): Promise<{ ok: true }> {
  if (rec) throw new Error('이미 녹화 중입니다.');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId, minWidth: tw, maxWidth: tw, minHeight: th, maxHeight: th, maxFrameRate: 30 } },
  } as unknown as MediaStreamConstraints);
  const s = stream.getVideoTracks()[0].getSettings();
  const w = s.width ?? tw;
  const h = s.height ?? th;
  const type = pickMime();
  const mr = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: bitrateFor(w, h) });
  const r = { mr, stream, started: performance.now(), w, h, got: 0, writes: Promise.resolve(), fails: 0 };
  mr.ondataavailable = (e) => {
    if (!e.data.size) return;
    const b = e.data;
    const i = r.got++;
    // 차례대로 넣는다. 못 넣은 조각은 그 자리가 빈다(그 뒤가 재생되지 않을 수 있다) — 남기고 센다
    r.writes = r.writes.then(() =>
      addChunk(b).catch((err) => {
        r.fails++;
        console.warn('테라리움: 탭 녹화 조각을 넣지 못했다', { i, size: b.size, err: errText(err) });
      }),
    );
  };
  mr.start(SLICE_MS);
  rec = r;
  return { ok: true };
}

async function stop(): Promise<{ ms: number; w: number; h: number; chunks: number; fails: number }> {
  const r = rec;
  if (!r) throw new Error('녹화 중이 아닙니다.');
  rec = null;
  // 켜자마자 멈추면 담긴 프레임이 없다 — 조금은 담고 멈춘다 (프로그램과 같다)
  const short = MIN_MS - (performance.now() - r.started);
  if (short > 0) await new Promise((ok) => setTimeout(ok, short));
  for (const until = performance.now() + 3000; !r.got && r.mr.state === 'recording' && performance.now() < until; ) {
    r.mr.requestData();
    await new Promise((ok) => setTimeout(ok, 150));
  }
  const ms = Math.round(performance.now() - r.started);
  await new Promise<void>((ok) => {
    r.mr.onstop = () => ok();
    if (r.mr.state === 'inactive') ok();
    else r.mr.stop();
  });
  r.stream.getTracks().forEach((t) => t.stop());
  await r.writes;
  if (r.fails) console.warn('테라리움: 탭 녹화 — 넣지 못한 조각', { fails: r.fails, chunks: r.got });
  return { ms, w: r.w, h: r.h, chunks: r.got, fails: r.fails };
}

chrome.runtime.onMessage.addListener((m: ToOffscreen, _s, reply) => {
  if (m?.to !== 'offscreen') return false;
  (m.t === 'start' ? start(m.streamId, m.w, m.h) : stop()).then(reply, (e: Error) => {
    console.warn(`테라리움: offscreen 녹화 ${m.t}`, e.message);
    reply({ error: e.message });
  });
  return true;
});
