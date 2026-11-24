/* 화면 부트(boot.ts)와 스테이지 사이에 주고받는 것 */
export interface BootFiles {
  /** [가상 절대 URL, 형식, 내용] — 패키지 파일과 담아 둔 외부 파일 */
  files: [string, string, Uint8Array][];
  /** 열 페이지의 가상 URL */
  entry: string;
  /** shim.js 소스 (함수 식 하나) */
  shim: string;
  /** 에이전트 소스 (IIFE) */
  agent: string;
  /** 화면의 localStorage — 지난번 그 화면이 남긴 것 */
  storage?: Record<string, string> | null;
  /** 스테이지 배율 — 에이전트가 처음부터 devicePixelRatio 를 맞춘다 (화면 스크립트가 처음에 한 번만 읽는 경우) */
  scale?: number;
}
