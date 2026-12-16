/// <reference types="chrome" />
/* 테라리움 확장 — 크롬이 화면 찍기를 막을 때 지금 보이는 영역을 페이지에서 직접 그린다 (content script)
 *
 * captureVisibleTab 은 activeTab(아이콘 · 단축키 · 메뉴로 부른 탭) 이나 <all_urls> 권한이 있어야 된다. 사이트별 권한으로 켠 탭 ·
 * 패널에서 켠 탭은 막힌다. 그때 이것으로 — 새 권한 · 묻는 창 · 화면 공유 없이, 보이는 것 없이.
 *
 * 그리기는 modern-screenshot(SVG foreignObject — 복제한 DOM 을 브라우저가 직접 그린다: CSS · 글꼴 · SVG 가 그대로)에 맡기고, 그 위에서:
 *   - 보이는 영역만: 복제한 html 을 문서 스크롤만큼 옮긴다(position:relative; top:-scrollY). fixed 는 foreignObject 기준이라 제자리
 *   - 끈끈이(sticky): 지금 붙어 있는 자리 그대로(relative + 잰 만큼) — 재려고 잠깐 static 으로 바꿨다 되돌린다(그리기 전, 화면에 나오지 않는다)
 *   - 스크롤된 상자: 그 스크롤만큼 (modern-screenshot 의 restoreScrollPosition)
 *   - 캔버스: 다음 그리기 프레임 안에서 픽셀을 떠 둔다 — WebGL(preserveDrawingBuffer:false)도 페이지가 그 프레임에 그렸으면 읽힌다
 *   - 닫힌 shadow root (chrome.dom.openOrClosedShadowRoot) · 같은 출처 iframe · 폼 값(체크 · 고른 항목 · textarea)
 *   - 그림: 페이지에서 받고, 막히면(CORS) service worker 가 받는다(그 출처 권한이 있을 때). 둘 다 막히면 빈 자리 + 로그
 *   - 테라리움 오버레이(skip)는 빼고
 * 페이지 요소에 붙이는 것(toDataURL · shadowRoot · scrollTop · cloneNode)은 모두 이 격리된 세계의 래퍼에만 붙는다 —
 * 페이지 스크립트에는 보이지 않고, 복제가 끝나면 거둔다.
 */
import { createContext, destroyContext, domToCanvas, type Context } from 'modern-screenshot';

export interface Drawn {
  /** data:image/jpeg;base64,… */
  data: string;
  w: number;
  h: number;
  /** 걸린 시간 */
  ms: number;
  /** 단계별 시간 · 센 것 — 로그용 */
  stats: Record<string, unknown>;
}
export interface Drawing {
  /** 복제가 끝났다 — 그 순간의 화면이 잡혔다(이 뒤 페이지가 바뀌어도 그림은 그대로). 실패해도 풀린다 */
  taken: Promise<void>;
  /** 다 그렸다 — 실패하면 null (까닭은 로그에) */
  done: Promise<Drawn | null>;
}
/** service worker 에 그림을 대신 받아 달라고 — content script 가 CORS 로 막힌 그림 */
export type FetchVia = (url: string) => Promise<{ data: string } | { error: string } | null>;

const HTML_NS = 'http://www.w3.org/1999/xhtml';
/** 작성자가 shadow root 를 붙일 수 있는 요소 — 그 밖의 것(input · video …)의 shadow 는 브라우저 것이라 건드리지 않는다 */
const SHADOW_HOSTS = new Set(['article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span']);
const SKIP_TAGS = new Set(['script', 'style', 'link', 'meta', 'template', 'noscript', 'head', 'title', 'base']);
const KEEP_TAGS = new Set(['option', 'optgroup']); // <select> 가 그린다 — display 와 상관없이 둔다

let blankUrl = '';
/** 1×1 투명 PNG — 그리지 못한 캔버스 · 받지 못한 그림 자리 */
const blank = () => (blankUrl ||= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).toDataURL('image/png'));
const ms = (t: number) => Math.round(performance.now() - t);
/** 그리기 전체 · 그림 하나 받기의 한도 */
const DRAW_LIMIT = 20000;
const FETCH_LIMIT = 5000;
const msg = (e: unknown) => (e as Error)?.message ?? String(e);
const warn = (text: string, ...a: unknown[]) => console.warn(`테라리움: ${text}`, ...a);

interface Frame {
  /** 그 문서의 보이는 영역 (그 문서 좌표) */
  w: number;
  h: number;
}
interface Scan {
  canvases: HTMLCanvasElement[];
  /** 보이는 캔버스 — 픽셀을 떠 둘 것 */
  shown: Set<HTMLCanvasElement>;
  closed: Map<Element, ShadowRoot>;
  sticky: HTMLElement[];
  /** 고칠 폼 요소 */
  forms: Element[];
  /** 보이는 같은 출처 iframe 의 문서 — 그 바탕을 iframe 상자에 */
  frameDocs: Document[];
  imgOn: Set<string>;
  imgOff: Set<string>;
  /** 보이는 영역 밖의 블록 — 상자(자리 · 크기)만 그리고 스타일은 배치에 드는 것만 읽는다 */
  cheap: Set<Element>;
  /** 그중 자식도 그리지 않을 것(표의 행 묶음은 칸을 둔다) */
  bare: Set<Node>;
  nodes: number;
  shownNodes: number;
}
const hits = (r: DOMRect, f: Frame) => r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < f.w && r.top < f.h;
/** 보이는 영역 밖이면 상자만 — 자식을 빼도 자리가 그대로인 블록들 (인라인은 줄바꿈이 바뀌므로 그대로 그린다) */
const BARE_DISPLAY = new Set(['block', 'flex', 'grid', 'flow-root', 'list-item', 'table', 'table-cell', 'table-caption']);
/** 행 · 행 묶음 — 칸이 없으면 높이가 사라질 수 있어 칸은 두고(칸이 상자만 된다) 이것은 배치 스타일만 */
const CHEAP_DISPLAY = new Set(['table-row', 'table-row-group', 'table-header-group', 'table-footer-group']);
/** 조합 트리의 부모 — shadow root 면 그 호스트, iframe 문서의 html 이면 그 iframe */
function up(n: Node): Element | null {
  if (n.parentElement) return n.parentElement;
  const p = n.parentNode;
  if (!p) return null;
  if (p.nodeType === 11) return (p as ShadowRoot).host ?? null;
  if (p.nodeType === 9) {
    try {
      return (p as Document).defaultView?.frameElement ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

/** 문서 · shadow root · 같은 출처 iframe 을 모두 훑는다 — 무엇을 미리 떠 두고, 무엇을 고치고, 무엇을 상자만 그릴지 */
function scan(skip: Element): Scan {
  const s: Scan = { canvases: [], shown: new Set(), closed: new Map(), sticky: [], forms: [], frameDocs: [], imgOn: new Set(), imgOff: new Set(), cheap: new Set(), bare: new Set(), nodes: 0, shownNodes: 0 };
  const need = new Set<Element>();
  const mark = (e: Element | null) => {
    for (let x = e; x && !need.has(x); x = up(x)) {
      need.add(x);
      // slot 에 들어간 것은 slot 자리에 그려진다 — slot 쪽 조상도
      if ((x as HTMLElement).assignedSlot) mark((x as HTMLElement).assignedSlot);
    }
  };
  const all: { el: Element; display: string }[] = [];
  const visit = (root: Document | ShadowRoot, f: Frame) => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (el === skip) continue;
      s.nodes++;
      const tag = el.localName;
      const cs = getComputedStyle(el);
      all.push({ el, display: cs.display });
      if (hits(el.getBoundingClientRect(), f)) mark(el);
      if (cs.position === 'sticky') s.sticky.push(el as HTMLElement);
      if (el.namespaceURI !== HTML_NS) continue;
      let sr = (el as HTMLElement).shadowRoot;
      if (!sr && (SHADOW_HOSTS.has(tag) || tag.includes('-'))) {
        try {
          sr = chrome.dom?.openOrClosedShadowRoot?.(el as HTMLElement) ?? null;
        } catch {
          sr = null;
        }
        if (sr) s.closed.set(el, sr);
      }
      if (sr) visit(sr, f);
      if (tag === 'canvas') {
        const c = el as HTMLCanvasElement;
        s.canvases.push(c);
        if (c.width && c.height && hits(c.getBoundingClientRect(), f)) s.shown.add(c);
      } else if (tag === 'img') {
        const i = el as HTMLImageElement;
        const src = i.currentSrc || i.src;
        if (src && !src.startsWith('data:')) (hits(i.getBoundingClientRect(), f) ? s.imgOn : s.imgOff).add(src);
      } else if (tag === 'iframe') {
        let d: Document | null = null;
        try {
          d = (el as HTMLIFrameElement).contentDocument;
        } catch {
          d = null; // 다른 출처 — 그리지 못한다(빈 상자)
        }
        if (!d?.documentElement) continue;
        if (hits(el.getBoundingClientRect(), f)) {
          s.frameDocs.push(d);
          visit(d, { w: d.documentElement.clientWidth, h: d.documentElement.clientHeight });
        } else s.bare.add(d.documentElement); // 보이지 않는 iframe — 속은 그리지 않는다
      } else if (tag === 'select' || tag === 'textarea' || tag === 'input') s.forms.push(el);
    }
  };
  visit(document, { w: innerWidth, h: innerHeight });
  mark(document.body);
  for (const { el, display } of all) {
    if (need.has(el)) continue;
    if (BARE_DISPLAY.has(display)) {
      s.cheap.add(el);
      s.bare.add(el);
    } else if (CHEAP_DISPLAY.has(display)) s.cheap.add(el);
  }
  s.shownNodes = need.size;
  for (const i of s.imgOn) s.imgOff.delete(i);
  return s;
}

/* ── 읽을 스타일 ──────────────────────────────────────────────────────
 * modern-screenshot 은 요소마다 계산된 스타일을 모두(크롬 ~480개) 읽는다 — 요소 6000개면 몇 초. 그림에 나오지 않는 것은 읽지 않는다. */
/** 그림에 나오지 않는 것 — 움직임 · 입력 · 스크롤 동작 · 인쇄 · 앵커 등 */
const NON_VISUAL = /^(animation|transition|will-change|pointer-events|cursor|user-select|-webkit-user-|touch-action|scroll-|overscroll-|view-|timeline-|anchor-|position-anchor|position-try|position-visibility|position-area|caret|speak|orphans|widows|page$|page-|break-|size$|text-size-adjust|contain-intrinsic|content-visibility|interactivity|interpolate-size|field-sizing|-webkit-locale|counter-|quotes|resize|overlay|app-region|container-|reading-|-webkit-tap|-webkit-rtl|print-color-adjust|-webkit-print-color-adjust|math-|forced-color-adjust|dynamic-range-limit|buffered-rendering)/;
/** 논리 속성 — 계산된 값은 물리 속성(top · margin-left …)에 이미 있다. 겹쳐 읽지 않는다 */
const LOGICAL = /^(block-size|inline-size|min-block-size|min-inline-size|max-block-size|max-inline-size|margin-block|margin-inline|padding-block|padding-inline|inset-block|inset-inline|border-block|border-inline|border-start-|border-end-|overflow-block|overflow-inline)/;
/** SVG 요소에만 쓰이는 것 — HTML 요소에서는 읽지 않는다(svg 뿌리가 물려받은 값을 가진다) */
const SVG_ONLY = /^(fill|stroke|marker|stop-|flood-|lighting-color|color-interpolation|color-rendering|shape-rendering|text-anchor|dominant-baseline|alignment-baseline|baseline-shift|vector-effect|clip-rule|mask-type|cx$|cy$|r$|rx$|ry$|x$|y$|d$)/;
/** 상자만 그릴 것 — 자리 · 크기에 드는 것만 */
const LAYOUT = ['display', 'position', 'top', 'right', 'bottom', 'left', 'float', 'clear', 'box-sizing', 'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style', 'flex-grow', 'flex-shrink', 'flex-basis', 'align-self', 'justify-self', 'order', 'grid-row-start', 'grid-row-end', 'grid-column-start', 'grid-column-end', 'vertical-align', 'overflow-x', 'overflow-y', 'writing-mode', 'direction', 'contain', 'table-layout', 'border-collapse', 'column-span'];
let lists: { html: string[]; svg: string[] } | null = null;
function styleLists(): { html: string[]; svg: string[] } {
  if (lists) return lists;
  const names = Array.from(getComputedStyle(document.documentElement)).filter((n) => !NON_VISUAL.test(n) && !LOGICAL.test(n));
  return (lists = { svg: names, html: names.filter((n) => !SVG_ONLY.test(n)) });
}

/** 문서 뿌리의 바탕색 — html 이 비었으면 body 것이 캔버스 전체에 깔린다(배경 전파). 둘 다 비었으면 null */
function rootBg(d: Document): string | null {
  const clear = (c: string) => !c || c === 'transparent' || /^rgba\(.*,\s*0\)$/.test(c);
  const view = d.defaultView ?? window;
  let bg = view.getComputedStyle(d.documentElement).backgroundColor;
  if (clear(bg) && d.body) bg = view.getComputedStyle(d.body).backgroundColor;
  return clear(bg) ? null : bg;
}

/** 체크 · 라디오의 크롬 기본 모양(밝은 테마) — 지금 값 · accent-color 로 */
function toggleLook(i: HTMLInputElement): Record<string, string> {
  const a = getComputedStyle(i).getPropertyValue('accent-color');
  const accent = a && a !== 'auto' ? a : 'rgb(0, 117, 255)';
  const radio = i.type === 'radio';
  const on = i.checked || (!radio && i.indeterminate);
  const mark = !on ? 'none' : radio ? `radial-gradient(circle, ${accent} 0 38%, #ffffff 42% 100%)` : `url("data:image/svg+xml,${encodeURIComponent(i.indeterminate ? '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M4 8h8" stroke="#fff" stroke-width="2"/></svg>' : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="#fff" stroke-width="2"/></svg>')}")`;
  return {
    appearance: 'none',
    '-webkit-appearance': 'none',
    'box-sizing': 'border-box',
    'border-radius': radio ? '50%' : '2px',
    border: `1px solid ${on ? accent : '#767676'}`,
    'background-color': on && !radio ? accent : '#ffffff',
    'background-image': mark,
    'background-size': '100% 100%',
    'background-repeat': 'no-repeat',
    opacity: i.disabled ? '0.5' : '1',
  };
}

/** 다음 그리기 프레임 안에서 fn — 페이지의 rAF(먼저 등록됨)가 그린 바로 뒤. 프레임이 오지 않으면(숨은 탭) 250ms 뒤 그냥 */
const inFrame = (fn: () => void) =>
  new Promise<boolean>((ok) => {
    let done = false;
    const run = (raf: boolean) => {
      if (done) return;
      done = true;
      fn();
      ok(raf);
    };
    requestAnimationFrame(() => run(true));
    setTimeout(() => run(false), 250);
  });

/** 보이는 캔버스의 픽셀을 떠 둔다 — 비었으면 다음 프레임에 다시(최대 3 프레임). 못 뜬 것은 까닭과 함께 */
async function snapCanvases(list: Set<HTMLCanvasElement>, notes: Record<string, unknown>[]): Promise<Map<HTMLCanvasElement, string>> {
  const out = new Map<HTMLCanvasElement, string>();
  let left = [...list];
  let noFrame = false;
  for (let round = 0; round < 3 && left.length; round++) {
    const copies = new Map<HTMLCanvasElement, HTMLCanvasElement | string>();
    const raf = await inFrame(() => {
      for (const c of left) {
        try {
          const k = document.createElement('canvas');
          k.width = c.width;
          k.height = c.height;
          k.getContext('2d')!.drawImage(c, 0, 0);
          copies.set(c, k);
        } catch (e) {
          copies.set(c, msg(e));
        }
      }
    });
    if (!raf) noFrame = true;
    const again: HTMLCanvasElement[] = [];
    for (const c of left) {
      const k = copies.get(c)!;
      const who = { id: c.id || undefined, cls: c.className || undefined, w: c.width, h: c.height, round, raf };
      if (typeof k === 'string') {
        notes.push({ canvas: who, why: `픽셀을 뜨지 못했다 — ${k}` });
        continue;
      }
      let px: Uint8ClampedArray;
      try {
        px = k.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, k.width, k.height).data;
      } catch (e) {
        // 다른 출처 그림을 그린 캔버스(tainted) — 읽을 수 없다
        notes.push({ canvas: who, why: `읽을 수 없는 캔버스(다른 출처 그림이 섞였다) — ${msg(e)}` });
        continue;
      }
      let filled = false;
      for (let i = 3; i < px.length; i += 4) if (px[i]) { filled = true; break; }
      if (filled) out.set(c, k.toDataURL('image/png'));
      else if (round < 2) again.push(c);
      else notes.push({ canvas: who, why: '3 프레임 동안 비어 있다 — 빈 캔버스거나, WebGL(preserveDrawingBuffer:false)을 그 프레임에 다시 그리지 않았다' });
    }
    left = again;
  }
  if (noFrame) notes.push({ why: '그리기 프레임이 오지 않아(숨은 탭?) 프레임 밖에서 떴다' });
  return out;
}

/** 지금 보이는 영역을 그린다. skip = 그리지 않을 요소(테라리움 오버레이) */
export function drawViewport(skip: Element, fetchVia: FetchVia): Drawing {
  let taken!: () => void;
  const tp = new Promise<void>((ok) => (taken = ok));
  // 어디서 멈춰도(그림 서버가 답하지 않는 등) 저장이 막히지 않게 — 그때는 찍은 화면 없이
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`${DRAW_LIMIT / 1000}초 안에 다 그리지 못했다`)), DRAW_LIMIT)));
  const done = Promise.race([draw(skip, fetchVia, taken), limit])
    .catch((e) => {
      warn('페이지를 그리지 못했다 — 찍은 화면 없이 단다', msg(e), e);
      return null;
    })
    .finally(() => {
      clearTimeout(timer);
      taken();
    });
  return { taken: tp, done };
}

async function draw(skip: Element, fetchVia: FetchVia, taken: () => void): Promise<Drawn | null> {
  const t0 = performance.now();
  const vw = innerWidth;
  const vh = innerHeight;
  const dpr = devicePixelRatio || 1;
  const sx = scrollX;
  const sy = scrollY;
  const html = document.documentElement;
  const body = document.body;
  const notes: Record<string, unknown>[] = [];
  const fails: Record<string, unknown>[] = [];
  const time: Record<string, number> = {};

  // 글꼴이 다 왔는지 — 오래 걸리면(1초) 기다리지 않는다
  await Promise.race([document.fonts?.ready, new Promise((ok) => setTimeout(ok, 1000))]);
  let t = performance.now();
  const s = scan(skip);
  time.scan = ms(t);
  t = performance.now();
  const snaps = await snapCanvases(s.shown, notes);
  time.canvas = ms(t);

  // 끈끈이 — 지금 붙어 있는 자리와 원래(static) 자리의 차이. 잴 때만 static 으로 바꿨다 바로 되돌린다(같은 작업 안 — 화면에는 나오지 않는다)
  const stuck = new Map<Element, { dx: number; dy: number }>();
  if (s.sticky.length) {
    const now = s.sticky.map((e) => e.getBoundingClientRect());
    const kept = s.sticky.map((e) => e.getAttribute('style'));
    for (const e of s.sticky) e.style.setProperty('position', 'static', 'important');
    const flat = s.sticky.map((e) => e.getBoundingClientRect());
    s.sticky.forEach((e, i) => {
      const k = kept[i];
      if (k === null) e.removeAttribute('style');
      else e.setAttribute('style', k);
      stuck.set(e, { dx: now[i]!.left - flat[i]!.left, dy: now[i]!.top - flat[i]!.top });
    });
  }

  const styles = styleLists();
  const hs = getComputedStyle(html);
  const bg = rootBg(document) ?? '#ffffff';
  const htmlOverflowVisible = hs.overflowX === 'visible' && hs.overflowY === 'visible';
  const htmlBox = { width: hs.width, margins: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'].map((m) => [m, hs.getPropertyValue(m)] as const) };

  // 복제할 때만 쓰는 것 — 이 격리된 세계의 래퍼에만 붙인다 (페이지 스크립트는 못 본다)
  const undo: (() => void)[] = [];
  const own = (o: object, k: string, d: PropertyDescriptor) => {
    try {
      // 원래 제 것이던 속성(window.getComputedStyle 등)은 원래 것으로 되돌린다
      const was = Object.getOwnPropertyDescriptor(o, k);
      Object.defineProperty(o, k, { configurable: true, ...d });
      undo.push(() => (was ? Object.defineProperty(o, k, was) : delete (o as Record<string, unknown>)[k]));
    } catch (e) {
      fails.push({ patch: k, why: msg(e) });
    }
  };
  const unpatch = () => {
    while (undo.length) undo.pop()!();
  };
  /** 복제본을 받아 고칠 것 — 복제가 끝난 뒤(스타일을 다 옮긴 뒤) 한꺼번에 */
  const later: (() => void)[] = [];
  const onClone = (src: Element, fix: (clone: HTMLElement) => void) => {
    const orig = src.cloneNode;
    own(src, 'cloneNode', {
      value: (deep?: boolean) => {
        const c = orig.call(src, deep) as HTMLElement;
        later.push(() => fix(c));
        return c;
      },
    });
  };

  for (const c of s.canvases) own(c, 'toDataURL', { value: () => snaps.get(c) ?? blank() });
  // 계산된 스타일의 우선순위(getPropertyPriority)는 늘 '' — modern-screenshot 이 속성마다 묻는 것을 크롬까지 보내지 않는다(읽기가 반)
  const realStyle = window.getComputedStyle.bind(window);
  own(window, 'getComputedStyle', {
    value: (el: Element, pseudo?: string | null) => {
      const cs = realStyle(el, pseudo);
      return { getPropertyValue: (n: string) => cs.getPropertyValue(n), getPropertyPriority: () => '', item: (i: number) => cs.item(i), get length() { return cs.length; } };
    },
  });
  for (const [el, root] of s.closed) own(el, 'shadowRoot', { get: () => root });
  // 문서 스크롤은 html 을 옮겨서 — 자식에 transform 을 거는 restoreScrollPosition 이 문서에는 걸리지 않게
  const se = document.scrollingElement;
  if (se) {
    own(se, 'scrollTop', { get: () => 0 });
    own(se, 'scrollLeft', { get: () => 0 });
  }
  for (const [el, d] of stuck)
    onClone(el, (c) => {
      c.style.setProperty('position', 'relative', 'important');
      c.style.setProperty('top', `${d.dy}px`, 'important');
      c.style.setProperty('left', `${d.dx}px`, 'important');
      c.style.setProperty('bottom', 'auto', 'important');
      c.style.setProperty('right', 'auto', 'important');
    });
  for (const el of s.forms) {
    const tag = el.localName;
    if (tag === 'textarea') {
      const v = (el as HTMLTextAreaElement).value;
      onClone(el, (c) => void (c.textContent = v));
    } else if (tag === 'select') {
      const sel = el as HTMLSelectElement;
      for (const o of Array.from(sel.options)) {
        const on = o.selected;
        onClone(o, (c) => c.toggleAttribute('selected', on));
      }
    } else {
      const i = el as HTMLInputElement;
      if (i.type === 'checkbox' || i.type === 'radio') {
        // 체크 · 라디오는 SVG 그림 안에서 크롬이 그리지 않는다(테마로만 그린다) — 같은 모양을 CSS 로
        const look = toggleLook(i);
        onClone(el, (c) => {
          c.toggleAttribute('checked', i.checked);
          for (const [k, v] of Object.entries(look)) c.style.setProperty(k, v, 'important');
        });
      } else if (i.type === 'password') {
        const n = i.value.length;
        // 비밀번호는 그림에 점으로만 나온다 — 그래도 값 자체는 복제본에 들고 다니지 않는다
        onClone(el, (c) => c.setAttribute('value', '•'.repeat(n)));
      }
    }
  }
  let bodyClone: HTMLElement | null = null;
  if (body) onClone(body, (c) => void (bodyClone = c));
  // 같은 출처 iframe — 복제본은 그 문서의 html 이 iframe 상자 노릇을 한다. 그 문서의 바탕(전파된 것)을 깔고 넘치는 것은 자른다
  for (const d of s.frameDocs) {
    const fbg = rootBg(d);
    onClone(d.documentElement, (c) => {
      if (fbg) c.style.setProperty('background-color', fbg, 'important');
      c.style.setProperty('overflow', 'hidden', 'important');
    });
  }

  const fetched = new Map<string, string>();
  const fetchFn = async (url: string): Promise<string | false> => {
    if (url.startsWith('data:')) return false;
    if (s.imgOff.has(url)) return blank(); // 보이는 영역 밖에만 있는 그림 — 받지 않는다
    if (fetched.has(url)) return fetched.get(url)!;
    let page = '';
    try {
      const r = await fetch(url, { cache: 'force-cache', signal: AbortSignal.timeout(FETCH_LIMIT) });
      if (r.ok) {
        const b = await r.blob();
        const d = await new Promise<string>((ok, no) => {
          const fr = new FileReader();
          fr.onload = () => ok(String(fr.result));
          fr.onerror = () => no(fr.error);
          fr.readAsDataURL(b);
        });
        fetched.set(url, d);
        return d;
      }
      page = `HTTP ${r.status}`;
    } catch (e) {
      page = msg(e);
      // 답이 없었다 — service worker 로 다시 받아도 같다(기다리기만 길어진다)
      if ((e as Error)?.name === 'TimeoutError') {
        fails.push({ image: url, page, then: '빈 자리로 둔다' });
        fetched.set(url, blank());
        return blank();
      }
    }
    // 페이지 출처로는 막혔다(CORS) — service worker 가 받는다(그 출처 권한이 있을 때만 된다)
    const r = await Promise.race([fetchVia(url), new Promise<{ error: string }>((ok) => setTimeout(() => ok({ error: `${FETCH_LIMIT / 1000}초 안에 답이 없다` }), FETCH_LIMIT + 500))]).catch((e: Error) => ({ error: msg(e) }));
    if (r && 'data' in r) {
      fetched.set(url, r.data);
      return r.data;
    }
    fails.push({ image: url, page, worker: r ? r.error : '응답 없음', then: '빈 자리로 둔다' });
    fetched.set(url, blank());
    return blank();
  };

  let ctx: Context | null = null;
  try {
    t = performance.now();
    // 빈 요소로 만들고 뿌리만 바꾼다 — modern-screenshot 은 만들 때 문서의 모든 그림이 다 올 때까지(30초) 기다린다(지연 로딩 그림은 오지 않는다)
    ctx = await createContext(document.createElement('div'), {
      width: vw,
      height: vh,
      scale: dpr,
      type: 'image/jpeg',
      quality: 0.85,
      backgroundColor: bg,
      timeout: 15000,
      includeStyleProperties: styles.html,
      features: { copyScrollbar: true, removeAbnormalAttributes: true, removeControlCharacter: true, fixSvgXmlDecode: true, restoreScrollPosition: true },
      filter: (n: Node) => {
        if (n === skip) return false;
        const p = up(n);
        if (p && s.bare.has(p)) return false; // 보이는 영역 밖 블록의 속 — 상자만 그린다
        if (n.nodeType !== 1) return true;
        const el = n as Element;
        // 이 요소를 복제하며 읽을 스타일 — modern-screenshot 은 이 값을 요소마다 새로 읽는다(필터 바로 뒤에 그 요소를 복제한다)
        ctx!.includeStyleProperties = s.cheap.has(el) ? LAYOUT : el.namespaceURI === HTML_NS ? styles.html : styles.svg;
        if (el.namespaceURI !== HTML_NS) return true; // SVG 안의 defs · symbol 등은 보이지 않아도 쓰인다
        const tag = el.localName;
        if (SKIP_TAGS.has(tag)) return false;
        if (el.id.startsWith('__SANDBOX__')) return false; // modern-screenshot 이 기본 스타일을 재려고 잠깐 넣는 iframe
        if (KEEP_TAGS.has(tag)) return true;
        return realStyle(el).display !== 'none';
      },
      fetchFn,
      onCloneNode: (root: Node) => {
        time.clone = ms(t);
        unpatch();
        for (const f of later) f();
        // 뿌리: 문서 스크롤만큼 옮긴다. 너비는 실제 html, 높이는 보이는 영역(최초 포함 블록과 같게 — bottom:0 인 absolute 가 제자리)
        const r = root as HTMLElement;
        r.style.setProperty('position', 'relative', 'important');
        r.style.setProperty('top', `${-sy}px`, 'important');
        r.style.setProperty('left', `${-sx}px`, 'important');
        r.style.setProperty('width', htmlBox.width, 'important');
        r.style.setProperty('height', `${html.clientHeight}px`, 'important');
        r.style.setProperty('overflow', 'visible', 'important');
        for (const [m, v] of htmlBox.margins) r.style.setProperty(m, v);
        // html 이 overflow 를 쓰지 않으면 body 의 overflow 는 창으로 옮겨 간 것 — 복제본의 body 를 자르지 않게
        if (htmlOverflowVisible && bodyClone) (bodyClone as HTMLElement).style.setProperty('overflow', 'visible', 'important');
        taken();
        t = performance.now();
      },
    });
    ctx.node = html;
    ctx.log = { time: () => undefined, timeEnd: () => undefined, warn: (...a: unknown[]) => fails.push({ lib: a.map((x) => (x instanceof Error ? x.message : typeof x === 'string' ? x : String(x))).join(' ') }) };
    const out = await domToCanvas(ctx);
    unpatch(); // 복제 중 실패했으면 여기서
    time.draw = ms(t);
    t = performance.now();
    // JPEG 는 투명이 없다 — 흰 바탕 위에 (반투명 배경도 화면과 같게)
    const k = document.createElement('canvas');
    k.width = out.width;
    k.height = out.height;
    const g = k.getContext('2d')!;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, k.width, k.height);
    g.drawImage(out, 0, 0);
    const data = k.toDataURL('image/jpeg', 0.85);
    time.encode = ms(t);
    if (!data.startsWith('data:image/jpeg')) throw new Error(`JPEG 로 만들지 못했다 (${data.slice(0, 30)})`);
    if (fails.length) warn('페이지를 그리다 일부를 그리지 못했다 — 그 자리는 비어 있다', JSON.stringify(fails));
    if (notes.length) warn('페이지를 그릴 때 캔버스 일부를 뜨지 못했다', JSON.stringify(notes));
    const stats = { ...time, nodes: s.nodes, canvases: s.canvases.length, shownCanvases: s.shown.size, snapped: snaps.size, frames: s.frameDocs.length, shownNodes: s.shownNodes, boxOnly: s.cheap.size, sticky: s.sticky.length, closedShadow: s.closed.size, kb: Math.round(data.length / 1024) };
    return { data, w: k.width, h: k.height, ms: ms(t0), stats };
  } finally {
    unpatch();
    if (ctx) destroyContext(ctx);
  }
}
