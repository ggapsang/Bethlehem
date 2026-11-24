/* 스테이지(부모) ↔ 에이전트(품은 화면 안) 메시지 — docs/ARCHITECTURE.md §6
 * 폴더 화면(srcdoc iframe)과 URL 화면(Electron webview)이 같은 메시지를 쓴다.
 *   iframe  : parent.postMessage / contentWindow.postMessage
 *   webview : 에이전트 → window.postMessage → preload → sendToHost, 반대로 webview.send → preload → window.postMessage
 * 봉투: 부모가 보내는 것은 { __terrHost: msg }, 에이전트가 보내는 것은 { __terrAgent: msg }
 */
import type { Fingerprint, Region, Step } from '@core';

export interface AnchorIn {
  id: string;
  fp: Fingerprint;
  region?: Region;
}

/** [x, y, w, h, 보임(0/1), 배경(0 밝음 · 1 어두움)] — 화면 뷰포트 좌표 */
export type RectTuple = [number, number, number, number, number, number];

export interface Picked {
  fp: Fingerprint;
  region?: Region;
  rect: [number, number, number, number];
  label: string;
  trail: string[];
  props: Record<string, string>;
  path: Step[];
  html: string;
}

export type HostMsg =
  | { type: 'anchors'; list: AnchorIn[] }
  | { type: 'picking'; on: boolean }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'hover'; x: number; y: number; rid: number }
  | { type: 'pick'; x: number; y: number; rid: number }
  | { type: 'pickRect'; x: number; y: number; w: number; h: number; rid: number }
  | { type: 'pickUp'; rid: number }
  | { type: 'pickDown'; rid: number }
  | { type: 'reveal'; fp: Fingerprint; region?: Region; steps: Step[]; quick: boolean; rid: number }
  | { type: 'setPath'; steps: Step[] }
  /** 화면 녹화 중 — 포인터 · 키 입력을 알려 달라 (조작 표시) */
  | { type: 'trace'; on: boolean }
  /** 피커 위 휠 — 화면을 굴린다 (화면은 다른 출처라 테라리움이 직접 굴리지 못한다) */
  | { type: 'scroll'; dx: number; dy: number }
  /** 스테이지 배율 — 화면이 줄어 보이는 만큼 캔버스(3D)를 덜 그리게 devicePixelRatio 를 맞춘다 */
  | { type: 'scale'; s: number }
  /** 마우스가 테라리움 쪽에 있다 — 다음에 화면 안에서 움직이면 다시 'enter' 를 알린다 */
  | { type: 'pointerOut' };

export type AgentMsg =
  | { type: 'ready'; url: string; title: string }
  | { type: 'nav'; url: string }
  | { type: 'frame'; rects: Record<string, RectTuple> }
  | { type: 'key'; phase: 'down' | 'up'; key: string; ctrl: boolean; shift: boolean; meta: boolean; alt: boolean; repeat: boolean; typing: boolean }
  | { type: 'reply'; rid: number; data: unknown }
  /** 마우스가 밖에서 화면 안으로 들어왔다 — 화면이 다른 프로세스면 테라리움 쪽 요소는 떠났다는 신호(pointerleave)를 못 받는다 */
  | { type: 'enter'; x: number; y: number }
  /** 조작 — 화면 뷰포트 좌표. key 는 보일 글자(조합이면 "Ctrl+S"), text 는 이어 친 글자인지 */
  | { type: 'input'; ev: 'move' | 'down' | 'up' | 'key'; x: number; y: number; key?: string; text?: boolean };
