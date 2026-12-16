/// <reference types="chrome" />
/* 테라리움 확장 — 페이지 위 (content script, 격리된 세계)
 *
 * 테라리움을 켠 사이트에만 들어간다. 하는 일:
 *   - 고르기: Alt+클릭 = 요소, Alt+드래그 = 영역. 피커를 켜면(패널 피커 단추 · Alt+Shift+C — 다시 누르거나 Esc 로 끈다) Alt 없이.
 *     고르는 동안 사이트는 클릭을 받지 않는다. 피커가 켜져 있어도 페이지에는 마우스를 댄 요소의 박스만 그린다(켜짐 표시는 패널 단추)
 *   - 고르면 보이는 영역을 찍고(service worker 의 captureVisibleTab — 크롬이 막으면 페이지를 직접 그린다, shot.ts), 대상 옆 작성 창 → 저장
 *   - 마커: 지문(core/fingerprint)으로 요소를 다시 찾아 붙인다 — 새로고침 · 다시 방문해도
 *   - 녹화 중: 마커 · 창을 숨기고 커서 · 클릭 · 키를 그린다(탭 녹화에 함께 찍힌다)
 *   - 키보드 단축키를 멈춘 사이트(설정 — chrome.storage.local keysOff): Alt 로 고르기 · Alt 박스 · Alt 를 뗄 때 막기가 없다 — 사이트의 Alt 는 그대로.
 *     피커(패널 단추)로 고르기 · 테라리움 창 안의 키 · 열린 피커/창의 Esc 는 그대로
 * 그리는 것은 모두 닫힌 shadow root 안 — 사이트 CSS 와 섞이지 않는다.
 */
import { fingerprint, resolve, stillMatches, styleProps, trailOf, type Region } from '@core';
import { imageField, imagesView } from './attach';
import { drawViewport, type Drawing } from './shot';
import { CHECK_OFF, CHECK_ON, keysOffOf, showDoneOf, isRef } from './shared';
import css from './content.css?inline';
import { pageKey, type Draft, type ExtComment, type ToContent, type ToWorker } from './shared';

type Self = { off(): void };
const w = window as unknown as { __terrExt?: Self };
// 확장을 다시 불러오면 다시 들어온다 — 앞의 것은 거두고 새로
w.__terrExt?.off();

const send = <T = unknown>(m: ToWorker): Promise<T> => chrome.runtime.sendMessage(m);
type Failed = { error: string };
/** service worker 에 묻는다 — 처리 중 예외는 { error } 로 돌아온다(거절이 아니다). 보내기 자체가 거절되어도 { error } 로 모은다 */
const ask = <T>(m: ToWorker): Promise<T | Failed | null> => send<T | Failed | null>(m).catch((e: Error) => ({ error: e?.message ?? String(e) }));
const failed = (r: unknown): r is Failed => !!r && typeof r === 'object' && 'error' in r;
const alive = () => {
  try {
    return !!chrome.runtime?.id;
  } catch {
    return false;
  }
};

/* ── 오버레이 ─────────────────────────────────────────────────────── */
const host = document.createElement('terrarium-ext');
host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;display:block';
const root = host.attachShadow({ mode: 'closed' });
root.innerHTML = `<style>${css}</style><div class="layer"><div class="box hover"></div><div class="box drag"></div><div class="box sel"></div><div class="marks"></div></div>`;
const layer = root.querySelector('.layer') as HTMLElement;
const hoverBox = root.querySelector('.box.hover') as HTMLElement;
const dragBox = root.querySelector('.box.drag') as HTMLElement;
const selBox = root.querySelector('.box.sel') as HTMLElement;
const marks = root.querySelector('.marks') as HTMLElement;
document.documentElement.append(host);

const isOurs = (e: Event) => e.composedPath().includes(host);
const showBox = (b: HTMLElement, r: DOMRect | null) => {
  if (!r || (!r.width && !r.height)) return void (b.style.display = 'none');
  Object.assign(b.style, { display: 'block', transform: `translate(${r.left}px, ${r.top}px)`, width: `${r.width}px`, height: `${r.height}px` });
};
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const nextPaint = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

/* ── 요소 · 영역 ──────────────────────────────────────────────────── */
/** 그 점의 요소 — 문서 끝(html)이면 body. shadow DOM 은 호스트 요소째(0단계) */
function at(x: number, y: number): Element {
  const e = document.elementFromPoint(x, y);
  if (!e || e === host) return document.body;
  return e === document.documentElement ? document.body : e;
}
/** 드래그 박스를 모두 품는 가장 깊은 요소 */
function containerFor(r: DOMRect): Element {
  let e: Element | null = at(r.left + r.width / 2, r.top + r.height / 2);
  while (e && e !== document.body) {
    const b = e.getBoundingClientRect();
    if (b.left <= r.left + 1 && b.top <= r.top + 1 && b.right >= r.right - 1 && b.bottom >= r.bottom - 1) break;
    e = e.parentElement;
  }
  return e ?? document.body;
}
function targetRect(e: Element, region?: Region): DOMRect {
  const b = e.getBoundingClientRect();
  if (!region) return b;
  return new DOMRect(b.left + region.x * b.width, b.top + region.y * b.height, region.w * b.width, region.h * b.height);
}
/** 대상의 HTML 조각 — 작으면 그대로, 크면 여는 태그 + 글자 일부 (에이전트와 같다) */
function snippetOf(e: Element): string {
  const full = e.outerHTML;
  if (full.length <= 700) return full;
  const open = full.slice(0, full.indexOf('>') + 1).slice(0, 400);
  const txt = (e.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${open} … (자식 ${e.children.length}개${txt ? `, 글자: ${txt}` : ''}) … </${e.tagName.toLowerCase()}>`;
}

/* ── 고르기 ───────────────────────────────────────────────────────── */
let picker = false; // 피커를 켰다 — Alt 없이 고른다
let gesture: { x: number; y: number; drag: boolean } | null = null;
let swallow = 0; // 고르기 뒤 따라오는 click · contextmenu 를 사이트에 넘기지 않는다 (시각)
let altUsed = false; // Alt 로 골랐다 — Alt 를 뗄 때 크롬 메뉴로 포커스가 가지 않게
let composing = false;
/** 작성 창을 띄우려고 화면을 찍는 중 — 그동안 들어온 고르기(Alt+더블클릭의 두 번째 등)는 받지 않는다 */
let shooting = false;
/** 이 사이트에서 키보드 단축키(Alt+클릭 · Alt+드래그 · Alt 박스)를 쓴다 — 설정에서 멈추면 false.
 *  설정을 읽기 전에는 쓰지 않는다(멈춘 사이트의 Alt 를 잠깐이라도 가로채지 않게), 읽지 못하면 켠다 */
let keysOn = false;
/** Alt 로 고르는가 — 키보드 단축키를 멈춘 사이트는 Alt 를 보지 않는다 */
const altPick = (e: MouseEvent) => e.altKey && keysOn;

/** Alt 를 쥐고 있다 — 키 · 포인터 이벤트의 altKey 로 따라간다. 창을 떠나면(blur · 숨김 · 떠남) 뗀 것으로 — keyup 이 오지 않으므로 */
let altDown = false;
/** Alt 로 고를 수 있는 때 — 패널 피커 단추도 켜진 모습으로(키보드 단축키를 멈춘 사이트 · 녹화 중 · 작성 중은 아니다) */
const altLit = () => altDown && keysOn && !rec && !composing;
/** 패널에 마지막으로 알린 상태 — 바뀔 때만 알린다(Alt 를 쥐면 keydown 이 거듭 온다) */
let told = { on: false, alt: false };

function setPicker(on: boolean): void {
  picker = on;
  if (!on) showBox(hoverBox, null);
  tellPicker();
}
/** Alt 를 쥐고 뗌 — 바뀌면 패널 단추에 알린다 */
function setAlt(down: boolean): void {
  altDown = down;
  tellPicker();
}
/** 피커 · Alt 고르기 상태가 바뀌었으면 알린다 — 패널의 피커 단추가 따른다(켜짐 표시는 패널 단추뿐). service worker 가 받아 답하므로 패널이 닫혀 있어도 실패가 아니다 */
function tellPicker(): void {
  const now = { on: picker, alt: altLit() };
  if (now.on === told.on && now.alt === told.alt) return;
  told = now;
  // 확장을 다시 불러와 끊긴 옛 content script — 알릴 곳이 없다(새 패널은 열 때 상태를 묻는다)
  if (!alive()) return void console.info('테라리움: 피커 상태 — 확장이 다시 불러와져 알리지 않는다', now);
  void ask<boolean>({ t: 'pickerState', ...now }).then((r) => {
    if (failed(r)) console.warn('테라리움: 피커 상태를 패널에 알리지 못했다', { ...now, url: location.href, error: r.error });
  });
}

const block = (e: Event) => {
  e.preventDefault();
  e.stopImmediatePropagation();
};

function onDown(e: PointerEvent): void {
  if (isOurs(e) || e.button !== 0 || !(altPick(e) || picker) || rec) return;
  if (shooting) return void block(e); // 앞의 고르기가 아직 찍는 중 — 사이트로도 보내지 않고 새로 고르지도 않는다
  // 기본 동작은 두고(포커스가 페이지로 와야 Esc · 입력이 바로 된다) 사이트로만 보내지 않는다. 글자 선택 · 끌기는 아래에서 막는다
  e.stopImmediatePropagation();
  if (altPick(e)) altUsed = true;
  closePop();
  gesture = { x: e.clientX, y: e.clientY, drag: false };
}
function onMove(e: PointerEvent): void {
  if (e.altKey !== altDown) setAlt(e.altKey); // 창 밖에서 쥐거나 뗀 Alt
  if (rec) return;
  if (gesture) {
    block(e);
    const dx = e.clientX - gesture.x;
    const dy = e.clientY - gesture.y;
    if (!gesture.drag && Math.hypot(dx, dy) > 6) gesture.drag = true;
    if (gesture.drag) {
      showBox(hoverBox, null);
      showBox(dragBox, new DOMRect(Math.min(e.clientX, gesture.x), Math.min(e.clientY, gesture.y), Math.abs(dx), Math.abs(dy)));
    }
    return;
  }
  if ((altPick(e) || picker) && !composing && !isOurs(e)) showBox(hoverBox, at(e.clientX, e.clientY).getBoundingClientRect());
  else showBox(hoverBox, null);
}
function onUp(e: PointerEvent): void {
  if (!gesture) return;
  block(e);
  const g = gesture;
  gesture = null;
  swallow = performance.now();
  showBox(dragBox, null);
  showBox(hoverBox, null);
  if (g.drag) {
    const r = new DOMRect(Math.min(e.clientX, g.x), Math.min(e.clientY, g.y), Math.abs(e.clientX - g.x), Math.abs(e.clientY - g.y));
    const target = containerFor(r);
    const b = target.getBoundingClientRect();
    const region = b.width && b.height ? { x: (r.left - b.left) / b.width, y: (r.top - b.top) / b.height, w: r.width / b.width, h: r.height / b.height } : undefined;
    void compose(target, region);
  } else void compose(at(g.x, g.y));
}
/** 고르기에 딸린 마우스 이벤트는 사이트로 보내지 않는다 (Alt+클릭 링크 내려받기 · 사이트의 클릭 동작) */
function onMouse(e: MouseEvent): void {
  if (isOurs(e)) return;
  if (!gesture && performance.now() - swallow >= 400) return;
  if (e.type === 'mousedown') e.stopImmediatePropagation();
  else block(e);
}
/** 고르는 동안 글자 선택 · 끌기가 시작되지 않게 */
function onSelect(e: Event): void {
  if (gesture) block(e);
}

function onKey(e: KeyboardEvent): void {
  if (e.altKey !== altDown) setAlt(e.altKey); // Alt keydown 은 altKey=true, keyup 은 false
  if (isOurs(e)) {
    // 작성 창에서 친 키는 사이트 단축키(WASD 등)로 가지 않게 — 글자 입력(기본 동작)은 그대로 된다
    e.stopImmediatePropagation();
    if (e.type !== 'keydown') return;
    if (e.key === 'Escape') {
      e.preventDefault();
      escape();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit?.();
    }
    return;
  }
  if (e.type === 'keyup' && e.key === 'Alt' && altUsed && keysOn) {
    altUsed = false;
    e.preventDefault();
    return;
  }
  if (e.type === 'keydown' && e.key === 'Escape' && (picker || pop)) {
    block(e);
    escape();
  }
  if (e.type === 'keyup' && e.key === 'Alt' && !picker && !gesture && keysOn) showBox(hoverBox, null);
}

/* ── 작성 창 · 보기 창 ────────────────────────────────────────────── */
let pop: HTMLElement | null = null;
let submit: (() => void) | null = null;
let selected: string | null = null;
/** 보기 창이 그린 Comment — 목록을 다시 받으면 견주어 바뀌었으면 다시 그린다 */
let shown: ExtComment | null = null;
/** 보기 창을 편집 중 — 쓴 글이 있으므로 다시 그리거나 닫지 않는다 */
let editing = false;

/** Esc — 한 번에 피커도 창도 모두 내린다 */
function escape(): void {
  setPicker(false);
  closePop();
}

function closePop(): void {
  pop?.remove();
  pop = null;
  submit = null;
  composing = false;
  tellPicker(); // Alt 를 쥔 채 작성 창이 닫혔다 — 단추가 다시 켜진 모습으로
  editing = false;
  shown = null;
  showBox(selBox, null);
  if (selected) {
    selected = null;
    place();
  }
}

/** 대상 옆에 — 오른쪽이 모자라면 왼쪽, 화면 밖으로 나가지 않게 */
function placePop(p: HTMLElement, r: DOMRect): void {
  layer.append(p);
  const pw = p.offsetWidth;
  const ph = p.offsetHeight;
  let x = r.right + 12;
  if (x + pw > innerWidth - 8) x = r.left - pw - 12;
  if (x < 8) x = Math.min(innerWidth - pw - 8, Math.max(8, r.left));
  const y = Math.min(innerHeight - ph - 8, Math.max(8, r.top));
  Object.assign(p.style, { left: `${x}px`, top: `${y}px` });
}

async function compose(target: Element, region?: Region): Promise<void> {
  if (shooting) return void console.warn('테라리움: 앞의 고르기가 아직 화면을 찍는 중 — 이번 고르기는 받지 않는다');
  setPicker(false);
  closePop();
  composing = true;
  tellPicker(); // 작성 중에는 Alt 로 켜진 모습이 아니다
  shooting = true;
  // 고른 그 순간의 주소 — 쓰는 동안 SPA 주소가 바뀌어도 대상이 있던 링크에 단다
  const url = location.href;
  const r = targetRect(target, region);
  // 찍는 동안 오버레이는 숨긴다 — 그림에 고르기 박스 · 마커가 들어가지 않게
  host.style.visibility = 'hidden';
  let got: { sha: string; w: number; h: number } | Failed | null = null;
  let drawing: Drawing | null = null;
  try {
    await nextPaint();
    got = await ask<{ sha: string; w: number; h: number }>({ t: 'capture' });
  } finally {
    host.style.visibility = '';
  }
  // 크롬이 찍기를 거절하면 { error } 가 온다(activeTab · <all_urls> 가 없는 탭) — 그때는 페이지를 직접 그린다(shot.ts).
  // 그 순간의 화면이 잡히면(복제가 끝나면) 작성 창을 띄우고, 그림은 쓰는 동안 마저 그린다 — 저장할 때 기다려 붙인다
  const shot = isRef(got) && 'w' in got ? got : null;
  const why = shot ? '' : failed(got) ? got.error : JSON.stringify(got);
  try {
    if (!shot) {
      drawing = drawViewport(host, (u) => ask<{ data: string }>({ t: 'fetchImage', url: u }));
      await drawing.taken;
    }
  } finally {
    shooting = false;
  }
  const drawn = drawing?.done.then((d) => {
    if (d) console.warn(`테라리움: 화면을 찍지 못해(captureVisibleTab) 페이지를 직접 그려 붙인다 — ${d.w}×${d.h} · ${d.ms}ms · 까닭:`, why, d.stats);
    else console.warn('테라리움: 화면을 찍지 못했고(captureVisibleTab) 페이지를 그리지도 못했다 — 찍은 화면 없이 단다. 찍기 까닭:', why);
    return d;
  });
  // 찍는 동안 창이 닫혔다(Esc · 녹화 시작 · 주소 바뀜) — 띄우지 않는다
  if (!composing) return void console.warn('테라리움: 화면을 찍는 동안 작성이 취소되어 작성 창을 띄우지 않는다');
  showBox(selBox, r);
  const box = { x: r.left / innerWidth, y: r.top / innerHeight, w: r.width / innerWidth, h: r.height / innerHeight };

  const p = el('div', 'pop');
  const body = el('div', 'pop-body');
  const title = el('input', 'field title-in');
  title.placeholder = '제목';
  const text = el('textarea', 'field');
  text.rows = 4;
  text.placeholder = 'Comment';
  const row = el('div', 'row');
  const ok = el('button', 'btn primary', '추가');
  const no = el('button', 'btn', '취소');
  const imgs = imageField({ root, dropTarget: p });
  row.append(imgs.button, el('span', 'grow'), no, ok);
  body.append(title, text, imgs.strip, row);
  p.append(body);
  placePop(p, r);
  pop = p;
  title.focus();

  no.onclick = () => closePop();
  // 저장 중 — 추가 두 번 누르기 · Ctrl+Enter 키 반복으로 같은 Comment 가 둘 생기지 않게
  let saving = false;
  submit = async () => {
    if (saving) return;
    if (!title.value.trim() && !text.value.trim() && !imgs.refs.length) return text.focus();
    saving = true;
    ok.disabled = true;
    try {
      await save();
    } finally {
      saving = false;
      ok.disabled = false;
    }
  };
  /** 페이지를 그린 화면 — 다 그릴 때까지 기다려 저장한다(한 번만). 못 그렸거나 저장하지 못하면 없이 */
  let kept: Promise<{ sha: string; w: number; h: number } | null> | null = null;
  const keepDrawn = () =>
    (kept ??= (async () => {
      const d = await drawn;
      if (!d) return null;
      const r = await ask<{ sha: string; w: number; h: number }>({ t: 'storeShot', data: d.data });
      if (isRef(r) && 'w' in r) return { sha: r.sha, w: r.w, h: r.h };
      console.warn('테라리움: 페이지를 그린 화면을 저장하지 못했다 — 찍은 화면 없이 단다', { reply: r, w: d.w, h: d.h, kb: Math.round(d.data.length / 1024) });
      kept = null; // 저장이 막혔다 — 다음 추가 때 다시 저장해 본다
      return null;
    })());
  const save = async () => {
    const pic = shot ?? (drawn ? await keepDrawn() : null);
    // 그리는 동안 창이 닫혔다 — 저장하지 않는다
    if (pop !== p) return void console.warn('테라리움: 화면을 그리는 동안 작성 창이 닫혀 저장하지 않는다');
    const draft: Draft = {
      url,
      page: pageKey(url),
      pageTitle: document.title.trim().slice(0, 120) || undefined,
      anchor: { fp: fingerprint(target), ...(region ? { region } : {}), trail: trailOf(document), props: styleProps(target), page: url, html: snippetOf(target) },
      ...(pic ? { shot: { ...pic, box } } : {}),
      ...(title.value.trim() ? { title: title.value.trim() } : {}),
      ...(imgs.refs.length ? { images: imgs.refs } : {}),
      body: text.value.trim(),
    };
    const c = await ask<ExtComment>({ t: 'save', draft });
    if (!c || failed(c) || !c.id) {
      // 쓴 글은 그대로 — 작성 창을 닫지 않는다. 다시 추가를 누르면 다시 저장한다
      console.warn('테라리움: Comment 를 저장하지 못했다 — 작성 창과 쓴 글은 그대로 둔다', { reply: c, draft });
      // 저장하는 동안 단추를 막아 포커스가 창 밖으로 나갔으면 — 바로 이어 쓰고 Ctrl+Enter 로 다시 저장하게 본문으로
      if (pop === p && !p.contains(root.activeElement)) text.focus();
      return;
    }
    // 저장하는 동안 사용자가 창을 닫았거나 다른 것을 골랐으면 그 창은 건드리지 않는다
    if (pop !== p) return void (await load());
    closePop();
    await load();
    if (!pop) select(c.id);
  };
  ok.onclick = () => submit?.();
}

const when = (iso: string) => new Date(iso).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

async function view(c: ExtComment, n: number): Promise<void> {
  closePop();
  selected = c.id;
  const target = found.get(c.id);
  const r = target ? targetRect(target, c.anchor?.region) : new DOMRect(innerWidth / 2 - 170, 80, 0, 0);
  showBox(selBox, target ? r : null);
  const p = el('div', 'pop');
  const head = el('div', 'pop-head');
  const edit = el('button', 'btn icon', '편집');
  const del = el('button', 'btn icon', '지우기');
  const x = el('button', 'btn icon', '×');
  const check = el('button', `btn icon done-check${c.done ? ' is-on' : ''}`);
  check.innerHTML = c.done ? CHECK_ON : CHECK_OFF;
  check.title = c.done ? '완료 풀기' : '완료';
  check.setAttribute('aria-label', '완료');
  check.setAttribute('aria-pressed', String(!!c.done));
  check.onclick = async () => {
    const on = !c.done;
    const r = await ask<ExtComment>({ t: 'done', id: c.id, on });
    if (!r || failed(r)) return void console.warn('테라리움: 완료를 바꾸지 못했다 — 그대로 둔다', { id: c.id, on, reply: r });
    // 다시 받은 목록으로 창을 다시 그린다 — 완료해 숨긴 것이면(완료 보기가 아닐 때) 닫는다 (load)
    await load();
  };
  // 번호 태그는 왼쪽, 완료 체크는 오른쪽(닫기 앞) — 패널 카드 머리와 같은 차례
  head.append(el('span', 'no-tag', String(n)), el('span', 'grow'), edit, del, check, x);
  const body = el('div', 'pop-body');
  if (c.title) body.append(el('h3', 'v-title', c.title));
  body.append(el('div', 'v-meta', [c.author, when(c.createdAt)].filter(Boolean).join(' · ')));
  if (c.body) body.append(el('div', 'v-body', c.body));
  if (c.images?.length) body.append(imagesView(c.images, root));
  p.append(head, body);
  placePop(p, r);
  pop = p;
  shown = c;
  place();
  x.onclick = () => closePop();
  // 편집 — 제목 · 본문을 그 자리에서 고친다 (고친 기록은 history 에)
  edit.onclick = () => {
    const title = el('input', 'field title-in');
    title.placeholder = '제목';
    title.value = c.title ?? '';
    const text = el('textarea', 'field');
    text.rows = 4;
    text.value = c.body;
    const row = el('div', 'row');
    const ok = el('button', 'btn primary', '저장');
    const no = el('button', 'btn', '취소');
    const imgs = imageField({ root, dropTarget: p, initial: c.images });
    row.append(imgs.button, el('span', 'grow'), no, ok);
    body.replaceChildren(title, text, imgs.strip, row);
    edit.remove();
    editing = true;
    text.focus();
    no.onclick = () => {
      editing = false;
      if (list.some((x) => x.id === c.id)) select(c.id);
      else closePop(); // 편집하는 동안 다른 곳에서 지워졌다
    };
    let saving = false;
    submit = async () => {
      if (saving) return;
      if (!title.value.trim() && !text.value.trim() && !imgs.refs.length) return text.focus();
      const change = { id: c.id, title: title.value, body: text.value, images: imgs.refs };
      saving = true;
      ok.disabled = true;
      try {
        // 없는 Comment(그 사이 지워졌다)면 null 이 온다 — 이것도 고치지 못한 것
        const r = await ask<ExtComment>({ t: 'update', ...change });
        if (!r || failed(r)) {
          console.warn('테라리움: Comment 를 고치지 못했다 — 편집 창과 쓴 글은 그대로 둔다', { reply: r, change });
          if (pop === p && !p.contains(root.activeElement)) text.focus();
          return;
        }
        if (pop !== p) return void (await load());
        editing = false;
        await load();
        if (!pop || pop === p) select(c.id);
      } finally {
        saving = false;
        ok.disabled = false;
      }
    };
    ok.onclick = () => submit?.();
  };
  del.onclick = async () => {
    const r = await ask<boolean>({ t: 'remove', id: c.id });
    if (failed(r)) return void console.warn('테라리움: Comment 를 지우지 못했다 — 그대로 둔다', { id: c.id, reply: r });
    if (pop === p) closePop();
    await load();
  };
}

/* ── 마커 ─────────────────────────────────────────────────────────── */
let page = pageKey(location.href);
let list: ExtComment[] = [];
/** 완료한 Comment 도 보일지 — 이 링크 (패널의 완료 보기) */
let showDone = false;
const found = new Map<string, Element>();
const lastTry = new Map<string, number>();
const markEls = new Map<string, HTMLElement>();

/** 번호 — 패널과 같은 사이트 차례(service worker 가 붙인다), 없으면 이 링크 차례 */
const noOf = (c: ExtComment, i: number): number => (c as ExtComment & { no?: number }).no ?? i + 1;
/** 몇 번째로 부른 load — 늦게 온 앞의 응답이 새 목록을 덮지 않게 */
let loadSeq = 0;
/** 마지막으로 부른 load — 앞의 것을 기다리던 쪽(저장 뒤 select 등)은 새것이 끝날 때까지 기다린다 */
let latest: Promise<void> = Promise.resolve();
function load(): Promise<void> {
  const seq = ++loadSeq;
  latest = loadOnce(seq);
  return latest;
}
async function loadOnce(seq: number): Promise<void> {
  if (!alive()) return off();
  const at = page;
  const got = await ask<ExtComment[]>({ t: 'list', page: at });
  const done = await showDoneOf(at).catch((e: Error) => {
    console.warn('테라리움: 완료 보기 설정을 읽지 못했다 — 앞의 값 그대로', { page: at, showDone, error: e?.message ?? e });
    return showDone;
  });
  if (seq !== loadSeq) return latest; // 그 사이 다시 불렀다 — 새것이 그린다. 기다리던 쪽은 새것이 끝날 때까지
  if (!Array.isArray(got)) {
    // 목록을 받지 못했다 — 앞의 목록 · 마커를 그대로 둔다(빈 목록으로 지우지 않는다)
    console.warn('테라리움: Comment 목록을 받지 못했다 — 마커는 앞의 것 그대로 둔다', { page: at, reply: got, kept: list.length });
    return;
  }
  list = got;
  showDone = done;
  for (const id of [...markEls.keys()]) {
    if (list.some((c) => c.id === id)) continue;
    markEls.get(id)!.remove();
    markEls.delete(id);
    found.delete(id);
  }
  refreshView();
  place();
}

/** 열린 보기 창을 새 목록에 맞춘다 — 지워졌으면 닫고, 완료해 숨겼으면 닫고, 바뀌었으면 다시 그린다. 편집 중이면 쓴 글을 지키려 그대로 */
function refreshView(): void {
  if (!pop || composing || !selected) return;
  const id = selected;
  const i = list.findIndex((c) => c.id === id);
  if (editing) {
    if (i < 0) console.warn('테라리움: 편집 중인 Comment 가 목록에 없다(다른 곳에서 지워졌다) — 쓴 글을 지키려 편집 창은 그대로 둔다', { id, page });
    return;
  }
  if (i < 0) {
    console.warn('테라리움: 보던 Comment 가 목록에 없다(다른 곳에서 지워졌다) — 보기 창을 닫는다', { id, page });
    return closePop();
  }
  const c = list[i]!;
  if (c.done && !showDone) return closePop(); // 완료 — 마커와 함께 숨긴다
  if (JSON.stringify(c) !== JSON.stringify(shown)) void view(c, noOf(c, i));
}

function select(id: string): void {
  const i = list.findIndex((c) => c.id === id);
  if (i >= 0) void view(list[i], noOf(list[i], i));
  else console.warn('테라리움: 고른 Comment 가 이 링크의 목록에 없다', { id, page, comments: list.length });
}

/** 요소를 찾아 마커를 놓는다 — 이미 찾은 요소가 그대로면 그대로, 아니면 다시 찾기(1초에 한 번) */
function place(): void {
  const now = performance.now();
  list.forEach((c, i) => {
    const a = c.anchor;
    if (!a) return;
    // 완료 — 숨긴다. 완료 보기면 흐리게
    if (c.done && !showDone) {
      const old = markEls.get(c.id);
      if (old) old.style.display = 'none';
      return;
    }
    let t = found.get(c.id);
    if (!t || !t.isConnected || !stillMatches(a.fp, t)) {
      t = undefined;
      found.delete(c.id);
      if (now - (lastTry.get(c.id) ?? 0) > 1000) {
        lastTry.set(c.id, now);
        const m = resolve(document, a.fp);
        if (m) {
          t = m.el;
          found.set(c.id, t);
        }
      }
    }
    let m = markEls.get(c.id);
    if (!m) {
      m = el('div', 'marker');
      m.onclick = (e) => {
        e.stopPropagation();
        select(c.id);
      };
      marks.append(m);
      markEls.set(c.id, m);
    }
    m.textContent = String(noOf(c, i));
    m.title = c.title ?? '';
    m.classList.toggle('is-sel', selected === c.id);
    m.classList.toggle('is-done', !!c.done);
    const r = t ? targetRect(t, a.region) : null;
    const shown = !!r && (r.width > 0 || r.height > 0) && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    m.style.display = shown ? 'flex' : 'none';
    if (shown) m.style.transform = `translate(${Math.max(12, r!.left)}px, ${Math.max(12, r!.top)}px) translate(-50%, -50%)`;
    if (selected === c.id && r) showBox(selBox, r);
  });
}

let raf = 0;
const schedule = () => {
  if (!raf) raf = requestAnimationFrame(() => ((raf = 0), place()));
};

/* ── 녹화 중 조작 표시 ─────────────────────────────────────────────── */
let rec: { cursor: HTMLElement; keys: HTMLElement; typing: { el: HTMLElement; at: number } | null } | null = null;
const KEY_NAME: Record<string, string> = { ' ': 'Space', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc' };

function setTrace(on: boolean): void {
  if (on === !!rec) return;
  layer.classList.toggle('is-rec', on);
  if (!on) {
    rec?.cursor.remove();
    rec?.keys.remove();
    rec = null;
    return;
  }
  closePop();
  setPicker(false);
  const cursor = el('div', 'cursor');
  cursor.hidden = true;
  cursor.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 13.8 L10.6 20.5 L13.4 19.2 L10.4 12.6 L16.5 12.6 Z"/></svg>';
  const keys = el('div', 'keys');
  layer.append(cursor, keys);
  rec = { cursor, keys, typing: null };
}
function fade(k: HTMLElement): void {
  clearTimeout(Number(k.dataset.t));
  k.classList.remove('is-out');
  k.dataset.t = String(setTimeout(() => {
    k.classList.add('is-out');
    setTimeout(() => k.remove(), 300);
  }, 2600));
}
function traceKey(e: KeyboardEvent): void {
  if (!rec || e.type !== 'keydown' || /^(Control|Shift|Alt|Meta|CapsLock|Process|Unidentified)$/.test(e.key)) return;
  // shadow DOM 안의 칸도 — composedPath 의 첫 칸이 실제 입력 칸
  const t = (e.composedPath()[0] ?? e.target) as Element | null;
  const secret = !!t && t.tagName === 'INPUT' && (t as HTMLInputElement).type === 'password';
  const text = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
  const now = Date.now();
  if (text) {
    const ch = secret ? '•' : e.key;
    if (rec.typing?.el.isConnected && now - rec.typing.at < 1200) {
      rec.typing.el.textContent += ch;
      rec.typing.at = now;
      return fade(rec.typing.el);
    }
    const k = el('span', 'key', ch);
    rec.keys.append(k);
    rec.typing = { el: k, at: now };
    fade(k);
  } else {
    if (e.repeat && e.key !== 'Backspace') return;
    const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta'].filter(Boolean);
    const k = el('span', 'key', [...mods, KEY_NAME[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key)].join('+'));
    rec.keys.append(k);
    rec.typing = null;
    fade(k);
  }
  while (rec.keys.children.length > 5) rec.keys.firstElementChild!.remove();
}
function tracePoint(e: PointerEvent): void {
  if (!rec) return;
  const c = rec.cursor;
  c.hidden = false;
  c.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`;
  if (e.type === 'pointerdown') {
    c.classList.add('is-down');
    const r = el('span', 'ripple');
    Object.assign(r.style, { left: `${e.clientX}px`, top: `${e.clientY}px` });
    layer.append(r);
    setTimeout(() => r.remove(), 700);
  } else if (e.type === 'pointerup') c.classList.remove('is-down');
}

/* ── 연결 ─────────────────────────────────────────────────────────── */
const opts = { capture: true } as const;
const onPointerDown = (e: PointerEvent) => (tracePoint(e), onDown(e));
const onPointerMove = (e: PointerEvent) => (tracePoint(e), onMove(e));
const onPointerUp = (e: PointerEvent) => (tracePoint(e), onUp(e));
const onKeyAll = (e: KeyboardEvent) => (traceKey(e), onKey(e));
const mouseTypes = ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'] as const;
addEventListener('pointerdown', onPointerDown, opts);
addEventListener('pointermove', onPointerMove, opts);
addEventListener('pointerup', onPointerUp, opts);
for (const t of mouseTypes) addEventListener(t, onMouse, opts);
addEventListener('keydown', onKeyAll, opts);
addEventListener('keyup', onKeyAll, opts);
addEventListener('selectstart', onSelect, opts);
addEventListener('dragstart', onSelect, opts);
addEventListener('scroll', schedule, { capture: true, passive: true });
addEventListener('resize', schedule);
// 페이지를 떠난다(이동 · 새로고침 · 닫기) — 피커도 함께 꺼진다. 패널 단추가 바로 따르게 알린다
const onHide = () => {
  altDown = false;
  setPicker(false);
};
addEventListener('pagehide', onHide);
// 창을 떠난다(탭 바꿈 · 다른 창 · 패널 누름) · 탭이 숨는다 — Alt 의 keyup 이 오지 않으므로 뗀 것으로
const onBlur = (e: Event) => e.target === window && setAlt(false);
const onVis = () => document.visibilityState === 'hidden' && setAlt(false);
addEventListener('blur', onBlur);
document.addEventListener('visibilitychange', onVis);

/* ── 키보드 단축키 멈춤 — 설정(패널)에서 바꾸면 열린 탭 모두 바로 따른다 ── */
function setKeys(on: boolean): void {
  if (on === keysOn) return;
  keysOn = on;
  tellPicker(); // Alt 를 쥔 채 바뀌었다 — 단추도 따른다
  if (on) return;
  // 멈춘 순간 Alt 를 쥐고 있었다 — Alt 로 띄운 박스 · 시작한 끌기를 걷는다(피커로 시작한 것은 그대로)
  altUsed = false;
  if (!picker) {
    showBox(hoverBox, null);
    if (gesture) {
      gesture = null;
      showBox(dragBox, null);
    }
  }
}
const keysFrom = (v: unknown) => setKeys(!keysOffOf(v).includes(location.origin));
void chrome.storage.local
  .get('keysOff')
  .then((r) => w.__terrExt === me && keysFrom(r.keysOff))
  .catch((e: Error) => {
    console.warn('테라리움: 키보드 단축키 설정을 읽지 못했다 — 켠 것으로 둔다', { origin: location.origin, error: e?.message ?? e });
    if (w.__terrExt === me) setKeys(true);
  });

// 패널에서 완료 보기를 바꾸면 마커도 따른다 · 키보드 단축키 멈춤도
const onStore = (ch: Record<string, chrome.storage.StorageChange>, area: string) => {
  if (area !== 'local' || !alive()) return;
  if (ch.showDone) void load();
  if (ch.keysOff) keysFrom(ch.keysOff.newValue);
};
chrome.storage.onChanged.addListener(onStore);

/** 열린 창의 칸 순서와 단추 자리 — 닫힌 shadow root 라 밖(스모크)에서는 이것으로 본다 */
function popState(): { fields: string[]; buttons: { text: string; x: number; y: number }[]; imgs: number; srcs?: string[]; values?: string[]; viewTitle?: string | null; viewDone?: boolean | null; selected?: string | null } {
  if (!pop) return { fields: [], buttons: [], imgs: 0 };
  const fields = Array.from(pop.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input:not([type=file]), textarea'), (e) =>
    e.classList.contains('title-in') ? 'title' : e.tagName === 'TEXTAREA' ? 'body' : 'field');
  const buttons = Array.from(pop.querySelectorAll('button'), (e) => {
    const r = e.getBoundingClientRect();
    return { text: e.textContent?.trim() || (e.getAttribute('aria-label') ?? ''), x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const values = Array.from(pop.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input:not([type=file]), textarea'), (e) => e.value);
  const done = pop.querySelector('.done-check');
  return {
    fields,
    buttons,
    imgs: pop.querySelectorAll('img').length,
    srcs: Array.from(pop.querySelectorAll('img'), (i) => i.getAttribute('src')?.slice(0, 30) ?? ''),
    values,
    viewTitle: pop.querySelector('.v-title')?.textContent ?? null,
    viewDone: done ? done.getAttribute('aria-pressed') === 'true' : null,
    selected,
  };
}

/** 녹화 표시를 켜고 끈다 — Alt 를 쥔 채 바뀌면 패널 피커 단추도 따른다(녹화 중에는 Alt 로 고르지 않는다) */
function trace(on: boolean): void {
  setTrace(on);
  tellPicker();
}

const onMsg = (m: ToContent, _s: unknown, reply: (r: unknown) => void) => {
  // 지금 상태 — 패널 · 스모크가 묻는다 (보이는 마커 수 · 피커 · 녹화)
  if (m.t === 'state') return void reply({ page, comments: list.length, markers: [...markEls.values()].filter((e) => e.style.display === 'flex').length, picker, alt: altLit(), rec: !!rec, keys: keysOn, hover: hoverBox.style.display === 'block', drag: dragBox.style.display === 'block', pop: !!pop, pops: layer.querySelectorAll('.pop').length, layer: Array.from(layer.children, (c) => c.className), vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio, ...popState() });
  if (m.t === 'select') {
    select(m.id);
    return void reply(true);
  }
  if (m.t === 'picker') {
    setPicker(m.on ?? !picker);
    return void reply(true);
  }
  if (m.t === 'esc') escape();
  else if (m.t === 'refresh') void load();
  else if (m.t === 'trace') trace(m.on);
  else if (m.t === 'off') off();
};
chrome.runtime.onMessage.addListener(onMsg);

// 화면이 저절로 바뀌는 곳(표 갱신 · SPA 주소 바뀜)을 따라간다 — 3D 처럼 바쁜 사이트에서도 가볍게, 0.5초에 한 번
const timer = setInterval(() => {
  if (!alive()) return off();
  if (!host.isConnected) document.documentElement.append(host);
  const now = pageKey(location.href);
  if (now !== page) {
    // 쓰는 중인 창(작성 · 편집)은 닫지 않는다 — 쓴 글이 사라지지 않게. 작성은 고른 때의 링크에 단다
    if (composing || editing) console.warn('테라리움: 주소가 바뀌었지만 쓰는 중인 창은 그대로 둔다', { from: page, to: now, composing, editing });
    else closePop();
    page = now;
    void load();
  } else place();
}, 500);

function off(): void {
  altDown = false;
  setPicker(false); // 켜져 있었으면(Alt 로 켜진 모습도) 패널 단추에 꺼짐을 알린다 (사이트 끄기 · 다시 넣기)
  clearInterval(timer);
  removeEventListener('pointerdown', onPointerDown, opts);
  removeEventListener('pointermove', onPointerMove, opts);
  removeEventListener('pointerup', onPointerUp, opts);
  for (const t of mouseTypes) removeEventListener(t, onMouse, opts);
  removeEventListener('keydown', onKeyAll, opts);
  removeEventListener('keyup', onKeyAll, opts);
  removeEventListener('selectstart', onSelect, opts);
  removeEventListener('dragstart', onSelect, opts);
  removeEventListener('scroll', schedule, { capture: true });
  removeEventListener('resize', schedule);
  removeEventListener('pagehide', onHide);
  removeEventListener('blur', onBlur);
  document.removeEventListener('visibilitychange', onVis);
  try {
    chrome.runtime.onMessage.removeListener(onMsg);
    chrome.storage.onChanged.removeListener(onStore);
  } catch {
    /* 확장이 다시 불러와졌다 */
  }
  host.remove();
  if (w.__terrExt === me) delete w.__terrExt;
}
const me: Self = { off };
w.__terrExt = me;
void load();
// 녹화 중인 탭에 새로 들어왔다(새로고침 · 이동 · 확장 다시 불러오기) — 조작 표시를 다시 켠다.
// here = 이 탭이 녹화 중인 탭인가 (content script 는 제 탭 id 를 모르므로 service worker 가 견준다)
void ask<{ on: boolean; here?: boolean }>({ t: 'recState' }).then((r) => {
  if (failed(r) || !r) return void console.warn('테라리움: 녹화 상태를 묻지 못했다 — 조작 표시는 꺼 둔다', r);
  if (r.on && r.here && w.__terrExt === me) trace(true);
});

