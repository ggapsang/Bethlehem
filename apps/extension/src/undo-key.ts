/// <reference types="chrome" />
/* 되돌리기 — 패널 쪽. Ctrl+Z(맥은 ⌘Z)로 지금 사이트에서 마지막으로 지운 Comment · 바꾼 완료 하나를 되돌린다 (service worker 의 undo.ts)
 *   입력 칸 · 글 상자 · 메모 편집기(contenteditable) 안에서는 가로채지 않는다 — 글자 되돌리기가 그대로 된다
 *   페이지(content script)에는 걸지 않는다 — 그 사이트의 되돌리기를 깨지 않게. 페이지 창에서 한 것도 패널에서 되돌린다 */
import type { ToWorker } from './shared';
import type { Undone } from './undo';

const TEXT: Record<Undone['k'], string> = { remove: '삭제를 되돌렸습니다', done: '완료를 되돌렸습니다', move: '답글로 넣기를 되돌렸습니다' };

export function initUndo(o: { send: <T>(m: ToWorker) => Promise<T>; say: (text: string) => void; site: () => string }): void {
  let clear: ReturnType<typeof setTimeout> | undefined;
  addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.defaultPrevented) return;
    // 한글 입력 상태면 key 가 'ㅋ' 일 수 있다 — 그때는 자리(code)로
    if (e.key.toLowerCase() !== 'z' && !(e.code === 'KeyZ' && !/^[\x20-\x7e]$/.test(e.key))) return;
    const t = e.target as HTMLElement | null;
    if (t?.isContentEditable || t?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    e.preventDefault();
    const site = o.site();
    if (!site || e.repeat) return;
    // service worker 가 처리 중 예외를 만나면 { error } 로 답한다(거절이 아니다) — 되돌리지 못한 것. 되돌릴 것은 쌓인 채 남는다(undo.ts)
    void o
      .send<Undone | { error: string } | null>({ t: 'undo', site })
      .then((r) => {
        if (!r) return; // 되돌릴 것이 없다
        if ('error' in r) return void console.warn('테라리움: 되돌리지 못했다 — 되돌릴 것은 그대로 남아 있다', { site, error: r.error });
        const text = TEXT[r.k];
        if (!text) return void console.warn('테라리움: 되돌리기 응답을 알 수 없다', { site, reply: r });
        o.say(text);
        clearTimeout(clear);
        clear = setTimeout(() => document.getElementById('msg')?.textContent === text && o.say(''), 3000);
      })
      .catch((x: Error) => console.warn('테라리움: 되돌리기를 보내지 못했다', { site, error: x?.message ?? x }));
  });
}
