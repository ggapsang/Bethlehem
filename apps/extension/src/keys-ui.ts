/// <reference types="chrome" />
/* 테라리움 확장 — 설정 창의 "키보드 단축키" 칸 (사이드 패널 쪽)
 *   사이트(origin)마다 페이지의 키보드 단축키(Alt+클릭 · Alt+드래그)를 멈춘다 — Alt 를 제 단축키로 쓰는 사이트.
 *   마우스(피커 단추)는 그대로. 저장은 chrome.storage.local keysOff(멈춘 사이트 목록) — 열린 탭의 content script 가 바로 따른다.
 *   크롬 단축키(manifest commands — Alt+Shift+C 등)는 확장이 끌 수 없어 크롬의 단축키 화면을 연다 */
import { keysOff, keysOffOf, setKeysOff } from './shared';

const warn = (what: string, ...v: unknown[]) => console.warn(`테라리움: ${what}`, ...v);
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const OPEN14 = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3H3v10h10V9"/><path d="M10 3h3v3M13 3 7.5 8.5"/></svg>';
const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

/** 설정 창에 늘 같은 칸 — 다시 그려도(설정 창 · 사이트 바뀜 · 저장소 바뀜) 이 안만 바꾼다 */
const box = el('section', 'keys');
box.setAttribute('aria-label', '키보드 단축키');
let site = () => '';
let off: string[] = [];
/** 쓰는 중 — 누른 대로 먼저 그리고, 저장이 끝나면 저장소 값으로. 빠르게 여러 번 눌러도 차례로 저장한다(앞의 것을 덮지 않게) */
let busy = 0;
let chain: Promise<unknown> = Promise.resolve();

function sw(s: string, cur: boolean): HTMLElement {
  const on = !off.includes(s);
  const r = el('div', `krow${cur ? ' is-cur' : ''}`);
  r.dataset.site = s;
  const name = el('span', 'site', hostOf(s));
  name.title = s;
  r.append(name);
  if (cur) r.append(el('span', 'cur-badge', '지금 사이트'));
  r.append(el('span', 'grow'), el('span', `kstate${on ? '' : ' is-off'}`, on ? '켜짐' : '꺼짐'));
  const b = el('button', `kswitch${on ? ' is-on' : ''}`);
  b.type = 'button';
  b.setAttribute('role', 'switch');
  b.setAttribute('aria-checked', String(on));
  b.setAttribute('aria-label', `${hostOf(s)} 키보드 단축키`);
  b.title = on ? '끄기' : '켜기';
  b.append(el('i'));
  b.onclick = () => void flip(s, on);
  r.append(b);
  return r;
}

async function flip(s: string, wasOn: boolean): Promise<void> {
  busy++;
  off = wasOn ? [...off.filter((x) => x !== s), s] : off.filter((x) => x !== s);
  draw();
  box.querySelector<HTMLElement>(`.krow[data-site="${CSS.escape(s)}"] .kswitch`)?.focus();
  try {
    const save = chain.then(() => setKeysOff(s, wasOn));
    chain = save.catch(() => {});
    const saved = await save;
    if (busy === 1) off = saved;
  } catch (e) {
    warn('키보드 단축키 설정을 저장하지 못했다 — 저장된 값으로 되돌린다', { site: s, off: wasOn, error: (e as Error)?.message ?? e });
    off = await keysOff().catch((x: Error) => (warn('키보드 단축키 설정을 읽지 못했다', x?.message ?? x), off));
  } finally {
    busy--;
  }
  draw();
}

/** 칸을 다시 그린다 — 지금 사이트 줄 맨 위, 그 아래 멈춘 다른 사이트 */
export function drawKeys(): HTMLElement {
  const here = site();
  const lbl = el('div', 'sec-lbl', '키보드 단축키');
  lbl.append(el('span', 'sec-n', 'Alt+클릭 · Alt+드래그'), el('span', 'grow'));
  const cr = el('button', 'btn small kcr');
  cr.type = 'button';
  cr.title = 'chrome://extensions/shortcuts';
  cr.innerHTML = OPEN14;
  cr.append(document.createTextNode('크롬 단축키'));
  cr.onclick = () =>
    void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }).catch((e: Error) => warn('크롬 단축키 화면을 열지 못했다', e?.message ?? e));
  lbl.append(cr);
  const rows = [...(here ? [sw(here, true)] : []), ...off.filter((s) => s !== here).map((s) => sw(s, false))];
  const list = el('div', 'klist');
  list.append(...rows);
  list.hidden = !rows.length;
  box.replaceChildren(lbl, list);
  return box;
}
const draw = () => void drawKeys();

export function initKeys(o: { site: () => string }): void {
  site = o.site;
  void keysOff()
    .then((v) => {
      off = v;
      draw();
    })
    .catch((e: Error) => warn('키보드 단축키 설정을 읽지 못했다 — 모두 켠 것으로 보인다', e?.message ?? e));
  // 다른 창의 패널 · 다른 곳에서 바꾸면 따른다 (누르는 중이면 저장이 끝난 뒤 그린다)
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local' || !ch.keysOff || busy) return;
    off = keysOffOf(ch.keysOff.newValue);
    draw();
  });
}
