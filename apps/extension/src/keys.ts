/* 테라리움 확장 — 녹화 중 키 표시
 * 탭 녹화는 그려진 탭을 찍는다 — 누른 키를 페이지 위에 그려 영상에 함께 담는다.
 * 모양 · 동작은 프로그램의 조작 표시(packages/manna/src/stage/Trace.tsx · agent.ts)와 같다:
 *   이어 친 글자는 한 칸에 모으고("hello"), 조합 · 특수 키는 따로("Ctrl+S", "Enter", "←"). 칸은 2.6초 뒤 사라지고 5개까지.
 * 비밀번호 칸에 친 글자는 • 로 가린다. 녹화할 때만 붙이고 멈추면 떼어 낸다 — 의견용 화면 찍기에는 나오지 않는다.
 * 스타일은 모두 인라인 — 페이지 문서에 붙여도 사이트 CSS 를 건드리지 않는다. */

const KEEP_MS = 2600;
const TYPING_GAP_MS = 1200;
const MAX_CHIPS = 5;
const KEY_NAME: Record<string, string> = { ' ': 'Space', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc' };
const SKIP = /^(Control|Shift|Alt|Meta|CapsLock|Process|Unidentified|Dead)$/;

const BOX_CSS =
  'all:initial;position:fixed;left:16px;bottom:16px;z-index:2147483647;pointer-events:none;display:flex;flex-wrap:wrap;gap:6px;max-width:70%;';
const CHIP_CSS =
  'all:initial;display:inline-block;padding:6px 12px;border-radius:8px;background:rgb(17 17 17 / .82);color:#fff;' +
  'font:600 18px/1.2 ui-monospace,"Cascadia Mono",Consolas,monospace;white-space:pre;box-shadow:0 2px 8px rgb(0 0 0 / .3);transition:opacity .3s;pointer-events:none;';

let box: HTMLElement | null = null;
let typing: { el: HTMLElement; at: number } | null = null;
const timers = new Set<number>();

const later = (fn: () => void, ms: number) => {
  const id = window.setTimeout(() => (timers.delete(id), fn()), ms);
  timers.add(id);
  return id;
};

/** 비밀번호 칸 — shadow DOM 안의 칸도 (window 에서는 호스트로 바뀌어 보이므로 composedPath 의 맨 앞) */
function secret(e: KeyboardEvent): boolean {
  const t = (e.composedPath()[0] ?? e.target) as Element | null;
  return !!t && t.tagName === 'INPUT' && (t as HTMLInputElement).type === 'password';
}

function fade(el: HTMLElement): void {
  const prev = Number(el.dataset.t);
  if (prev) (clearTimeout(prev), timers.delete(prev));
  el.style.opacity = '1';
  el.dataset.t = String(later(() => {
    el.style.opacity = '0';
    later(() => el.remove(), 300);
  }, KEEP_MS));
}

function chip(text: string): HTMLElement | null {
  if (!box) return null;
  const el = document.createElement('span');
  el.style.cssText = CHIP_CSS;
  el.textContent = text;
  box.append(el);
  while (box.children.length > MAX_CHIPS) box.firstElementChild!.remove();
  fade(el);
  return el;
}

function onKey(e: KeyboardEvent): void {
  if (!box || SKIP.test(e.key)) return;
  const now = Date.now();
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const ch = secret(e) ? '•' : e.key;
    if (typing?.el.isConnected && now - typing.at < TYPING_GAP_MS) {
      typing.el.textContent += ch;
      typing.at = now;
      return fade(typing.el);
    }
    const el = chip(ch);
    typing = el ? { el, at: now } : null;
    return;
  }
  if (e.repeat && e.key !== 'Backspace') return;
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta'].filter(Boolean);
  // 비밀번호 칸에서 Alt 로 친 글자도 가린다 (Ctrl+A 같은 단축키는 그대로)
  const name = KEY_NAME[e.key] ?? (e.key.length === 1 ? (secret(e) && !e.ctrlKey && !e.metaKey ? '•' : e.key.toUpperCase()) : e.key);
  typing = null;
  chip([...mods, name].join('+'));
}

const opts = { capture: true, passive: true } as const;

/** 녹화를 시작할 때 — host 는 content script 의 shadow root(또는 아무 요소) */
export function startKeyOverlay(host: ShadowRoot | HTMLElement): void {
  stopKeyOverlay();
  box = document.createElement('div');
  box.setAttribute('aria-hidden', 'true');
  box.dataset.terrKeys = '';
  box.style.cssText = BOX_CSS;
  host.append(box);
  window.addEventListener('keydown', onKey, opts);
}

/** 녹화를 멈출 때 — 칸 · 타이머 · 리스너를 모두 거둔다 */
export function stopKeyOverlay(): void {
  window.removeEventListener('keydown', onKey, opts);
  for (const id of timers) clearTimeout(id);
  timers.clear();
  box?.remove();
  box = null;
  typing = null;
}
