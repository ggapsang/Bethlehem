/// <reference types="chrome" />
/* 테라리움 확장 — 사이드 패널
 *   - 피커 · 녹화 · 내보내기(지금 링크 하나 → 테라리움 파일 하나: 버전 · 이름 넣기)
 *   - 지금 링크(origin + pathname)만 보인다: 메모 · 그룹(그룹 안에 그룹) · Comment 카드(편집 · 옮기기 · 지우기)
 *   - ＋ Comment — 피커 없이 화면 전체에 다는 Comment (화면을 찍지 않는다 — 비어 있는 Comment)
 *   - 메모 · 카드는 접을 수 있다 (링크마다 기억 — fold.ts)
 *   - 카드를 끌어 그룹에 넣고, 보이는 차례를 바꾼다 (번호는 그대로 — order.ts) */
import { imageField, imagesView } from './attach';
import { commentsOf, getBlob } from './db';
import { exportLink, lastVersion, nextVersion, recordVersion } from './export';
import { foldedOf, setFolded } from './fold';
import { foldMemos, memosOf, mountMemos } from './memos';
import { orderOf, setOrder, sortBy } from './order';
import { CHECK_OFF, CHECK_ON, groupPath, pageKey, subtree, setShowDone, settings, showDoneOf, shortUrl, type ExtComment, type Group, type RecState, type Settings, type ToContent, type ToWorker } from './shared';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <T = unknown>(m: ToWorker): Promise<T> => chrome.runtime.sendMessage(m);
const toTab = (m: ToContent) => (tab?.id == null ? Promise.reject(new Error('no tab')) : chrome.tabs.sendMessage(tab.id, m));
/** 찍은 화면 · 녹화 클립 — 다시 그려도 같은 요소를 쓴다 (영상이 다시 불러와지며 돌지 않게). 키 = 종류:sha */
const media = new Map<string, { url: string; node: HTMLImageElement | HTMLVideoElement }>();
let used = new Set<string>();
let folded = new Set<string>();
let tab: chrome.tabs.Tab | undefined;
let page = '';
let s: Settings = { sites: [], groups: [], sig: '' };
let editing: string | null = null; // 편집 중인 Comment 카드
/** 이름을 받는 중 — null: 맨 위에 새 그룹, 그룹 id: 그 안에 새 그룹 */
let naming: string | null | undefined;
let renaming: string | null = null;
let memosFor = '';
let seq = 0;
/** 보이는 차례(이 링크의 Comment id) · Comment 마다 든 그룹 — 끌어 놓기에서 쓴다 */
let shown: string[] = [];
let homeOf = new Map<string, string | undefined>();
let dragId: string | null = null;
let dragFrom: Element | null = null;
/** 끌고 있는 그룹 — 카드 끌기(dragId)와 따로 */
let dragGroup: string | null = null;
/** 완료한 Comment 도 보일지 — 이 링크 */
let showDone = false;
const closed = new Set<string>(JSON.parse(localStorage.getItem('closed') ?? '[]') as string[]);

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const say = (text: string, err = false) => {
  $('msg').textContent = text;
  $('msg').classList.toggle('is-err', err);
};
/** 그림 · 영상 요소 — 앞서 그린 것이 있으면 그대로 옮겨 쓴다. 다른 그리기가 시작됐으면 null */
async function mediaNode<K extends 'img' | 'video'>(kind: K, sha: string, my: number): Promise<HTMLElementTagNameMap[K] | null> {
  const key = `${kind}:${sha}`;
  const hit = media.get(key);
  if (my !== seq) return null;
  if (hit && !used.has(key)) {
    used.add(key);
    return hit.node as HTMLElementTagNameMap[K];
  }
  const b = await getBlob(sha);
  if (!b || my !== seq) return null;
  const url = URL.createObjectURL(b.data);
  const node = el(kind);
  node.src = url;
  if (node instanceof HTMLVideoElement) {
    node.controls = true;
    node.muted = true;
    node.loop = true;
  }
  if (used.has(key)) {
    // 같은 그림이 한 번 더 — 따로 하나 (기억해 두지 않는다)
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return node;
  }
  used.add(key);
  media.set(key, { url, node });
  return node;
}
const when = (iso: string) => new Date(iso).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const isWeb = (u: string) => /^https?:/.test(u);
const groupsHere = () => s.groups.filter((g) => g.page === page);

/* ── 그리기 ───────────────────────────────────────────────────────── */
async function render(): Promise<void> {
  const my = ++seq;
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  s = await settings();
  const url = tab?.url ?? '';
  const web = isWeb(url);
  const next = web ? pageKey(url) : '';
  if (next !== page) {
    // 다른 링크 — 그 링크에 걸린 입력은 접는다
    editing = null;
    naming = undefined;
    renaming = null;
    $('c-form').hidden = true;
    $('ex-form').hidden = true;
  }
  page = next;
  const list = page ? await commentsOf(page) : [];
  if (my !== seq) return;

  $('link').hidden = !web;
  $<HTMLButtonElement>('export').disabled = !web;
  $<HTMLButtonElement>('pick').disabled = !web;
  if (!web) return void $('list').replaceChildren();
  folded = await foldedOf(page).catch(() => new Set<string>());
  const order = await orderOf(page).catch(() => [] as string[]);
  showDone = await showDoneOf(page).catch(() => false);
  if (my !== seq) return;
  const title = tab?.title?.trim() || list.find((c) => c.pageTitle)?.pageTitle || shortUrl(page);
  $('l-title').textContent = title;
  $('l-title').title = title;
  $('l-path').textContent = shortUrl(page);
  $('l-path').title = url;
  if (memosFor !== page) {
    memosFor = page;
    mountMemos($('memos'), page);
  }

  // 그룹 나무 — 번호는 이 링크 안의 단 차례 (마커와 같다)
  used = new Set();
  const groups = groupsHere();
  const known = new Set(groups.map((g) => g.id));
  const no = new Map(list.map((c, i) => [c.id, i + 1]));
  shown = sortBy(list.map((c) => c.id), order);
  const at = new Map(shown.map((id, i) => [id, i]));
  homeOf = new Map(list.map((c) => [c.id, c.group && known.has(c.group) ? c.group : undefined]));
  // 완료한 것은 "완료 보기" 일 때만 — 번호는 전체 차례 그대로 (프로그램과 같다)
  const visible = showDone ? list : list.filter((c) => !c.done);
  const inGroup = (id: string | undefined) => visible.filter((c) => homeOf.get(c.id) === id).sort((a, b) => at.get(a.id)! - at.get(b.id)!);
  const count = (id: string): number => inGroup(id).length + groups.filter((g) => g.parent === id).reduce((n, g) => n + count(g.id), 0);

  const tree = async (parent: string | undefined): Promise<HTMLElement[]> => {
    const out: HTMLElement[] = [];
    if (naming !== undefined && (naming ?? undefined) === parent) out.push(nameInput('', (name) => send({ t: 'addGroup', page, name, ...(parent ? { parent } : {}) })));
    for (const g of groups.filter((x) => x.parent === parent)) out.push(await groupBox(g, count(g.id), await tree(g.id)));
    for (const c of inGroup(parent)) out.push(await card(c, no.get(c.id)!, groups, my));
    return out;
  };
  const out = await tree(undefined);
  if (my !== seq) return;
  $('list').replaceChildren(...out);
  // 이번에 쓰지 않은 그림 · 영상은 놓는다
  for (const [k, v] of media) {
    if (used.has(k)) continue;
    URL.revokeObjectURL(v.url);
    media.delete(k);
  }
  const all = visible.length > 0 && visible.every((c) => folded.has(c.id));
  const fa = $('fold-all');
  fa.hidden = !visible.length;
  fa.textContent = all ? '︾' : '︽';
  fa.title = all ? '모두 펴기' : '모두 접기';
  // 완료 보기 — 완료한 것이 있을 때만
  const doneN = list.filter((c) => c.done).length;
  const dt = $('done-toggle');
  dt.hidden = !doneN;
  dt.classList.toggle('is-on', showDone);
  dt.setAttribute('aria-pressed', String(showDone));
  dt.title = showDone ? '완료 숨기기' : '완료 보기';
  dt.innerHTML = `${CHECK_ON}<span>${doneN}</span>`;
}

/** 그룹 이름 받기 — Enter 로 넣고, Esc · 빈칸으로 그만 */
function nameInput(value: string, done: (name: string) => unknown): HTMLInputElement {
  const i = el('input', 'field name-in');
  i.value = value;
  i.maxLength = 80;
  let over = false;
  const finish = async (ok: boolean) => {
    if (over) return;
    over = true;
    naming = undefined;
    renaming = null;
    if (ok && i.value.trim()) await done(i.value.trim());
    await render();
  };
  i.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') void finish(true);
    if (e.key === 'Escape') void finish(false);
  };
  i.onblur = () => void finish(true);
  i.onclick = (e) => e.stopPropagation();
  queueMicrotask(() => i.focus());
  return i;
}

async function groupBox(g: Group, n: number, inner: HTMLElement[]): Promise<HTMLElement> {
  const box = el('section', 'group');
  box.dataset.id = g.id;
  box.classList.toggle('is-closed', closed.has(g.id));
  const head = el('div', 'group-head');
  const add = el('button', 'btn icon add', '+');
  add.title = '안에 그룹 추가';
  const del = el('button', 'btn icon del', '×');
  del.title = '그룹 지우기';
  head.append(el('span', 'caret', closed.has(g.id) ? '▸' : '▾'));
  if (renaming === g.id) head.append(nameInput(g.name, (name) => send({ t: 'renameGroup', id: g.id, name })));
  else head.append(el('span', 'name', g.name), el('span', 'count', String(n)));
  head.append(el('span', 'grow'), add, del);
  const body = el('div', 'group-body');
  body.append(...inner);
  box.append(head, body);
  // 끌어 온 카드를 이 그룹 끝에 (접혀 있어도)
  dropZone(box, g.id);
  if (renaming !== g.id) draggableGroup(box, head, g);
  head.onclick = () => {
    if (closed.has(g.id)) closed.delete(g.id);
    else closed.add(g.id);
    localStorage.setItem('closed', JSON.stringify([...closed]));
    void render();
  };
  head.querySelector('.name')?.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    renaming = g.id;
    void render();
  });
  add.onclick = (e) => {
    e.stopPropagation();
    closed.delete(g.id);
    naming = g.id;
    void render();
  };
  del.onclick = async (e) => {
    e.stopPropagation();
    if (!confirm(`그룹 "${g.name}" 지우기`)) return;
    await send({ t: 'removeGroup', id: g.id });
  };
  return box;
}

/** Comment 카드 — 편집 · 그룹 옮기기 · 지우기 */
async function card(c: ExtComment, n: number, groups: Group[], my: number): Promise<HTMLElement> {
  const cardEl = el('article', 'card');
  cardEl.dataset.id = c.id;
  const isFolded = folded.has(c.id) && editing !== c.id;
  cardEl.classList.toggle('is-folded', isFolded);
  cardEl.classList.toggle('is-done', !!c.done);
  const head = el('div', 'card-head');
  const fold = el('button', 'btn icon fold', isFolded ? '▸' : '▾');
  fold.title = isFolded ? '펴기' : '접기';
  fold.onclick = async (e) => {
    e.stopPropagation();
    await setFolded(page, [c.id], !isFolded);
    void render();
  };
  // 접으면 한 줄 — 제목, 없으면 본문 첫 줄
  const label = c.title || (isFolded ? (c.body.split('\n').find((x) => x.trim()) ?? '') : '');
  // 완료 — 동그라미. 체크하면 숨긴다(완료 보기로 다시 본다)
  const check = el('button', `btn icon done-check${c.done ? ' is-on' : ''}`);
  check.type = 'button';
  check.innerHTML = c.done ? CHECK_ON : CHECK_OFF;
  check.title = c.done ? '완료 풀기' : '완료';
  check.setAttribute('aria-label', '완료');
  check.setAttribute('aria-pressed', String(!!c.done));
  check.onclick = (e) => {
    e.stopPropagation();
    void send({ t: 'done', id: c.id, on: !c.done });
  };
  head.append(fold, check, el('span', 'no', String(n)), el('span', `title${c.title ? '' : ' is-body'}`, label));
  cardEl.append(head);
  if (editing === c.id) {
    const title = el('input', 'field');
    title.placeholder = '제목';
    title.value = c.title ?? '';
    const body = el('textarea', 'field');
    body.rows = 4;
    body.value = c.body;
    const acts = el('div', 'acts');
    const ok = el('button', 'btn small primary', '저장');
    const no = el('button', 'btn small', '취소');
    const imgs = imageField({ root: document, dropTarget: cardEl, initial: c.images, className: 'small' });
    acts.append(imgs.button, el('span', 'grow'), no, ok);
    cardEl.append(title, body, imgs.strip, acts);
    no.onclick = () => ((editing = null), void render());
    const save = async () => {
      if (!title.value.trim() && !body.value.trim() && !imgs.refs.length) return body.focus();
      await send({ t: 'update', id: c.id, title: title.value, body: body.value, images: imgs.refs });
      editing = null;
      await render();
    };
    ok.onclick = save;
    cardEl.onkeydown = (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void save();
      if (e.key === 'Escape') no.click();
    };
    queueMicrotask(() => body.focus());
    return cardEl;
  }
  // 카드를 누르면 페이지에서 그 Comment 를 연다 (화면 전체 Comment 는 화면 가운데에)
  head.style.cursor = 'pointer';
  head.onclick = () => void toTab({ t: 'select', id: c.id }).catch(() => {});
  draggableCard(cardEl, c.id);
  if (isFolded) return cardEl;
  const edited = c.updatedAt !== c.createdAt ? ` · 고침 ${when(c.updatedAt)}` : '';
  cardEl.append(el('div', 'meta', [c.author, when(c.createdAt)].filter(Boolean).join(' · ') + edited));
  if (c.body) cardEl.append(el('div', 'body', c.body));
  if (c.images?.length) cardEl.append(imagesView(c.images, document));
  // 달 때 찍은 화면(shot)은 저장 · 내보내기에만 — 패널에는 보이지 않는다
  for (const clip of c.clips ?? []) {
    const v = await mediaNode('video', clip.sha, my);
    if (!v) continue;
    cardEl.append(v, el('div', 'meta', `${(clip.ms / 1000).toFixed(1)}초 · ${clip.w}×${clip.h}`));
  }
  const acts = el('div', 'acts');
  const edit = el('button', 'btn small', '편집');
  const move = el('select', 'field move');
  move.title = '그룹';
  move.append(new Option('그룹 없음', ''), ...groups.map((g) => new Option(groupPath(g.id, groups), g.id)));
  move.value = c.group && groups.some((g) => g.id === c.group) ? c.group : '';
  const del = el('button', 'btn small danger', '지우기');
  acts.append(edit, move, del);
  cardEl.append(acts);
  edit.onclick = () => ((editing = c.id), void render());
  move.onchange = () => void send({ t: 'move', id: c.id, group: move.value || null });
  del.onclick = async () => {
    if (!confirm(`#${n} ${c.title ?? ''} 지우기`)) return;
    await send({ t: 'remove', id: c.id });
  };
  return cardEl;
}

/* ── 끌어 놓기 — 카드를 그룹에 넣고, 보이는 차례를 바꾼다 ─────────────── */
const MARKS = ['drop-before', 'drop-after', 'drop-in'];
function clearMarks(): void {
  for (const e of document.querySelectorAll(MARKS.map((m) => '.' + m).join(','))) e.classList.remove(...MARKS);
}
function mark(e: Element, cls: string): void {
  if (e.classList.contains(cls)) return;
  clearMarks();
  e.classList.add(cls);
}
/** id 를 group 으로 — before / after 카드 옆에, 둘 다 없으면 그 그룹 끝에 */
async function dropTo(id: string, group: string | undefined, before?: string, after?: string): Promise<void> {
  const ids = shown.filter((x) => x !== id);
  let i: number;
  if (before) i = ids.indexOf(before);
  else if (after) i = ids.indexOf(after) + 1;
  else {
    const last = [...ids].reverse().find((x) => homeOf.get(x) === group);
    i = last ? ids.indexOf(last) + 1 : ids.length;
  }
  ids.splice(i < 0 ? ids.length : i, 0, id);
  await setOrder(page, ids);
  if (homeOf.get(id) !== group) await send({ t: 'move', id, group: group ?? null });
  else await render();
}
/** 카드 — 그 자체가 손잡이. 단추 · 입력 · 영상 · 그림에서 시작하면 끌지 않는다 */
function draggableCard(cardEl: HTMLElement, id: string): void {
  cardEl.draggable = true;
  cardEl.addEventListener('pointerdown', (e) => (dragFrom = e.target as Element), true);
  cardEl.ondragstart = (e) => {
    if (e.target !== cardEl) return;
    if (dragFrom?.closest('button, input, select, textarea, video, a, img, .terr-att-strip')) return e.preventDefault();
    dragId = id;
    e.dataTransfer?.setData('text/x-terr-comment', id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    cardEl.classList.add('is-dragging');
  };
  cardEl.ondragend = () => {
    dragId = null;
    cardEl.classList.remove('is-dragging');
    clearMarks();
  };
  const side = (e: DragEvent) => {
    const r = cardEl.getBoundingClientRect();
    return e.clientY < r.top + r.height / 2;
  };
  cardEl.ondragover = (e) => {
    if (!dragId) return;
    e.preventDefault();
    e.stopPropagation();
    if (dragId === id) return clearMarks();
    mark(cardEl, side(e) ? 'drop-before' : 'drop-after');
  };
  cardEl.ondrop = (e) => {
    if (!dragId) return;
    e.preventDefault();
    e.stopPropagation();
    const from = dragId;
    dragId = null;
    clearMarks();
    if (from === id) return;
    const before = side(e);
    void dropTo(from, homeOf.get(id), before ? id : undefined, before ? undefined : id);
  };
}
/** 그룹 머리 — 끌어서 차례를 바꾸고(위 · 아래 가장자리), 가운데에 놓으면 그 안으로. 제 안으로는 못 간다 */
function draggableGroup(box: HTMLElement, head: HTMLElement, g: Group): void {
  head.draggable = true;
  head.addEventListener('pointerdown', (e) => (dragFrom = e.target as Element), true);
  head.ondragstart = (e) => {
    if (e.target !== head || dragFrom?.closest('button, input')) return e.preventDefault();
    e.stopPropagation();
    dragGroup = g.id;
    e.dataTransfer?.setData('text/x-terr-group', g.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    box.classList.add('is-dragging');
  };
  head.ondragend = () => {
    dragGroup = null;
    box.classList.remove('is-dragging');
    clearMarks();
  };
  const zone = (e: DragEvent): 'drop-before' | 'drop-after' | 'drop-in' => {
    const r = head.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    return y < 0.25 ? 'drop-before' : y > 0.75 ? 'drop-after' : 'drop-in';
  };
  const blocked = () => !dragGroup || subtree(dragGroup, groupsHere()).has(g.id);
  head.addEventListener('dragover', (e) => {
    if (!dragGroup) return;
    e.preventDefault();
    e.stopPropagation();
    if (blocked()) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
      return clearMarks();
    }
    mark(box, zone(e));
  });
  head.addEventListener('drop', (e) => {
    if (!dragGroup) return;
    e.preventDefault();
    e.stopPropagation();
    const from = dragGroup;
    const z = zone(e);
    const bad = blocked();
    dragGroup = null;
    clearMarks();
    if (bad) return;
    if (z === 'drop-in') {
      closed.delete(g.id);
      void send({ t: 'placeGroup', id: from, parent: g.id });
    } else void send({ t: 'placeGroup', id: from, parent: g.parent ?? null, ...(z === 'drop-before' ? { before: g.id } : { after: g.id }) });
  });
}
/** 그룹 · 맨 위(그룹 없음) — 놓으면 그 끝에 */
function dropZone(zone: HTMLElement, group: string | undefined, self = false): void {
  zone.addEventListener('dragover', (e) => {
    if (!dragId || (self && e.target !== zone)) return;
    e.preventDefault();
    e.stopPropagation();
    mark(zone, 'drop-in');
  });
  zone.addEventListener('drop', (e) => {
    if (!dragId || (self && e.target !== zone)) return;
    e.preventDefault();
    e.stopPropagation();
    const from = dragId;
    dragId = null;
    clearMarks();
    void dropTo(from, group);
  });
}
dropZone($('list'), undefined, true);
dropZone($('g-add').parentElement!, undefined);
for (const [zone, self] of [[$('list'), true], [$('g-add').parentElement!, false]] as const) {
  zone.addEventListener('dragover', (e) => {
    if (!dragGroup || (self && e.target !== zone)) return;
    e.preventDefault();
    mark(zone, 'drop-in');
  });
  zone.addEventListener('drop', (e) => {
    if (!dragGroup || (self && e.target !== zone)) return;
    e.preventDefault();
    const from = dragGroup;
    dragGroup = null;
    clearMarks();
    void send({ t: 'placeGroup', id: from, parent: null });
  });
}
addEventListener('dragend', () => clearMarks());

/* ── 녹화 · 피커 ──────────────────────────────────────────────────── */
const REC_IDLE = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5" fill="currentColor"/></svg>';
const REC_ON = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/></svg>';
function showRec(r: { on: boolean }): void {
  const b = $('rec');
  b.classList.toggle('is-on', r.on);
  b.innerHTML = r.on ? REC_ON : REC_IDLE;
  b.setAttribute('aria-label', r.on ? '녹화 멈추기' : '녹화');
  b.title = r.on ? '녹화 멈추기 (Alt+Shift+R)' : '녹화 (Alt+Shift+R)';
}
showRec({ on: false });
$('rec').onclick = async () => {
  say('');
  const r = await send<RecState | { error: string }>({ t: 'rec', tabId: tab?.id });
  if ('error' in r) say(`녹화하지 못했습니다 — ${r.error}`, true);
  else showRec(r);
};
$('pick').onclick = async () => {
  say('');
  const ok = await toTab({ t: 'picker', on: true }).then(() => true, () => false);
  if (!ok) say('이 사이트에서 테라리움이 꺼져 있습니다', true);
};
// 피커를 패널에서 켰으면 키보드는 아직 패널에 있다 — 여기서 친 Esc 도 페이지의 피커 · 창을 내린다
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || (e.target as Element).closest?.('.card, form, input, textarea, #memos')) return;
  void toTab({ t: 'esc' }).catch(() => {});
  say('');
});

/* ── 그룹 ─────────────────────────────────────────────────────────── */
$('done-toggle').onclick = async () => {
  await setShowDone(page, !showDone);
  await render();
};
$('fold-all').onclick = async () => {
  const ids = (await commentsOf(page)).filter((c) => showDone || !c.done).map((c) => c.id);
  const all = ids.length > 0 && ids.every((id) => folded.has(id));
  await setFolded(page, ids, !all);
  await foldMemos(!all);
  await render();
};
$('g-add').onclick = () => {
  naming = null;
  void render();
};

/* ── ＋ Comment — 화면 전체 ───────────────────────────────────────── */
const cForm = $<HTMLFormElement>('c-form');
const cTitle = $<HTMLInputElement>('c-title');
const cBody = $<HTMLTextAreaElement>('c-body');
let cImgs: ReturnType<typeof imageField> | null = null;
const closeCompose = () => {
  cForm.hidden = true;
  cTitle.value = cBody.value = '';
  cImgs?.off();
  cImgs?.button.remove();
  cImgs?.strip.remove();
  cImgs = null;
};
$('c-add').onclick = () => {
  if (!cImgs) {
    cImgs = imageField({ root: document, dropTarget: cForm, className: 'small' });
    cBody.after(cImgs.strip);
    cForm.querySelector('.bar')!.prepend(cImgs.button);
  }
  cForm.hidden = false;
  cTitle.focus();
};
$('c-cancel').onclick = closeCompose;
cForm.onsubmit = async (e) => {
  e.preventDefault();
  const images = cImgs?.refs ?? [];
  if (!cTitle.value.trim() && !cBody.value.trim() && !images.length) return cBody.focus();
  if (tab?.id == null) return;
  const r = await send<ExtComment | { error: string } | null>({ t: 'screen', tabId: tab.id, title: cTitle.value, body: cBody.value, ...(images.length ? { images } : {}) });
  if (r && 'error' in r) return say(`추가하지 못했습니다 — ${r.error}`, true);
  closeCompose();
};
cForm.onkeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) cForm.requestSubmit();
  if (e.key === 'Escape') {
    e.preventDefault();
    closeCompose();
  }
};

/* ── 내보내기 — 지금 링크 하나 ────────────────────────────────────── */
const exForm = $<HTMLFormElement>('ex-form');
const exVer = $<HTMLInputElement>('ex-ver');
const exSigOn = $<HTMLInputElement>('ex-sig-on');
const exSig = $<HTMLInputElement>('ex-sig');
$('export').onclick = async () => {
  if (!exForm.hidden) return void (exForm.hidden = true);
  say('');
  exVer.value = nextVersion((await lastVersion(page)) ?? null);
  exSig.value = s.sig;
  exSigOn.checked = false;
  exSig.disabled = true;
  exForm.hidden = false;
  exVer.focus();
};
exSigOn.onchange = () => {
  exSig.disabled = !exSigOn.checked;
  if (exSigOn.checked) exSig.focus();
};
$('ex-cancel').onclick = () => (exForm.hidden = true);
exForm.onkeydown = (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    exForm.hidden = true;
  }
};
exForm.onsubmit = async (e) => {
  e.preventDefault();
  const url = tab?.url ?? '';
  if (!isWeb(url)) return;
  const version = exVer.value.trim().replace(/^v/i, '');
  if (!version) return exVer.focus();
  const signature = exSigOn.checked ? exSig.value.trim() : '';
  if (exSigOn.checked && !signature) return exSig.focus();
  try {
    const comments = await commentsOf(page);
    const r = await exportLink({
      page,
      url,
      title: $('l-title').textContent || shortUrl(page),
      comments,
      groups: groupsHere().map((g) => ({ id: g.id, name: g.name, ...(g.parent ? { parent: g.parent } : {}) })),
      memos: (await memosOf(page)).map((m) => ({ title: m.title, body: m.body })),
      version,
      ...(signature ? { signature } : {}),
    });
    const a = el('a');
    a.href = URL.createObjectURL(new Blob([r.html], { type: 'text/html' }));
    a.download = r.file;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    await recordVersion(page, version);
    if (signature) await send({ t: 'setSig', sig: signature });
    exForm.hidden = true;
    say(`내보냄 — ${r.file} · Comment ${r.comments} · ${(r.html.length / 1048576).toFixed(1)}MB`);
  } catch (err) {
    say(`내보내지 못했습니다 — ${(err as Error).message}`, true);
  }
};

/* ── 바뀜 따라가기 ────────────────────────────────────────────────── */
chrome.runtime.onMessage.addListener((m: { t: string; rec?: RecState }) => {
  if (m.t === 'changed') void render();
  if (m.t === 'rec' && m.rec) showRec(m.rec);
});
chrome.tabs.onActivated.addListener(() => void render());
chrome.tabs.onUpdated.addListener((_id, info, t) => {
  if (t.active && (info.url || info.status === 'complete' || info.title)) void render();
});

/* ── 테마 — 아이콘을 누르면 기본 ↔ 테라리움 ─────────────────────────── */
// 기본은 테라리움. 'plain' 만 예전 색 — 예전에 저장된 'default' 는 테라리움으로 읽는다
type Theme = 'terrarium' | 'plain';
const themeOf = (v: unknown): Theme => (v === 'plain' ? 'plain' : 'terrarium');
const setTheme = (t: Theme) => {
  if (t === 'terrarium') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
};
void chrome.storage.local.get('theme').then((r) => {
  setTheme(themeOf(r.theme));
  if (r.theme === 'default') void chrome.storage.local.set({ theme: 'terrarium' });
});
$('theme').onclick = () => {
  const next: Theme = document.documentElement.dataset.theme === 'terrarium' ? 'plain' : 'terrarium';
  setTheme(next);
  void chrome.storage.local.set({ theme: next });
};
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.theme) setTheme(themeOf(ch.theme.newValue));
});

void send<RecState>({ t: 'recState' }).then(showRec);
void render();
