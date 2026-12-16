/// <reference types="chrome" />
/* 테라리움 확장 — 녹화 입력 표시 (content script, 녹화하는 탭의 모든 프레임)
 *
 * 디자인 "녹화 입력 표시 · C 가운데 알약": 아래 가운데에 반투명 알약 하나 — 왼쪽은 키(키캡 모양, 최근 5개 · 방금 것 강조 · 지난 것 흐리게,
 * 누르고 있는 수정키는 초록 키캡, 친 글자는 한 묶음 · 한글 IME 글자 포함), 오른쪽은 늘 보이는 마우스(왼쪽 · 오른쪽 단추 · 휠 — 쓰는 부분에 불).
 * 페이지 위에는 커서 · 누른 자리 고리 · 작은 마우스 · 끌기 길. 녹화하는 동안 내내(아무 입력이 없어도) 알약이 보인다.
 *
 *   - 보이기만 한다: 사이트 이벤트를 막지도(preventDefault · stopPropagation) 바꾸지도 않는다. 키보드 단축키를 멈춘 사이트도 그대로 보인다
 *   - 켠 사이트에는 document_start 로 미리 들어와(등록 — background syncNow) 페이지 스크립트보다 먼저 듣는다:
 *     사이트가 window 캡처 단계에서 stopImmediatePropagation 해도 보인다. 녹화 중이 아닐 때는 듣기만 하고 아무것도 하지 않는다
 *   - 켜지 않은 사이트 · 나중에 생긴 프레임은 녹화를 시작할 때 service worker 가 넣는다(모든 프레임)
 *   - 프레임 안의 입력은 그 프레임의 이 스크립트가 받아 부모 프레임으로(MessageChannel) 올리고, 부모가 프레임 자리만큼 좌표를 옮겨
 *     맨 위 프레임까지 — 맨 위 프레임만 그린다
 *   - 비밀번호 칸의 글자는 • 로
 * 그리는 것은 모두 닫힌 shadow root 안 — 사이트 CSS 와 섞이지 않는다.
 */
import css from './trace.css?inline';
import type { ToWorker } from './shared';

type Self = { off(): void; alive(): boolean };
const g = window as unknown as { __terrTrace?: Self };

const warn = (tag: string, ...v: unknown[]) => console.warn(`테라리움: ${tag}`, ...v);
const alive = () => {
  try {
    return !!chrome.runtime?.id;
  } catch {
    return false;
  }
};

/** 프레임 사이로 오가는 입력 — 좌표는 그 프레임 화면 기준 */
type PEv = { k: 'p'; type: string; x: number; y: number; buttons: number; detail: number };
type WEv = { k: 'w'; x: number; y: number; dx: number; dy: number; mode: number };
type KEv = { k: 'k'; down: boolean; key: string; code: string; ctrl: boolean; alt: boolean; shift: boolean; meta: boolean; repeat: boolean; composing: boolean; secret: boolean };
type CEv = { k: 'c'; type: 'start' | 'update' | 'end'; data: string; secret: boolean };
type TEv = { k: 't'; data: string; secret: boolean };
type Ev = PEv | WEv | KEv | CEv | TEv | { k: 'blur' };

if (g.__terrTrace?.alive()) {
  // 이미 듣고 있다(등록된 document_start 스크립트 · 앞서 넣은 것) — 먼저 단 듣기를 그대로 둔다
} else {
  g.__terrTrace?.off();
  start();
}

function start(): void {
  const TOP = window === window.top;
  let on = false;
  /** 마지막 포인터 자리 — 녹화 전에도 모아 둔다(켜자마자 커서를 그 자리에) */
  let last: { x: number; y: number } | null = null;

  /* ── 듣기 — 모든 프레임. 막지 않는다(passive) ─────────────────────── */
  const opts = { capture: true, passive: true } as const;
  const target = (e: Event) => (e.composedPath()[0] ?? e.target) as Element | null;
  const secretOf = (e: Event) => {
    const t = target(e);
    return !!t && t.tagName === 'INPUT' && (t as HTMLInputElement).type === 'password';
  };
  const emit = (ev: Ev) => (TOP ? draw(ev) : up(ev));

  const onPtr = (e: PointerEvent | MouseEvent) => {
    last = { x: e.clientX, y: e.clientY };
    if (on) emit({ k: 'p', type: e.type, x: e.clientX, y: e.clientY, buttons: e.buttons, detail: e.detail });
  };
  const onWheel = (e: WheelEvent) => {
    last = { x: e.clientX, y: e.clientY };
    if (on) emit({ k: 'w', x: e.clientX, y: e.clientY, dx: e.deltaX, dy: e.deltaY, mode: e.deltaMode });
  };
  const onKey = (e: KeyboardEvent) => {
    if (!on) return;
    emit({ k: 'k', down: e.type === 'keydown', key: e.key ?? '', code: e.code ?? '', ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, repeat: e.repeat, composing: e.isComposing || e.key === 'Process', secret: secretOf(e) });
  };
  const onComp = (e: CompositionEvent) => {
    if (on) emit({ k: 'c', type: e.type === 'compositionstart' ? 'start' : e.type === 'compositionend' ? 'end' : 'update', data: e.data ?? '', secret: secretOf(e) });
  };
  const onInput = (e: Event) => {
    if (!on || !(e instanceof InputEvent) || e.isComposing || e.inputType !== 'insertText' || !e.data) return;
    emit({ k: 't', data: e.data, secret: secretOf(e) });
  };
  const onBlur = (e: FocusEvent) => {
    if (on && TOP && e.target === window) emit({ k: 'blur' });
  };
  /** 프레임이 새로 열렸다 — 그 프레임에도 이 스크립트를 넣어 달라고(service worker 가 모든 프레임에 다시, 이미 있으면 그대로) */
  let askT = 0;
  const onLoad = (e: Event) => {
    if (!on || !(e.target instanceof HTMLIFrameElement || e.target instanceof HTMLFrameElement)) return;
    clearTimeout(askT);
    askT = window.setTimeout(() => {
      chrome.runtime.sendMessage({ t: 'traceFrames' } satisfies ToWorker).catch((x: Error) => warn('녹화 입력 표시 — 새 프레임에 넣어 달라고 하지 못했다', x?.message ?? x, location.href));
    }, 150);
  };
  const ptrTypes = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'mouseup'] as const;
  const keyTypes = ['keydown', 'keyup'] as const;
  const compTypes = ['compositionstart', 'compositionupdate', 'compositionend'] as const;
  for (const t of ptrTypes) addEventListener(t, onPtr, opts);
  addEventListener('wheel', onWheel, opts);
  for (const t of keyTypes) addEventListener(t, onKey, opts);
  for (const t of compTypes) addEventListener(t, onComp, opts);
  addEventListener('input', onInput, opts);
  addEventListener('blur', onBlur, opts);
  addEventListener('message', onMessage, opts);
  document.addEventListener('load', onLoad, opts);

  /* ── 아래 프레임 → 위 프레임 (MessageChannel — 페이지에 보이는 것은 처음 잇는 한 번뿐) ── */
  let upPort: MessagePort | null = null;
  let queue: Ev[] = [];
  let hello = 0;
  let tries = 0;
  function up(ev: Ev): void {
    if (upPort) return upPort.postMessage(ev);
    queue.push(ev);
    if (queue.length > 60) queue = queue.slice(-60);
  }
  function connectUp(): void {
    if (TOP || upPort || hello) return;
    tries = 0;
    const once = () => {
      if (!on || upPort) return stopHello();
      if (++tries > 12) {
        stopHello();
        return warn('녹화 입력 표시 — 부모 프레임이 답하지 않아(테라리움을 넣지 못한 프레임) 이 프레임의 입력은 영상에 보이지 않는다', { frame: location.href });
      }
      const ch = new MessageChannel();
      ch.port1.onmessage = (m) => {
        if (m.data !== 'ack' || upPort) return;
        upPort = ch.port1;
        stopHello();
        for (const ev of queue.splice(0)) upPort.postMessage(ev);
      };
      try {
        parent.postMessage({ __terrTrace: 'hello' }, '*', [ch.port2]);
      } catch (e) {
        warn('녹화 입력 표시 — 부모 프레임에 잇지 못했다', (e as Error)?.message ?? e, location.href);
      }
    };
    once();
    hello = window.setInterval(once, 500);
  }
  function stopHello(): void {
    clearInterval(hello);
    hello = 0;
  }
  function disconnectUp(): void {
    stopHello();
    upPort?.close();
    upPort = null;
    queue = [];
  }

  /** 아래 프레임이 잇자고 한다 — 녹화 중이 아니어도 받아 둔다(어느 쪽이 먼저 켜질지 모른다) */
  const kids = new Set<MessagePort>();
  function onMessage(e: MessageEvent): void {
    const d = e.data as { __terrTrace?: string } | null;
    if (!d || typeof d !== 'object' || d.__terrTrace !== 'hello' || !e.ports?.[0]) return;
    const fr = frameOf(e.source);
    if (!fr) return void warn('녹화 입력 표시 — 잇자고 한 프레임을 이 문서에서 찾지 못했다(닫힌 shadow DOM 안의 프레임?) — 그 프레임의 입력은 보이지 않는다', { here: location.href });
    const port = e.ports[0];
    kids.add(port);
    port.onmessage = (m) => fromChild(fr, m.data as Ev);
    port.postMessage('ack');
  }
  function frameOf(src: MessageEventSource | null): HTMLIFrameElement | HTMLFrameElement | null {
    if (!src) return null;
    const look = (root: Document | ShadowRoot): HTMLIFrameElement | HTMLFrameElement | null => {
      for (const f of Array.from(root.querySelectorAll<HTMLIFrameElement | HTMLFrameElement>('iframe, frame'))) if (f.contentWindow === src) return f;
      for (const el of Array.from(root.querySelectorAll('*'))) if (el.shadowRoot) {
        const f = look(el.shadowRoot);
        if (f) return f;
      }
      return null;
    };
    return look(document);
  }
  /** 프레임 안 좌표 → 이 문서 좌표 (프레임의 테두리 · 안쪽 여백만큼) */
  function fromChild(fr: HTMLIFrameElement | HTMLFrameElement, ev: Ev): void {
    if (!on || !ev || typeof ev !== 'object') return;
    if (ev.k === 'p' || ev.k === 'w') {
      const r = fr.getBoundingClientRect();
      const cs = getComputedStyle(fr);
      ev.x += r.left + fr.clientLeft + (parseFloat(cs.paddingLeft) || 0);
      ev.y += r.top + fr.clientTop + (parseFloat(cs.paddingTop) || 0);
      last = { x: ev.x, y: ev.y };
    }
    emit(ev);
  }

  /* ── 그리기 — 맨 위 프레임만 ───────────────────────────────────── */
  const MOUSE = (cls: string, w: number, h: number) =>
    `<svg class="${cls}" width="${w}" height="${h}" viewBox="0 0 40 60" aria-hidden="true"><rect class="b" x="2" y="2" width="36" height="56" rx="18"/><path class="l" d="M19 3.4 C9.6 4 3.2 10.8 3.2 20 V25 H19 Z"/><path class="r" d="M21 3.4 C30.4 4 36.8 10.8 36.8 20 V25 H21 Z"/><path class="ln" d="M20 3 V25 M3 25 H37"/><rect class="w" x="16" y="8" width="8" height="13" rx="4"/></svg>`;
  const ARROW = '<svg width="34" height="24" viewBox="0 0 34 24" aria-hidden="true"><path d="M2 12 H8 M11 12 H15" stroke="#8CC152" stroke-width="2.4" stroke-linecap="round" opacity=".55"/><path d="M18 12 H30 M25 6 L31 12 L25 18" stroke="#8CC152" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHEV = (down: boolean) =>
    `<svg width="18" height="30" viewBox="0 0 18 30" aria-hidden="true" style="transform:${down ? 'none' : 'scaleY(-1)'}"><path d="M3 3 L9 8 L15 3" stroke="#8CC152" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round" opacity=".4"/><path d="M3 12 L9 17 L15 12" stroke="#8CC152" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round" opacity=".7"/><path d="M3 21 L9 26 L15 21" stroke="#8CC152" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const SIDE = (right: boolean) => `<svg width="30" height="18" viewBox="0 0 30 18" aria-hidden="true" style="transform:${right ? 'none' : 'scaleX(-1)'}"><path d="M3 3 L8 9 L3 15 M12 3 L17 9 L12 15 M21 3 L26 9 L21 15" stroke="#8CC152" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const CURSOR = '<svg width="24" height="24" viewBox="0 0 22 22" aria-hidden="true"><path d="M3 2 L3 18 L7.5 13.8 L10.6 20.5 L13.4 19.2 L10.4 12.6 L16.5 12.6 Z" fill="#111111" stroke="#FFFFFF" stroke-width="1.5" stroke-linejoin="round"/></svg>';

  type Ui = {
    host: HTMLElement; layer: HTMLElement; pill: HTMLElement; krow: HTMLElement; mw: HTMLElement; ms: SVGElement; cue: HTMLElement;
    cur: HTMLElement; ring: HTMLElement; tag: HTMLElement; dot: HTMLElement; path: SVGSVGElement; line: SVGPathElement; line2: SVGPathElement;
  };
  let ui: Ui | null = null;
  function build(): Ui | null {
    const de = document.documentElement;
    if (!de) return null;
    const host = document.createElement('terrarium-rec');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;display:block';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>${css}</style><div class="layer">
<svg class="path" width="1" height="1" hidden><path class="p0" stroke="#0F1714" stroke-width="6" stroke-linecap="round" opacity=".35" fill="none"/><path class="p1" stroke="#8CC152" stroke-width="3.5" stroke-dasharray="10 8" stroke-linecap="round" fill="none"/></svg>
<span class="dot0" hidden></span><span class="ring" hidden></span><span class="tag" hidden>${MOUSE('', 14.7, 22)}</span><span class="cur" hidden>${CURSOR}</span>
<div class="pill"><span class="krow"></span><span class="sep"></span><span class="mc"><span class="mw" hidden></span>${MOUSE('ms', 38.7, 58)}<span class="cue"></span></span></div></div>`;
    de.append(host);
    const q = <T extends Element>(s: string) => root.querySelector(s) as T;
    return {
      host, layer: q('.layer'), pill: q('.pill'), krow: q('.krow'), mw: q('.mw'), ms: q('svg.ms'), cue: q('.cue'),
      cur: q('.cur'), ring: q('.ring'), tag: q('.tag'), dot: q('.dot0'), path: q('svg.path'), line: q('.p0'), line2: q('.p1'),
    };
  }
  const place = (e: HTMLElement, x: number, y: number) => (e.style.transform = `translate(${x}px, ${y}px)`);
  const at = (e: HTMLElement) => {
    const m = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(e.style.transform);
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
  };

  /* 마우스 — 누른 단추(비트), 누른 자리, 끌기, 지금 보이는 동작(뗀 뒤 잠깐 남는다) */
  type Act = 'l' | 'r' | 'm' | 'dbl' | 'drag' | 'wu' | 'wd' | 'wl' | 'wr';
  const LABEL: Record<Act, string> = { l: '왼쪽 클릭', r: '오른쪽 클릭', m: '가운데 클릭', dbl: '더블 클릭', drag: '끌기', wu: '휠 ↑', wd: '휠 ↓', wl: '휠 ←', wr: '휠 →' };
  let btn = 0;
  let press: { x: number; y: number } | null = null;
  let act: Act | null = null;
  let actUntil = 0; // 0 = 누르고 있는 동안
  let wheelN = 0;
  let wheelAt = 0;
  const LINGER = 800;

  function drawPtr(p: PEv): void {
    if (!ui) return;
    showCursor(p.x, p.y);
    const prev = btn;
    // mousedown · mouseup 도 같은 비트로 — 포인터 이벤트와 겹쳐도 바뀐 것만 본다
    btn = p.buttons & 7;
    const added = btn & ~prev;
    if (added) {
      const b = added & 1 ? 'l' : added & 2 ? 'r' : 'm';
      if (!prev) {
        press = { x: p.x, y: p.y };
        ui.dot.hidden = true;
        ui.path.toggleAttribute('hidden', true);
        act = b;
      } else if (act !== 'drag') act = b;
      actUntil = 0;
      ringAt(p.x, p.y);
    }
    if (p.type === 'mousedown' && p.detail >= 2 && (act === 'l' || act === 'dbl')) act = 'dbl';
    if (btn & 1 && press && act !== 'drag' && Math.hypot(p.x - press.x, p.y - press.y) > 6) {
      act = 'drag';
      ui.dot.hidden = false;
      place(ui.dot, press.x, press.y);
    }
    if (act === 'drag' && press && btn) {
      ringAt(p.x, p.y);
      line(press, p);
    }
    if (prev && !btn) {
      // 다 뗐다 — 동작 · 고리 · 작은 마우스는 잠깐 남았다가 사라진다
      actUntil = Date.now() + LINGER;
      press = null;
    }
    renderMouse();
  }
  function line(a: { x: number; y: number }, b: { x: number; y: number }): void {
    if (!ui) return;
    ui.path.toggleAttribute('hidden', false);
    ui.path.setAttribute('width', String(innerWidth));
    ui.path.setAttribute('height', String(innerHeight));
    const d = `M${a.x} ${a.y} L${b.x} ${b.y}`;
    ui.line.setAttribute('d', d);
    ui.line2.setAttribute('d', d);
  }
  function ringAt(x: number, y: number): void {
    if (!ui) return;
    ui.ring.hidden = false;
    ui.ring.classList.remove('is-out');
    place(ui.ring, x, y);
    ui.tag.hidden = false;
    ui.tag.classList.remove('is-out');
    place(ui.tag, x + 16, y - 46);
  }
  function showCursor(x: number, y: number): void {
    if (!ui) return;
    ui.cur.hidden = false;
    place(ui.cur, x, y);
  }
  function drawWheel(w: WEv): void {
    if (!ui) return;
    showCursor(w.x, w.y);
    const vert = Math.abs(w.dy) >= Math.abs(w.dx);
    const d = vert ? w.dy : w.dx;
    if (!d) return;
    const dir: Act = vert ? (d > 0 ? 'wd' : 'wu') : d > 0 ? 'wr' : 'wl';
    // 몇 칸 — 줄 단위는 3줄이 한 칸, 픽셀은 100 이 한 칸(터치패드의 작은 값은 모아서)
    const n = w.mode === 1 ? Math.abs(d) / 3 : w.mode === 2 ? Math.abs(d) : Math.abs(d) / 100;
    const now = Date.now();
    wheelN = act === dir && now - wheelAt < 900 ? wheelN + n : n;
    wheelAt = now;
    if (!btn) act = dir;
    actUntil = btn ? 0 : now + LINGER;
    renderMouse(dir);
  }
  function renderMouse(wheel?: Act): void {
    if (!ui) return;
    const a = act;
    const showing = !!a && (actUntil === 0 ? !!btn || !!wheel : Date.now() < actUntil);
    const lit = { l: !!(btn & 1), r: !!(btn & 2), w: !!(btn & 4) };
    if (showing && !btn) {
      if (a === 'l' || a === 'dbl' || a === 'drag') lit.l = true;
      if (a === 'r') lit.r = true;
      if (a === 'm' || a?.startsWith('w')) lit.w = true;
    }
    if (wheel) lit.w = true;
    for (const el of [ui.ms, ui.tag]) {
      el.classList.toggle('on-l', lit.l);
      el.classList.toggle('on-r', lit.r);
      el.classList.toggle('on-w', lit.w);
    }
    const wheelAct = !!a && a.startsWith('w');
    ui.mw.hidden = !showing;
    ui.mw.textContent = showing && a ? (wheelAct ? `${LABEL[a]} ${Math.max(1, Math.round(wheelN))}` : LABEL[a]) : '';
    const cue = showing && a ? (a === 'drag' ? ARROW : a === 'wd' || a === 'wu' ? CHEV(a === 'wd') : a === 'wl' || a === 'wr' ? SIDE(a === 'wr') : '') : '';
    if (ui.cue.dataset.k !== `${showing && a}`) {
      ui.cue.innerHTML = cue;
      ui.cue.dataset.k = `${showing && a}`;
    }
    // 휠은 페이지 위 고리를 띄우지 않는다 — 작은 마우스만 커서 옆에
    if (showing && wheelAct && !btn) {
      const c = at(ui.cur);
      if (c) {
        ui.tag.hidden = false;
        ui.tag.classList.remove('is-out');
        place(ui.tag, c.x + 16, c.y - 46);
      }
    }
    if (!showing && !btn) {
      ui.ring.classList.add('is-out');
      ui.tag.classList.add('is-out');
      ui.dot.hidden = true;
      ui.path.toggleAttribute('hidden', true);
    }
  }

  /* 키 — 오래된 것부터 차례로. 한 줄 = 키 하나 · 조합 하나 · 친 글자 묶음 하나 */
  type Entry = { el: HTMLElement; kind: 'combo' | 'key' | 'txt'; mods: string[]; key: string; text: string; comp: string; n: number; at: number };
  const MODS: Record<string, string> = { Control: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Meta: 'Meta' };
  const ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];
  const NAME: Record<string, string> = { ' ': 'Space', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc', Delete: 'Del', PageUp: 'PgUp', PageDown: 'PgDn', HangulMode: '한/영', HanjaMode: '한자', KanaMode: '한/영' };
  const MAX = 5;
  const KEEP_MS = 6000;
  let entries: Entry[] = [];
  /** 수정키를 누르고 있는 동안 만드는 조합 — 다 떼면 닫힌다 */
  let open: Entry | null = null;
  let held: string[] = [];
  /** 방금 keydown 으로 센 글자 — 뒤따르는 input(insertText)을 두 번 세지 않게. IME 가 끝낸 글자도 같다 */
  let pending: string | null = null;

  const heldOf = (k: KEv) => ORDER.filter((m) => (m === 'Ctrl' ? k.ctrl : m === 'Alt' ? k.alt : m === 'Shift' ? k.shift : k.meta));
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const keyName = (k: KEv) => {
    if (NAME[k.key]) return NAME[k.key];
    if ([...k.key].length === 1) {
      // 한글 자판의 Ctrl+ㄴ 같은 것 — 자리(code)로 S
      if (/^Key[A-Z]$/.test(k.code)) return k.code.slice(3);
      if (/^Digit\d$/.test(k.code)) return k.code.slice(5);
      return k.key.toUpperCase();
    }
    return k.key;
  };
  function push(kind: Entry['kind'], mods: string[], key: string): Entry {
    const e: Entry = { el: document.createElement('span'), kind, mods: [...mods], key, text: '', comp: '', n: 1, at: Date.now() };
    e.el.className = 'ke';
    entries.push(e);
    while (entries.length > MAX) {
      const o = entries.shift()!;
      o.el.remove();
      if (open === o) open = null;
    }
    ui?.krow.append(e.el);
    return e;
  }
  function drop(e: Entry): void {
    entries = entries.filter((x) => x !== e);
    e.el.remove();
    if (open === e) open = null;
  }
  const newest = () => entries[entries.length - 1] ?? null;
  function textEntry(): Entry {
    const n = newest();
    if (n && n.kind === 'txt' && Date.now() - n.at < 2000) return n;
    return push('txt', [], '');
  }
  function typeText(s: string): void {
    // Shift 만 누르고 친 글자(대문자 · 기호) — Shift 키캡은 지운다
    if (open && !open.key && open.mods.every((m) => m === 'Shift')) drop(open);
    open = null;
    const e = textEntry();
    e.text += s;
    e.at = Date.now();
  }
  function drawKey(k: KEv): void {
    held = heldOf(k);
    if (!held.length && !MODS[k.key]) open = null;
    if (k.composing) return renderKeys(); // 한글 IME — 글자는 composition 으로
    const mod = MODS[k.key];
    if (mod) {
      if (k.down && !k.repeat) {
        if (open && !open.key) open.mods = ORDER.filter((m) => open!.mods.includes(m) || held.includes(m));
        else open = push('combo', held.length ? held : [mod], '');
        open.at = Date.now();
      }
      if (!held.length) open = null;
      return renderKeys();
    }
    if (!k.down) {
      if (pending === k.key) pending = null;
      return renderKeys();
    }
    if (k.key === 'Dead' || k.key === 'Unidentified' || !k.key) return;
    const textual = [...k.key].length === 1 && !k.ctrl && !k.alt && !k.meta;
    if (textual) {
      pending = k.key;
      typeText(k.secret ? '•' : k.key);
      return renderKeys();
    }
    const label = keyName(k);
    const now = Date.now();
    const mods = held.filter((m) => m !== MODS[k.key]);
    if (mods.length) {
      if (open && !open.key && same(open.mods, mods)) open.key = label;
      else if (open && open.key === label && same(open.mods, mods)) open.n++;
      else open = push('combo', mods, label);
      open.at = now;
    } else {
      const n = newest();
      if (n && n.kind === 'key' && n.key === label && now - n.at < 1500) {
        n.n++;
        n.at = now;
      } else push('key', [], label);
    }
    renderKeys();
  }
  function drawComp(c: CEv): void {
    if (c.type === 'start') {
      if (open && !open.key && open.mods.every((m) => m === 'Shift')) drop(open);
      open = null;
      const e = textEntry();
      e.comp = '';
      e.at = Date.now();
    } else {
      const e = textEntry();
      const s = c.secret ? '•'.repeat([...c.data].length) : c.data;
      if (c.type === 'update') e.comp = s;
      else {
        e.text += s;
        e.comp = '';
        pending = c.data || null; // 끝낸 글자가 insertText 로 한 번 더 오면 세지 않는다
      }
      e.at = Date.now();
    }
    renderKeys();
  }
  function drawText(t: TEv): void {
    if (pending !== null && t.data === pending) {
      pending = null;
      return;
    }
    pending = null;
    typeText(t.secret ? '•'.repeat([...t.data].length) : t.data);
    renderKeys();
  }
  const cap = (text: string, cls = '') => {
    const s = document.createElement('span');
    s.className = `kc${cls ? ` ${cls}` : ''}`;
    s.textContent = text;
    return s;
  };
  const plus = () => {
    const s = document.createElement('span');
    s.className = 'plus';
    s.textContent = '+';
    return s;
  };
  function renderEntry(e: Entry): void {
    const kids: HTMLElement[] = [];
    if (e.kind === 'txt') {
      const c = cap('', 'txt');
      const t = [...e.text];
      const shown = t.length > 24 ? `…${t.slice(-23).join('')}` : e.text;
      c.append(shown);
      if (e.comp) {
        const u = document.createElement('span');
        u.className = 'comp';
        u.textContent = e.comp;
        c.append(u);
      }
      kids.push(c);
    } else {
      e.mods.forEach((m, i) => {
        if (i) kids.push(plus());
        kids.push(cap(m, e === open && held.includes(m) ? 'held' : 'mod'));
      });
      if (e.key) {
        if (e.mods.length) kids.push(plus());
        kids.push(cap(e.key, 'key'));
      }
      if (e.n > 1) {
        const n = document.createElement('span');
        n.className = 'kn';
        n.textContent = `×${e.n}`;
        kids.push(n);
      }
    }
    e.el.replaceChildren(...kids);
  }
  const FADE = [1, 0.8, 0.62, 0.48, 0.36];
  function renderKeys(): void {
    if (!ui) return;
    const now = Date.now();
    entries.forEach((e, i) => {
      renderEntry(e);
      const k = entries.length - 1 - i;
      e.el.style.opacity = String(FADE[k] ?? 0.3);
      e.el.classList.toggle('new', k === 0 && (now - e.at < 1500 || e === open));
    });
  }

  function draw(ev: Ev): void {
    if (!ui) return;
    if (ev.k === 'p') drawPtr(ev);
    else if (ev.k === 'w') drawWheel(ev);
    else if (ev.k === 'k') drawKey(ev);
    else if (ev.k === 'c') drawComp(ev);
    else if (ev.k === 't') drawText(ev);
    else if (ev.k === 'blur') {
      held = [];
      open = null;
      btn = 0;
      renderKeys();
      renderMouse();
    }
  }

  /** 시간이 지나면 — 오래된 키는 사라지고, 뗀 뒤의 마우스 동작도 끝난다. 사이트가 우리 것을 떼어 내면 다시 붙인다 */
  let tick = 0;
  function onTick(): void {
    if (!alive()) return off();
    if (!ui) return;
    if (!ui.host.isConnected) document.documentElement?.append(ui.host);
    const now = Date.now();
    let changed = false;
    for (const e of [...entries]) {
      if (e === open || now - e.at < KEEP_MS) continue;
      if (!e.el.classList.contains('is-out')) {
        e.el.classList.add('is-out');
        setTimeout(() => drop(e), 320);
      }
      changed = true;
    }
    if (changed || entries.some((e) => e.el.classList.contains('new'))) renderKeys();
    if (actUntil && now >= actUntil) {
      act = null;
      actUntil = 0;
      renderMouse();
    }
    ui.pill.style.setProperty('--s', String(Math.min(1, Math.max(0.55, innerWidth / 1000))));
  }

  function set(next: boolean): void {
    if (next === on) return;
    on = next;
    if (!TOP) return void (on ? connectUp() : disconnectUp());
    if (on) {
      ui = build();
      if (!ui) {
        on = false;
        return void warn('녹화 입력 표시 — 문서가 아직 없어 그리지 못했다', location.href);
      }
      if (last) showCursor(last.x, last.y);
      renderMouse();
      onTick();
      tick = window.setInterval(onTick, 200);
    } else {
      clearInterval(tick);
      ui?.host.remove();
      ui = null;
      entries = [];
      open = null;
      held = [];
      btn = 0;
      act = null;
      actUntil = 0;
      press = null;
    }
  }

  /** 스모크 · 진단 — 닫힌 shadow root 라 밖에서는 이것으로 본다(그린 자리 · 글자) */
  function state(): unknown {
    const r = (e: Element | null | undefined) => {
      if (!e || (e as HTMLElement).hidden) return null;
      const b = e.getBoundingClientRect();
      return { x: b.left, y: b.top, w: b.width, h: b.height };
    };
    const svg = ui?.ms;
    return {
      on,
      top: TOP,
      kids: kids.size,
      vw: innerWidth,
      vh: innerHeight,
      dpr: devicePixelRatio,
      pill: r(ui?.pill),
      pillBg: ui ? getComputedStyle(ui.pill).backgroundColor : null,
      keys: entries.map((e) => ({
        kind: e.kind,
        text: e.el.textContent,
        mods: e.mods,
        key: e.key,
        n: e.n,
        held: Array.from(e.el.querySelectorAll('.held'), (x) => x.textContent),
        isNew: e.el.classList.contains('new'),
        opacity: Number(e.el.style.opacity),
        rect: r(e.el),
        caps: Array.from(e.el.querySelectorAll('.kc'), (x) => r(x)),
      })),
      mouse: svg ? { l: svg.classList.contains('on-l'), r: svg.classList.contains('on-r'), w: svg.classList.contains('on-w'), label: ui!.mw.hidden ? '' : ui!.mw.textContent, cue: ui!.cue.dataset.k ?? '', rect: r(svg), label_rect: r(ui!.mw) } : null,
      cursor: ui && !ui.cur.hidden ? at(ui.cur) : null,
      ring: ui && !ui.ring.hidden && !ui.ring.classList.contains('is-out') ? at(ui.ring) : null,
      tag: ui && !ui.tag.hidden && !ui.tag.classList.contains('is-out') ? { ...at(ui.tag), l: ui.tag.classList.contains('on-l'), r: ui.tag.classList.contains('on-r'), w: ui.tag.classList.contains('on-w') } : null,
      dot: ui && !ui.dot.hidden ? at(ui.dot) : null,
      path: ui && !ui.path.hasAttribute('hidden') ? ui.line2.getAttribute('d') : null,
    };
  }

  const onMsg = (m: { t?: string; on?: boolean }, _s: unknown, reply: (r: unknown) => void) => {
    if (m?.t === 'trace') set(!!m.on);
    else if (m?.t === 'traceState' && TOP) reply(state());
  };
  chrome.runtime.onMessage.addListener(onMsg);

  function off(): void {
    set(false);
    disconnectUp();
    for (const p of kids) p.close();
    kids.clear();
    for (const t of ptrTypes) removeEventListener(t, onPtr, opts);
    removeEventListener('wheel', onWheel, opts);
    for (const t of keyTypes) removeEventListener(t, onKey, opts);
    for (const t of compTypes) removeEventListener(t, onComp, opts);
    removeEventListener('input', onInput, opts);
    removeEventListener('blur', onBlur, opts);
    removeEventListener('message', onMessage, opts);
    document.removeEventListener('load', onLoad, opts);
    try {
      chrome.runtime.onMessage.removeListener(onMsg);
    } catch {
      /* 확장이 다시 불러와졌다 */
    }
    if (g.__terrTrace === me) delete g.__terrTrace;
  }
  const me: Self = { off, alive };
  g.__terrTrace = me;

  // 녹화 중인 탭에 새로 들어왔다(새로고침 · 이동 · 새 프레임 · 녹화 시작 때 넣음) — 바로 켠다. here = 이 탭이 녹화 중인 탭인가
  chrome.runtime
    .sendMessage({ t: 'recState' } satisfies ToWorker)
    .then((r: { on?: boolean; here?: boolean; error?: string } | null) => {
      if (!r || r.error) return void warn('녹화 입력 표시 — 녹화 상태를 묻지 못했다(켜라는 말을 기다린다)', r, location.href);
      if (r.on && r.here && g.__terrTrace === me) set(true);
    })
    .catch((e: Error) => warn('녹화 입력 표시 — 녹화 상태를 묻지 못했다(켜라는 말을 기다린다)', e?.message ?? e, location.href));
}
