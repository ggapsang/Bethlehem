/// <reference types="chrome" />
/* 테라리움 확장 — offscreen 문서: 탭 녹화
 * service worker 가 tabCapture 로 받은 스트림 id 를 넘기면 그 탭을 webm 으로 담는다.
 * 비트레이트 · 최대 폭은 테라리움 프로그램과 같다(stage/record.ts). 커서 · 클릭 · 키는 content script 가 페이지 위에 그려 함께 찍힌다 */
import { bitrateFor } from '@manna/stage/record';
import { putBlob } from './db';
import { sha256, type ToOffscreen } from './shared';

const MIN_MS = 600;
let rec: { mr: MediaRecorder; chunks: Blob[]; stream: MediaStream; started: number; w: number; h: number; type: string } | null = null;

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
  const chunks: Blob[] = [];
  mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  mr.start(500);
  rec = { mr, chunks, stream, started: performance.now(), w, h, type };
  return { ok: true };
}

async function stop(): Promise<{ clip: { sha: string; type: string; ms: number; w: number; h: number } }> {
  const r = rec;
  if (!r) throw new Error('녹화 중이 아닙니다.');
  rec = null;
  // 켜자마자 멈추면 담긴 프레임이 없다 — 조금은 담고 멈춘다 (프로그램과 같다)
  const short = MIN_MS - (performance.now() - r.started);
  if (short > 0) await new Promise((ok) => setTimeout(ok, short));
  for (const until = performance.now() + 3000; !r.chunks.length && r.mr.state === 'recording' && performance.now() < until; ) {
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
  const blob = new Blob(r.chunks, { type: 'video/webm' });
  if (!blob.size) throw new Error('녹화된 내용이 없습니다.');
  const sha = await sha256(await blob.arrayBuffer());
  await putBlob({ sha, type: 'video/webm', data: blob });
  return { clip: { sha, type: 'video/webm', ms, w: r.w, h: r.h } };
}

chrome.runtime.onMessage.addListener((m: ToOffscreen, _s, reply) => {
  if (m?.to !== 'offscreen') return false;
  (m.t === 'start' ? start(m.streamId, m.w, m.h) : stop()).then(reply, (e: Error) => reply({ error: e.message }));
  return true;
});
