/* 클립보드 · 파일로 꺼내기 — 패널 카드 · 답글 · 캡처 보기 · 페이지 창의 그림 · 영상
 *
 * 그림 — navigator.clipboard.write 로 image/png 하나 (JPEG · WebP 등은 PNG 로 바꿔서). 크롬의 웹 클립보드는 text/plain · text/html · image/png 와
 *   "web " 이 붙은 사용자 형식만 받는다 — 붙여 넣는 쪽(Jira · Slack · 문서 편집기 · 그림판)은 image/png 를 그림으로 받는다.
 * 영상 — 웹 클립보드에는 파일을 넣을 수 없다(video/webm 도 파일 목록도 받지 않는다). 그래서 두 가지:
 *   ① 지금 장면을 그림(PNG)으로 복사 ② 영상 파일 단추 — 끌어서 탐색기 · 바탕화면 · 파일을 받는 앱에 놓으면 그 파일이 생기고(DownloadURL),
 *   누르면 파일로 저장한다. 그 파일을 Jira 첨부 · Slack 에 끌어 놓는다.
 * 실패는 console.warn('테라리움: …') — 화면에는 단추가 잠깐 붉어질 뿐 */

/** 이 문서에서 그림 복사를 쓸 수 있는가 — 보안 맥락(https · 확장 페이지)에만 navigator.clipboard 가 있다 */
export const canCopy = (): boolean => typeof ClipboardItem !== 'undefined' && typeof navigator !== 'undefined' && !!navigator.clipboard?.write && (globalThis as { isSecureContext?: boolean }).isSecureContext !== false;

/** 그림 → PNG (이미 PNG 면 그대로) */
export async function toPng(b: Blob): Promise<Blob> {
  if (b.type === 'image/png') return b;
  const bmp = await createImageBitmap(b);
  const cv = new OffscreenCanvas(bmp.width, bmp.height);
  cv.getContext('2d')!.drawImage(bmp, 0, 0);
  bmp.close();
  return cv.convertToBlob({ type: 'image/png' });
}

const why = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** 그림을 클립보드에 (image/png). get 은 누른 순간에 부른다 — 바꾸는 동안에도 클릭의 허락이 이어지게 ClipboardItem 에 약속으로 넘긴다 */
export async function copyPng(get: () => Promise<Blob>, what: Record<string, unknown>): Promise<boolean> {
  if (!canCopy()) {
    console.warn('테라리움: 이 페이지에서는 클립보드에 그림을 넣을 수 없다(보안 맥락 아님 · ClipboardItem 없음)', what);
    return false;
  }
  try {
    const png = get().then(toPng);
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    return true;
  } catch (e) {
    console.warn('테라리움: 그림을 클립보드에 넣지 못했다', what, why(e));
    return false;
  }
}

/** 영상의 지금 장면 → PNG */
export async function framePng(v: HTMLVideoElement): Promise<Blob> {
  // 아직 한 장면도 읽지 않았으면(재생 전 · preload=metadata) 첫 장면을 기다린다 — 3초까지
  if (v.readyState < 2) {
    v.preload = 'auto';
    await new Promise<void>((ok) => {
      const t = setTimeout(ok, 3000);
      v.addEventListener('loadeddata', () => (clearTimeout(t), ok()), { once: true });
      if (v.networkState === v.NETWORK_IDLE || v.networkState === v.NETWORK_EMPTY) v.load();
    });
  }
  if (v.readyState < 2 || !v.videoWidth || !v.videoHeight) throw new Error(`영상 장면이 아직 없다 (readyState ${v.readyState}, ${v.videoWidth}×${v.videoHeight})`);
  const cv = new OffscreenCanvas(v.videoWidth, v.videoHeight);
  cv.getContext('2d')!.drawImage(v, 0, 0);
  return cv.convertToBlob({ type: 'image/png' });
}

/** 파일 이름에 쓸 수 없는 글자 → _ */
export const safeFile = (s: string) => s.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'file';
const extOf = (type: string) => (type.split('/')[1] ?? 'bin').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'bin';
export const fileName = (base: string, type: string) => `${safeFile(base)}.${extOf(type)}`;

/** 파일로 저장 — 내려받기 (확장 페이지 · 페이지 어디서든) */
export function saveFile(blob: Blob, name: string): void {
  const u = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = u;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 60_000);
}

/** 끌어서 파일로 — 크롬의 DownloadURL(형식:이름:주소). 놓은 곳(탐색기 · 바탕화면)에 그 파일이 생긴다. url 은 살아 있는 blob: 주소 */
export function dragFile(el: HTMLElement, get: () => { url: string; name: string; type: string } | null): void {
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    e.stopPropagation();
    const f = get();
    if (!f || !e.dataTransfer) {
      console.warn('테라리움: 끌어 낼 영상 파일이 아직 없다', { file: f?.name });
      return e.preventDefault();
    }
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('DownloadURL', `${f.type}:${f.name}:${f.url}`);
    e.dataTransfer.setData('text/plain', f.name);
  });
}

/** 단추를 잠깐 성공 · 실패로 */
export function flash(b: HTMLElement, ok: boolean): void {
  b.classList.remove('is-ok', 'is-err');
  b.classList.add(ok ? 'is-ok' : 'is-err');
  b.dataset.copied = ok ? '1' : '0';
  setTimeout(() => b.classList.remove('is-ok', 'is-err'), 1400);
}

const svg = (body: string) => `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
/** 복사 — 두 겹 네모 */
export const COPY_ICON = svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5V3A1.5 1.5 0 0 0 9 1.5H3.5A1.5 1.5 0 0 0 2 3v5.5A1.5 1.5 0 0 0 3.5 10H4"/>');
/** 파일 — 아래 화살표와 받침 */
export const FILE_ICON = svg('<path d="M8 2.5v7.5"/><path d="M4.75 7 8 10.25 11.25 7"/><path d="M2.5 11.5v1a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-1"/>');
