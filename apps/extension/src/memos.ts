/// <reference types="chrome" />
/* 메모 — 페이지마다 사용자가 만드는 여러 장의 마크다운 글 (테라리움 문서의 자유 노트 탭 = Screen.notes · moreNotes 와 같은 모양: id · title · body)
 *   chrome.storage.local 'memos' = Record<열쇠, Memo[]>. 열쇠 = 사이트(origin), 예전 것은 링크(origin + pathname) — 보일 때는 같은 사이트의 것을 합친다(예전 링크 열쇠 다음에 사이트 열쇠).
 *   새 메모는 사이트 열쇠에. 차례를 바꾸면 그 사이트의 메모를 사이트 열쇠 하나로 모은다(내용은 그대로)
 *   편집기는 테라리움 노트와 같은 CodeMirror 라이브 미리보기 — 커서가 있는 줄만 원문, 나머지 줄은 서식으로 보인다. 저장은 마크다운 글 그대로
 *   예전 자유 노트(IndexedDB notes, 페이지마다 하나)는 migrateNotes() 가 한 번 "메모 1" 로 옮긴다 */
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorSelection, EditorState, type StateCommand } from '@codemirror/state';
import { EditorView, highlightActiveLine, keymap, placeholder } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { checkable, livePreview } from '@manna/ui/editor/livePreview';
import { continueList, markdown } from '@manna/ui/editor/markdownLang';
import { allNotes } from './db';
import { foldedOf, setFolded } from './fold';
import { originOf, sameSite } from './shared';

export interface Memo {
  id: string;
  title: string;
  /** 마크다운 */
  body: string;
  updatedAt: string;
}

const KEY = 'memos';
const MIGRATED = 'memosMigrated';
type Store = Record<string, Memo[]>;

const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 8);
const now = () => new Date().toISOString();

/* ── 저장 ─────────────────────────────────────────────────────────── */
async function readAll(): Promise<Store> {
  return ((await chrome.storage.local.get(KEY))[KEY] as Store | undefined) ?? {};
}

/** 읽고-고치고-쓰기를 한 줄로 — 빨리 이어진 저장이 서로를 덮지 않게 */
let chain: Promise<unknown> = Promise.resolve();
function change<T>(fn: (all: Store) => T): Promise<T> {
  const run = chain.then(async () => {
    const all = await readAll();
    const out = fn(all);
    for (const k of Object.keys(all)) if (!all[k]?.length) delete all[k];
    await chrome.storage.local.set({ [KEY]: all });
    return out;
  });
  chain = run.catch(() => {});
  return run;
}

/** 그 사이트의 열쇠 — 예전 링크 열쇠(이름 차례) 다음에 사이트 열쇠. 크롬 저장소는 열쇠를 이름 차례로 돌려주므로 늘 같은 차례가 되게 */
const siteKeys = (all: Store, key: string): string[] => {
  const site = originOf(key);
  const ks = Object.keys(all).filter((k) => sameSite(k, site));
  return [...ks.filter((k) => k !== site).sort(), ...ks.filter((k) => k === site)];
};
/** 그 사이트의 메모 — 예전 링크 열쇠의 것 다음에 사이트 열쇠의 것(새 메모) */
const siteList = (all: Store, key: string): Memo[] => siteKeys(all, key).flatMap((k) => all[k] ?? []);
/** 그 메모가 든 열쇠의 목록 */
const holder = (all: Store, key: string, id: string): Memo[] | undefined => siteKeys(all, key).map((k) => all[k]!).find((l) => l.some((x) => x.id === id));

export async function memosOf(key: string): Promise<Memo[]> {
  await chain;
  return siteList(await readAll(), key);
}

/** 다음 기본 이름 — "메모 N" (겹치지 않게) */
function nextTitle(list: Memo[]): string {
  let n = list.length + 1;
  while (list.some((m) => m.title === `메모 ${n}`)) n++;
  return `메모 ${n}`;
}

export function addMemo(key: string, title?: string): Promise<Memo> {
  return change((all) => {
    const m: Memo = { id: newId(), title: title?.trim() || nextTitle(siteList(all, key)), body: '', updatedAt: now() };
    (all[originOf(key)] ??= []).push(m);
    return m;
  });
}

export function saveMemo(key: string, id: string, patch: Partial<Pick<Memo, 'title' | 'body'>>): Promise<Memo | undefined> {
  return change((all) => {
    const m = holder(all, key, id)?.find((x) => x.id === id);
    if (!m) return undefined;
    if (patch.title !== undefined && patch.title.trim()) m.title = patch.title.trim();
    if (patch.body !== undefined) m.body = patch.body;
    m.updatedAt = now();
    return { ...m };
  });
}

/** 메모 차례 바꾸기 — to 는 옮긴 뒤의 자리 (프로그램의 노트 탭 moveNoteTab 과 같다: 첫 메모 = 첫 노트 탭) */
export function moveMemo(key: string, id: string, to: number): Promise<boolean> {
  return change((all) => {
    const list = siteList(all, key);
    const from = list.findIndex((x) => x.id === id);
    if (from < 0 || from === to) return false;
    list.splice(Math.max(0, Math.min(to, list.length - 1)), 0, list.splice(from, 1)[0]!);
    for (const k of Object.keys(all)) if (sameSite(k, key)) delete all[k];
    all[originOf(key)] = list;
    return true;
  });
}

/** 편집기 높이 — 모든 링크에 같이 (프로그램의 노트 칸 높이처럼 하나). null = 내용만큼 */
const HKEY = 'memoHeight';
async function heightOf(): Promise<number | null> {
  const v = (await chrome.storage.local.get(HKEY))[HKEY];
  return typeof v === 'number' ? v : null;
}
function setHeight(h: number | null): Promise<void> {
  return h == null ? chrome.storage.local.remove(HKEY) : chrome.storage.local.set({ [HKEY]: Math.round(h) });
}
let editorHeight: number | null = null;
const H_MIN = 60;
const hMax = () => Math.round(innerHeight * 0.8);

export function removeMemo(key: string, id: string): Promise<boolean> {
  return change((all) => {
    const list = holder(all, key, id) ?? [];
    const at = list.findIndex((x) => x.id === id);
    if (at < 0) return false;
    list.splice(at, 1);
    return true;
  });
}

/** 예전 자유 노트(IndexedDB 'terrarium' · 'notes', 페이지마다 하나) → 그 페이지의 "메모 1". 한 번만 (표시를 남긴다). 원래 노트는 지우지 않는다. 옮긴 개수를 돌려준다 */
let migrating: Promise<number> | null = null;
export function migrateNotes(): Promise<number> {
  migrating ??= (async () => {
    if ((await chrome.storage.local.get(MIGRATED))[MIGRATED]) return 0;
    const notes = (await allNotes()).filter((n) => n.body.trim());
    const n = await change((all) => {
      let moved = 0;
      for (const note of notes) {
        const list = (all[note.page] ??= []);
        if (list.some((m) => m.body === note.body)) continue;
        list.unshift({ id: newId(), title: list.some((m) => m.title === '메모 1') ? nextTitle(list) : '메모 1', body: note.body, updatedAt: note.updatedAt || now() });
        moved++;
      }
      return moved;
    });
    await chrome.storage.local.set({ [MIGRATED]: true });
    return n;
  })().finally(() => {
    migrating = null;
  });
  return migrating;
}

/* ── 편집기 — 테라리움 MarkdownEditor 와 같은 확장 묶음 ─────────────── */
const highlight = HighlightStyle.define([
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.monospace, fontFamily: 'ui-monospace, "Cascadia Mono", Consolas, monospace', fontSize: '0.92em', backgroundColor: 'var(--bg-2, #F5F5F4)', borderRadius: '4px' },
  { tag: tags.link, color: 'var(--accent, #3F7D2B)', textDecoration: 'underline' },
  { tag: tags.url, color: 'var(--text-2, #57534E)' },
  { tag: tags.heading, fontWeight: '700' },
  { tag: tags.quote, color: 'var(--text-2, #57534E)' },
  { tag: [tags.processingInstruction, tags.contentSeparator], color: 'var(--text-2, #57534E)' },
]);

/** 선택 영역을 기호로 감싸거나 푼다 (Ctrl+B 굵게, Ctrl+I 기울임) */
function wrap(mark: string): StateCommand {
  return ({ state, dispatch }) => {
    const tr = state.changeByRange((r) => {
      const n = mark.length;
      if (state.sliceDoc(r.from - n, r.from) === mark && state.sliceDoc(r.to, r.to + n) === mark) {
        return { changes: [{ from: r.from - n, to: r.from }, { from: r.to, to: r.to + n }], range: EditorSelection.range(r.from - n, r.to - n) };
      }
      return { changes: { from: r.from, to: r.to, insert: mark + state.sliceDoc(r.from, r.to) + mark }, range: EditorSelection.range(r.from + n, r.to + n) };
    });
    dispatch(state.update(tr, { userEvent: 'input.format' }));
    return true;
  };
}

/* ── 그리기 ───────────────────────────────────────────────────────── */
const CSS = `
/* 카드형(시안 A) — 흰 카드 머리에 탭이 붙고, 고른 탭 아래 잎색 줄. 색은 패널 변수(테라리움이 기본) */
.memo { --memo-card: var(--card, var(--bg, #FFFFFF)); --memo-head: var(--bg-2, #F5F5F4); --memo-line: var(--border, #E7E5E4); --memo-soft: var(--bg-2, #F5F5F4);
  display: flex; flex-direction: column; background: var(--memo-card); border: 1px solid var(--memo-line); border-radius: var(--r, 6px); overflow: hidden; }
:root[data-theme="terrarium"] .memo { --memo-head: var(--bg); --memo-soft: var(--bg); }
.memo-tabs { display: flex; align-items: stretch; min-height: 34px; background: var(--memo-head); border-bottom: 1px solid var(--memo-line); overflow-x: auto; scrollbar-width: none; }
.memo.is-folded .memo-tabs { border-bottom: 0; }
.memo-tabs::-webkit-scrollbar { display: none; }
.memo-tabs > * { box-sizing: border-box; flex: none; display: inline-flex; align-items: center; justify-content: center; line-height: 1; }
.memo-fold, .memo-add { width: 34px; border: 0; background: none; color: var(--text-2, #57534E); font: inherit; font-size: 14px; padding: 0; cursor: pointer; }
.memo-fold:hover, .memo-add:hover { color: var(--text, #1C1917); }
.memo-tab { max-width: 70%; border-right: 1px solid var(--memo-line); background: transparent; }
.memo-tabs > .memo-tab:first-of-type { border-left: 1px solid var(--memo-line); }
.memo-tab.is-on { background: var(--memo-card); box-shadow: inset 0 -2px 0 var(--accent, #3F7D2B); margin-bottom: -1px; }
.memo-tab[draggable="true"] { cursor: grab; }
.memo-tab.is-dragging { opacity: .45; }
.memo-tab.drop-before { box-shadow: inset 3px 0 0 0 var(--accent, #3F7D2B); }
.memo-tab.drop-after { box-shadow: inset -3px 0 0 0 var(--accent, #3F7D2B); }
.memo-tab > button, .memo-tab > input { height: 100%; display: inline-flex; align-items: center; line-height: 1; }
.memo-name { border: 0; background: none; color: var(--text-2, #57534E); font-family: inherit; font-size: 12px; font-weight: 500; padding: 0 12px; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 160px; }
.memo-tab.is-on .memo-name { color: var(--text, #1C1917); font-weight: 600; padding-right: 4px; }
.memo-name:hover { color: var(--text, #1C1917); }
.memo-x { border: 0; background: none; color: var(--text-2, #57534E); opacity: .7; font: inherit; font-size: 13px; padding: 0 10px 0 2px; cursor: pointer; }
.memo-x:hover { opacity: 1; color: var(--danger, #dc2626); }
.memo-input { width: 120px; border: 0; outline: none; background: transparent; color: var(--text, #1C1917); font-family: inherit; font-size: 12px; font-weight: 600; padding: 0 12px; }
.memo-editor { background: var(--memo-card); }
.memo-editor.is-sized .cm-editor { height: 100%; }
.memo-editor.is-sized .cm-scroller { max-height: none; }
.memo-editor.is-sized .cm-content { min-height: 0; }
.memo-editor .cm-editor { background: transparent; color: var(--text, #1C1917); font-size: 13px; }
.memo-editor .cm-editor.cm-focused { outline: none; }
.memo-editor .cm-scroller { font-family: inherit; line-height: 1.6; max-height: 50vh; overflow: auto; }
.memo-editor .cm-content { padding: 12px 0 4px; min-height: 92px; caret-color: var(--accent, #3F7D2B); }
.memo-editor .cm-line { padding: 1px 16px; }
.memo-editor .cm-activeLine { background: transparent; }
.memo-editor .cm-focused .cm-activeLine { background: var(--memo-soft); font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 12px; }
.memo-editor .cm-placeholder { color: var(--text-2, #57534E); }
.memo-editor .cm-cursor { border-left-color: var(--accent, #3F7D2B); }
.memo-editor .cm-h { font-weight: 700; letter-spacing: -.01em; }
.memo-editor .cm-h1 { font-size: 15px; padding-bottom: 3px; }
.memo-editor .cm-h2 { font-size: 14px; padding-bottom: 2px; }
.memo-editor .cm-h3 { font-size: 13px; }
.memo-editor .cm-quote { background: var(--memo-soft); color: var(--text-2, #57534E); margin: 0 16px; padding: 3px 10px; border-radius: var(--r-in, 4px); }
.memo-editor .cm-codeblock { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 12px; background: var(--memo-soft); }
.memo-editor .cm-fence { line-height: 8px; font-size: 1px; }
.memo-editor .cm-bullet { display: inline-block; width: 13px; font-size: 0; vertical-align: middle; }
.memo-editor .cm-bullet::before { content: ''; display: inline-block; width: 5px; height: 5px; border-radius: 50%; background: var(--accent, #3F7D2B); vertical-align: middle; }
.memo-editor .cm-task { appearance: none; -webkit-appearance: none; box-sizing: border-box; width: 15px; height: 15px; margin: 0 8px 0 0; vertical-align: -2px; border: 1.5px solid var(--text-2, #9BA894); border-radius: 3px; background: var(--memo-card) center / 9px 9px no-repeat; cursor: pointer; opacity: .85; }
.memo-editor .cm-task:checked { background-color: var(--accent, #3F7D2B); border-color: var(--accent, #3F7D2B); opacity: 1;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'%3E%3Cpath d='M1.5 5.2 4 7.6 8.6 2.6' fill='none' stroke='%23fff' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"); }
.memo-editor .cm-done { color: var(--text-2, #57534E); text-decoration: line-through; text-decoration-color: var(--text-2, #57534E); }
.memo-editor .cm-hr { display: inline-block; width: 100%; height: 1px; vertical-align: middle; background: var(--memo-line); }
.memo-grip { height: 14px; flex: none; cursor: ns-resize; display: flex; align-items: center; justify-content: center; touch-action: none; background: var(--memo-card); }
.memo-grip::before { content: ''; width: 32px; height: 4px; border-radius: 2px; background: var(--text-2, #57534E); opacity: .25; }
.memo-grip:hover::before, .memo-grip.is-on::before { background: var(--accent, #3F7D2B); opacity: 1; }
`;
let styled = false;
function style(): void {
  if (styled) return;
  styled = true;
  const s = document.createElement('style');
  s.dataset.memo = '';
  s.textContent = CSS;
  document.head.append(s);
}

interface Mounted {
  host: HTMLElement;
  page: string;
  list: Memo[];
  cur: string | null;
  renaming: string | null;
  view: EditorView | null;
  timer: number;
  /** 아직 저장하지 않은 본문 */
  pending: { page: string; id: string; body: string } | null;
  /** 접힘 — 탭 줄만 보인다 */
  folded: boolean;
}
const mounted = new Map<HTMLElement, Mounted>();
/** 페이지마다 마지막에 고른 메모 */
const lastPick = new Map<string, string>();

function flush(m: Mounted): void {
  clearTimeout(m.timer);
  const p = m.pending;
  m.pending = null;
  if (p) void saveMemo(p.page, p.id, { body: p.body });
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.className = cls;
  if (text) e.textContent = text;
  return e;
};

function destroyEditor(m: Mounted): void {
  flush(m);
  const v = m.view;
  m.view = null;
  if (!v) return;
  if (v.contentDOM.contains(document.activeElement)) v.contentDOM.blur();
  v.destroy();
}

function editor(m: Mounted, memo: Memo): HTMLElement {
  const box = el('div', 'memo-editor');
  const page = m.page;
  const id = memo.id;
  m.view = new EditorView({
    parent: box,
    state: EditorState.create({
      doc: memo.body,
      extensions: [
        history(),
        keymap.of([{ key: 'Mod-b', run: wrap('**') }, { key: 'Mod-i', run: wrap('*') }, { key: 'Enter', run: continueList }, ...historyKeymap, ...defaultKeymap]),
        markdown(),
        syntaxHighlighting(highlight),
        livePreview,
        highlightActiveLine(),
        checkable.of(true),
        EditorView.lineWrapping,
        placeholder('메모'),
        EditorView.contentAttributes.of({ 'aria-label': memo.title }),
        EditorView.updateListener.of((u) => {
          if (!u.docChanged) return;
          const body = u.state.doc.toString();
          const x = m.list.find((y) => y.id === id);
          if (x) x.body = body;
          m.pending = { page, id, body };
          // 체크박스는 바로, 타이핑은 잠깐 모아서
          if (u.transactions.some((t) => t.isUserEvent('input.check'))) return flush(m);
          clearTimeout(m.timer);
          m.timer = setTimeout(() => flush(m), 500) as unknown as number;
        }),
        EditorView.domEventHandlers({ blur: () => flush(m) }),
      ],
    }),
  });
  return box;
}

function withGrip(box: HTMLElement): HTMLElement[] {
  sizeBox(box);
  return [box, grip(box)];
}

function xButton(m: Mounted, memo: Memo): HTMLButtonElement {
  const x = el('button', 'memo-x', '×');
  x.type = 'button';
  x.setAttribute('aria-label', '지우기');
  x.onclick = async () => {
    if (!confirm(`"${memo.title}" 메모를 지울까요?`)) return;
    if (m.pending?.id === memo.id) {
      clearTimeout(m.timer);
      m.pending = null;
    }
    const at = m.list.findIndex((y) => y.id === memo.id);
    m.list = m.list.filter((y) => y.id !== memo.id);
    m.cur = m.list[Math.min(at, m.list.length - 1)]?.id ?? null;
    if (m.cur) lastPick.set(m.page, m.cur);
    draw(m);
    await removeMemo(m.page, memo.id);
  };
  return x;
}

function draw(m: Mounted): void {
  destroyEditor(m);
  const root = el('div', `memo${m.folded ? ' is-folded' : ''}`);
  const row = el('div', 'memo-tabs');
  row.setAttribute('role', 'tablist');
  if (m.list.length) {
    const fold = el('button', 'memo-fold', m.folded ? '▸' : '▾');
    fold.type = 'button';
    fold.title = m.folded ? '펴기' : '접기';
    fold.setAttribute('aria-expanded', String(!m.folded));
    fold.onclick = () => {
      flush(m);
      m.folded = !m.folded;
      void setFolded(m.page, ['memo'], m.folded);
      draw(m);
    };
    row.append(fold);
  }
  for (const memo of m.list) {
    const on = memo.id === m.cur;
    const tab = el('div', `memo-tab${on ? ' is-on' : ''}`);
    tab.dataset.id = memo.id;
    if (m.renaming !== memo.id) draggableTab(m, tab, memo.id);
    if (m.renaming === memo.id) {
      const input = el('input', 'memo-input');
      input.value = memo.title;
      input.maxLength = 40;
      input.setAttribute('aria-label', '이름');
      let done = false;
      const finish = (save: boolean) => {
        if (done) return;
        done = true;
        m.renaming = null;
        const v = input.value.trim();
        if (save && v && v !== memo.title) {
          memo.title = v;
          void saveMemo(m.page, memo.id, { title: v });
        }
        draw(m);
      };
      input.onkeydown = (e) => {
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') {
          e.stopPropagation();
          finish(false);
        }
      };
      input.onblur = () => finish(true);
      tab.append(input);
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    } else {
      const name = el('button', 'memo-name', memo.title);
      name.type = 'button';
      name.setAttribute('role', 'tab');
      name.setAttribute('aria-selected', String(on));
      name.onclick = () => {
        if (m.folded) {
          m.folded = false;
          void setFolded(m.page, ['memo'], false);
          m.cur = memo.id;
          lastPick.set(m.page, memo.id);
          return draw(m);
        }
        select(m, memo.id);
      };
      name.ondblclick = () => {
        select(m, memo.id);
        m.renaming = memo.id;
        draw(m);
      };
      tab.append(name);
      if (on) tab.append(xButton(m, memo));
    }
    row.append(tab);
  }
  const add = el('button', 'memo-add', '+');
  add.type = 'button';
  add.setAttribute('aria-label', '메모 추가');
  add.onclick = async () => {
    flush(m);
    const memo = await addMemo(m.page);
    if (mounted.get(m.host) !== m) return;
    m.list.push(memo);
    m.cur = memo.id;
    if (m.folded) void setFolded(m.page, ['memo'], (m.folded = false));
    lastPick.set(m.page, memo.id);
    draw(m);
    m.view?.focus();
  };
  row.append(add);
  root.append(row);
  const memo = m.list.find((x) => x.id === m.cur);
  if (memo && !m.folded) root.append(...withGrip(editor(m, memo)));
  m.host.replaceChildren(root);
}

/** 탭 끌기 — 좌우로 옮겨 차례를 바꾼다. 놓을 자리에 세로 줄 */
let tabDrag: string | null = null;
function draggableTab(m: Mounted, tab: HTMLElement, id: string): void {
  tab.draggable = true;
  tab.ondragstart = (e) => {
    tabDrag = id;
    e.dataTransfer?.setData('text/x-terr-memo', id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    tab.classList.add('is-dragging');
  };
  const clear = () => tab.parentElement?.querySelectorAll('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after'));
  tab.ondragend = () => {
    tabDrag = null;
    tab.classList.remove('is-dragging');
    clear();
  };
  const left = (e: DragEvent) => {
    const r = tab.getBoundingClientRect();
    return e.clientX < r.left + r.width / 2;
  };
  tab.ondragover = (e) => {
    if (!tabDrag) return;
    e.preventDefault();
    e.stopPropagation();
    clear();
    if (tabDrag !== id) tab.classList.add(left(e) ? 'drop-before' : 'drop-after');
  };
  tab.ondrop = (e) => {
    if (!tabDrag) return;
    e.preventDefault();
    e.stopPropagation();
    const from = tabDrag;
    tabDrag = null;
    clear();
    if (from === id) return;
    flush(m);
    const moving = m.list.find((x) => x.id === from);
    if (!moving) return;
    const rest = m.list.filter((x) => x.id !== from);
    const at = rest.findIndex((x) => x.id === id) + (left(e) ? 0 : 1);
    rest.splice(at, 0, moving);
    m.list = rest;
    draw(m);
    void moveMemo(m.page, from, at);
  };
}

/** 편집기 높이 손잡이 — 아래 가장자리를 끌어 바꾸고, 두 번 누르면 내용만큼으로 */
function grip(box: HTMLElement): HTMLElement {
  const g = el('div', 'memo-grip');
  g.title = '높이';
  g.setAttribute('role', 'separator');
  g.setAttribute('aria-orientation', 'horizontal');
  g.onpointerdown = (e) => {
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    g.classList.add('is-on');
    const y0 = e.clientY;
    const h0 = box.getBoundingClientRect().height;
    const move = (ev: PointerEvent) => {
      editorHeight = Math.max(H_MIN, Math.min(hMax(), h0 + ev.clientY - y0));
      sizeBox(box);
    };
    const up = () => {
      g.classList.remove('is-on');
      g.removeEventListener('pointermove', move);
      g.removeEventListener('pointerup', up);
      g.removeEventListener('pointercancel', up);
      void setHeight(editorHeight);
    };
    g.addEventListener('pointermove', move);
    g.addEventListener('pointerup', up);
    g.addEventListener('pointercancel', up);
  };
  g.ondblclick = () => {
    editorHeight = null;
    sizeBox(box);
    void setHeight(null);
  };
  return g;
}
function sizeBox(box: HTMLElement): void {
  box.classList.toggle('is-sized', editorHeight != null);
  box.style.height = editorHeight == null ? '' : `${editorHeight}px`;
}

/** 탭 고르기 — 탭 줄은 그대로 두고 표시 · 편집기만 바꾼다 (두 번 누르기가 같은 단추에 닿게) */
function select(m: Mounted, id: string): void {
  if (m.cur === id) return;
  const memo = m.list.find((x) => x.id === id);
  const root = m.host.querySelector<HTMLElement>(':scope > .memo');
  if (!memo || !root) return;
  destroyEditor(m);
  m.cur = id;
  lastPick.set(m.page, id);
  for (const tab of root.querySelectorAll<HTMLElement>('.memo-tab')) {
    const on = tab.dataset.id === id;
    tab.classList.toggle('is-on', on);
    tab.querySelector('.memo-name')?.setAttribute('aria-selected', String(on));
    tab.querySelector('.memo-x')?.remove();
    if (on) tab.append(xButton(m, memo));
  }
  root.querySelector('.memo-editor')?.remove();
  root.querySelector('.memo-grip')?.remove();
  if (!m.folded) root.append(...withGrip(editor(m, memo)));
}

const same = (a: Memo[], b: Memo[]) => a.length === b.length && a.every((x, i) => x.id === b[i]!.id && x.title === b[i]!.title && x.body === b[i]!.body);

/** 다른 곳(다른 창의 패널)에서 바뀌면 — 고치는 중이 아닐 때만 다시 그린다 */
let listening = false;
function listen(): void {
  if (listening) return;
  listening = true;
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local' || !ch[KEY]) return;
    const all = (ch[KEY].newValue as Store | undefined) ?? {};
    for (const m of [...mounted.values()]) {
      if (!m.host.isConnected) {
        destroyEditor(m);
        mounted.delete(m.host);
        continue;
      }
      const list = siteList(all, m.page);
      if (m.pending || m.renaming || m.host.contains(document.activeElement) || same(list, m.list)) continue;
      m.list = list.map((x) => ({ ...x }));
      if (!m.list.some((x) => x.id === m.cur)) m.cur = m.list[0]?.id ?? null;
      draw(m);
    }
  });
}

/** host 안에 그 페이지의 메모 탭 줄과 편집기를 그린다. 같은 host 에 다른 페이지로 다시 부르면 그 페이지로 바뀐다 */
export function mountMemos(host: HTMLElement, page: string): void {
  style();
  listen();
  const old = mounted.get(host);
  if (old?.page === page && host.firstChild) return;
  if (old) destroyEditor(old);
  const m: Mounted = { host, page, list: [], cur: null, renaming: null, view: null, timer: 0, pending: null, folded: false };
  mounted.set(host, m);
  host.replaceChildren();
  void (async () => {
    await migrateNotes().catch(() => 0);
    const list = await memosOf(page);
    m.folded = (await foldedOf(page).catch(() => new Set<string>())).has('memo');
    editorHeight = await heightOf().catch(() => null);
    if (mounted.get(host) !== m) return;
    m.list = list.map((x) => ({ ...x }));
    const last = lastPick.get(page);
    m.cur = m.list.some((x) => x.id === last) ? last! : (m.list[0]?.id ?? null);
    draw(m);
  })();
}

/** 메모 칸 모두 접기 · 펴기 — 패널의 "모두 접기" */
export async function foldMemos(on: boolean): Promise<void> {
  for (const m of mounted.values()) {
    if (!m.host.isConnected || m.folded === on) continue;
    flush(m);
    m.folded = on;
    if (m.list.length) draw(m);
    await setFolded(m.page, ['memo'], on);
  }
}
