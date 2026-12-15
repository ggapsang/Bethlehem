/// <reference types="chrome" />
/* 테라리움 확장 — 사이드 패널
 *   - 켜지 않은 사이트 — 머리 아래 "켤까요?" 한 줄. 피커 · 켜기는 누른 클릭 안에서 사이트 권한을 묻고 켠다
 *   - 녹화 — tabCapture 가 되면 그것으로(offscreen), 막히면 같은 클릭에서 화면 공유(display.ts)
 *   - 피커 · 녹화 · 저장(지금 링크 하나 → 테라리움 파일 하나: 버전 · 이름 넣기, 저장 · 다른 이름으로 저장 — files.ts)
 *   - 지금 사이트(origin)의 것이 한 목록으로 보인다 — 어느 링크(경로)에 달았든: 메모 · 그룹(그룹 안에 그룹) · Comment 카드(편집 · 그룹 메뉴 · 지우기 — 아이콘).
 *     SPA 처럼 경로가 바뀌어도 사라지지 않는다. 저장은 예전 그대로 Comment 마다 그 링크(page · url) — 읽을 때 사이트로 모은다.
 *     지금 탭과 다른 경로에 단 카드는 그 경로를 작게 보이고, 누르면 그 주소로 간다
 *   - ＋ Comment — 피커 없이 화면 전체에 다는 Comment (화면을 찍지 않는다 — 비어 있는 Comment)
 *   - 메모 · 카드는 접을 수 있다 (링크마다 기억 — fold.ts)
 *   - 카드 · 그룹을 끌어 옮긴다 — 담는 곳(맨 위 · 그룹)마다 카드와 그룹이 섞인 한 줄 차례 (번호는 그대로 — order.ts) */
import { imageField, imagesView } from './attach';
import { cancelled, displayRecording, startDisplay, stopDisplay } from './display';
import { commentsOfSite, getBlob } from './db';
import { exportLink, fileNameFor, lastVersion, recordVersion, versionOr } from './export';
import { forgetHandle, getHandle, pickFile, picker, setHandle, writable, writeFile, type FileHandle } from './files';
import { foldedOf, setFolded } from './fold';
import { cardButtons, closePop, groupButton, initJira, JIRA_VIS_OFF, JIRA_VIS_ON, jiraVisible, keyChip, loadJira, loadJiraVis, maybeSync, reanchorPop, sendMany, setJiraVis, type BatchHooks } from './jira-ui';
import { foldMemos, memosOf, mountMemos } from './memos';
import { arrange, layoutOf, orderOf, sameItem, setLayout, sortBy, type Item } from './order';
import { initUndo } from './undo-key';
import { CHECK_OFF, CHECK_ON, groupPath, originOf, pageKey, sameSite, subtree, setShowDone, settings, showDoneOf, shortUrl, type ExtComment, type Group, type RecDisplay, type RecState, type Settings, type ToContent, type ToWorker } from './shared';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <T = unknown>(m: ToWorker): Promise<T> => chrome.runtime.sendMessage(m);
const toTab = (m: ToContent) => (tab?.id == null ? Promise.reject(new Error('no tab')) : chrome.tabs.sendMessage(tab.id, m));
/** 찍은 화면 · 녹화 클립 — 다시 그려도 같은 요소를 쓴다 (영상이 다시 불러와지며 돌지 않게). 키 = 종류:sha */
const media = new Map<string, { url: string; node: HTMLImageElement | HTMLVideoElement }>();
let used = new Set<string>();
let folded = new Set<string>();
let tab: chrome.tabs.Tab | undefined;
/** 지금 사이트(origin) — 목록 · 그룹 · 메모 · 접기 · 차례 · 저장의 열쇠 */
let page = '';
/** 지금 탭의 링크(origin + pathname) — 카드의 경로 표시 · 예전 링크 열쇠로 둔 저장 파일 · 버전 */
let here = '';
let s: Settings = { sites: [], groups: [], sig: '' };
let editing: string | null = null; // 편집 중인 Comment 카드
/** 답글을 쓰는 중인 Comment 카드 */
let replying: string | null = null;
/** 이름을 받는 중 — null: 맨 위에 새 그룹, 그룹 id: 그 안에 새 그룹 */
let naming: string | null | undefined;
let renaming: string | null = null;
let memosFor = '';
let seq = 0;
/** 담는 곳('' = 맨 위, 그룹 id)마다 보이는 차례 — 카드와 그룹이 섞인다. Comment 마다 든 그룹 */
let layout = new Map<string, Item[]>();
let homeOf = new Map<string, string | undefined>();
let dragFrom: Element | null = null;
/** 끌고 있는 것 — 카드(c) 또는 그룹(g) */
let drag: Item | null = null;
/** 완료한 Comment 도 보일지 — 이 링크 */
let showDone = false;
const closed = new Set<string>(JSON.parse(localStorage.getItem('closed') ?? '[]') as string[]);
/* 여러 개 선택 — 패널에만 (저장하지 않는다) */
let selecting = false;
/** 고른 Comment (안 보낸 것만) */
const picked = new Set<string>();
/** Shift 범위의 시작 — 마지막으로 누른 카드 */
let anchor: string | null = null;
/** 보내기 상태 줄 — 대기중 · 성공 · 실패 : 이유. 선택을 닫으면 걷는다 */
const sendState = new Map<string, { k: 'wait' | 'ok' | 'err'; text: string }>();
/** 보내는 중 — 끝낸 수 / 전체 */
let batch: { done: number; n: number } | null = null;
/** 보이는 차례(접은 그룹 · 숨긴 완료는 빼고) · 전체 차례 · 보낸 것 */
let shownOrder: string[] = [];
let fullOrder: string[] = [];
const sentIds = new Set<string>();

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
const pathOf = (u: string) => {
  try {
    const x = new URL(u);
    return x.pathname + x.search;
  } catch {
    return u;
  }
};
const when = (iso: string) => new Date(iso).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const isWeb = (u: string) => /^https?:/.test(u);
const groupsHere = () => s.groups.filter((g) => sameSite(g.page, page));

/* ── 그리기 ───────────────────────────────────────────────────────── */
async function render(): Promise<void> {
  const my = ++seq;
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  s = await settings();
  await loadJira();
  const url = tab?.url ?? '';
  const web = isWeb(url);
  const next = web ? originOf(url) : '';
  here = web ? pageKey(url) : '';
  if (next !== page) {
    // 다른 링크 — 그 링크에 걸린 입력은 접는다
    editing = null;
    replying = null;
    naming = undefined;
    renaming = null;
    moveAfter = null;
    if (!batch) endSelect();
    anchor = null;
    closeGroupMenu();
    closePop();
    $('c-form').hidden = true;
    closeSave();
  }
  page = next;
  const list = page ? await commentsOfSite(page) : [];
  if (my !== seq) return;

  $('link').hidden = !web;
  $<HTMLButtonElement>('save').disabled = !web;
  if (!web) closeSave();
  // 피커는 웹 페이지면 늘 누를 수 있다 — 켜지 않은 사이트는 누르면 그 자리에서 켠다
  $<HTMLButtonElement>('pick').disabled = !web;
  await showAsk(web ? originOf(url) : '', my);
  if (!web) {
    closeGroupMenu();
    return void $('list').replaceChildren();
  }
  folded = await foldedOf(page).catch(() => new Set<string>());
  const order = await orderOf(page).catch(() => [] as string[]);
  const saved = await layoutOf(page).catch(() => ({}) as Record<string, Item[]>);
  showDone = await showDoneOf(page).catch(() => false);
  await loadJiraVis(page).catch(() => true);
  if (my !== seq) return;
  const title = tab?.title?.trim() || list.find((c) => c.pageTitle)?.pageTitle || shortUrl(page);
  $('l-title').textContent = title;
  $('l-title').title = title;
  $('l-path').textContent = shortUrl(page);
  $('l-path').title = page;
  if (memosFor !== page) {
    memosFor = page;
    mountMemos($('memos'), page);
  }

  // 그룹 나무 — 번호는 이 링크 안의 단 차례 (마커와 같다)
  used = new Set();
  const groups = groupsHere();
  const known = new Set(groups.map((g) => g.id));
  const no = new Map(list.map((c, i) => [c.id, i + 1]));
  homeOf = new Map(list.map((c) => [c.id, c.group && known.has(c.group) ? c.group : undefined]));
  const upOf = (g: Group) => (g.parent && known.has(g.parent) ? g.parent : undefined);
  // 섞인 차례 — 저장된 것이 없으면 그룹 먼저, 카드는 예전 차례(order) 그대로
  const legacy = sortBy(list.map((c) => c.id), order);
  layout = new Map();
  const build = (parent: string | undefined): void => {
    const kids = groups.filter((g) => upOf(g) === parent);
    const members: Item[] = [...kids.map((g) => ({ k: 'g' as const, id: g.id })), ...legacy.filter((id) => homeOf.get(id) === parent).map((id) => ({ k: 'c' as const, id }))];
    layout.set(parent ?? '', arrange(saved[parent ?? ''], members));
    for (const g of kids) build(g.id);
  };
  build(undefined);
  // 완료한 것은 "완료 보기" 일 때만 — 번호는 전체 차례 그대로 (프로그램과 같다)
  const visible = showDone ? list : list.filter((c) => !c.done);
  const byC = new Map(visible.map((c) => [c.id, c]));
  const byG = new Map(groups.map((g) => [g.id, g]));
  const count = (id: string): number => visible.filter((c) => homeOf.get(c.id) === id).length + groups.filter((g) => upOf(g) === id).reduce((n, g) => n + count(g.id), 0);
  // 여러 개 선택 — 카드 차례(Shift 범위는 보이는 것만), 보낸 것 · 없어진 것은 고른 데서 뺀다
  const walk = (key: string, out: string[], all: boolean): string[] => {
    for (const it of layout.get(key) ?? []) {
      if (it.k === 'c') {
        if (byC.has(it.id)) out.push(it.id);
      } else if (byG.has(it.id) && (all || !closed.has(it.id))) walk(it.id, out, all);
    }
    return out;
  };
  shownOrder = walk('', [], false);
  fullOrder = walk('', [], true);
  sentIds.clear();
  for (const c of list) if (c.jira) sentIds.add(c.id);
  const ids = new Set(list.map((c) => c.id));
  for (const id of picked) if (!ids.has(id) || sentIds.has(id)) picked.delete(id);
  $('list').classList.toggle('selecting', selecting);
  showSelect();

  const tree = async (parent: string | undefined): Promise<HTMLElement[]> => {
    const out: HTMLElement[] = [];
    if (naming !== undefined && (naming ?? undefined) === parent) {
      // 카드의 그룹 메뉴 "+ 새 그룹" 에서 왔으면 — 만든 그룹으로 그 Comment 를 옮긴다
      const mv = moveAfter;
      out.push(nameInput('', async (name) => {
        const g = await send<Group | { error: string }>({ t: 'addGroup', page, name, ...(parent ? { parent } : {}) });
        if (mv && g && 'id' in g) await send({ t: 'move', id: mv, group: g.id });
      }));
    }
    for (const it of layout.get(parent ?? '') ?? []) {
      if (it.k === 'g') {
        const g = byG.get(it.id);
        if (g) out.push(await groupBox(g, count(g.id), await tree(g.id)));
      } else {
        const c = byC.get(it.id);
        if (c) out.push(await card(c, no.get(c.id)!, groups, my));
      }
    }
    return out;
  };
  const out = await tree(undefined);
  if (my !== seq) return;
  $('list').replaceChildren(...out);
  reanchorGroupMenu();
  reanchorPop();
  maybeSync();
  // 이번에 쓰지 않은 그림 · 영상은 놓는다
  for (const [k, v] of media) {
    if (used.has(k)) continue;
    URL.revokeObjectURL(v.url);
    media.delete(k);
  }
  const all = visible.length > 0 && visible.every((c) => folded.has(c.id));
  const fa = $('fold-all');
  fa.hidden = !visible.length;
  fa.innerHTML = all ? UNFOLD_ALL : FOLD_ALL;
  fa.title = all ? '모두 펴기' : '모두 접기';
  fa.setAttribute('aria-label', fa.title);
  // 완료 보기 — 완료한 것이 있을 때만
  const doneN = list.filter((c) => c.done).length;
  const dt = $('done-toggle');
  dt.hidden = !doneN;
  dt.classList.toggle('is-on', showDone);
  dt.setAttribute('aria-pressed', String(showDone));
  dt.title = showDone ? '완료 숨기기' : '완료 보기';
  dt.innerHTML = `${CHECK_ON}<span>${doneN}</span>`;
  // Jira 표시 — 보낸 것이 있을 때만. 켜면 초록, 끄면 회색 + 빗금
  const sentN = list.filter((c) => c.jira).length;
  const jv = $('jira-vis');
  const shown = jiraVisible();
  jv.hidden = !sentN;
  jv.classList.toggle('is-on', shown);
  jv.setAttribute('aria-pressed', String(shown));
  jv.title = shown ? 'Jira 표시 숨기기' : 'Jira 표시 보기';
  jv.setAttribute('aria-label', jv.title);
  jv.innerHTML = `${shown ? JIRA_VIS_ON : JIRA_VIS_OFF}<span>${sentN}</span>`;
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
    moveAfter = null;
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
  // 접기 — 연초록 칸 안의 쉐브론(펼침 ⌄ · 접힘 ›). 머리 줄 어디를 눌러도 접고 편다 (칸을 눌러도 머리로 올라간다)
  const isClosed = closed.has(g.id);
  const tog = foldTag('', !isClosed);
  tog.classList.add('sq');
  head.append(tog);
  if (renaming === g.id) head.append(nameInput(g.name, (name) => send({ t: 'renameGroup', id: g.id, name })));
  else head.append(el('span', 'name', g.name), el('span', 'count', String(n)));
  head.append(el('span', 'grow'), groupButton(g), add, del);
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

/** Comment 카드 — 편집(연필) · 그룹 고르기(폴더 + 그룹 이름, 누르면 메뉴) · 지우기(휴지통) */
async function card(c: ExtComment, n: number, groups: Group[], my: number): Promise<HTMLElement> {
  const cardEl = el('article', 'card');
  cardEl.dataset.id = c.id;
  const isFolded = folded.has(c.id) && editing !== c.id;
  cardEl.classList.toggle('is-folded', isFolded);
  cardEl.classList.toggle('is-done', !!c.done);
  const head = el('div', 'card-head');
  // 번호 태그 — 쉐브론 + 번호. 누르면 접고 편다 (머리 줄의 나머지는 페이지에서 그 Comment 를 연다)
  const fold = foldTag(String(n), !isFolded);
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
  // 완료 체크는 머리 오른쪽 끝. 접은 카드는 보낸 이슈 키를 제목 옆에
  const chip = isFolded ? keyChip(c) : null;
  // 여러 개 선택 — 맨 왼쪽 네모 체크 (보낸 것은 꺼 둔다)
  const box = selecting ? selBox(c, n) : null;
  head.append(...(box ? [box] : []), fold, el('span', `title${c.title ? '' : ' is-body'}`, label), ...(chip ? [chip] : []), el('span', 'grow'), check);
  cardEl.append(head);
  const st = selecting ? sendState.get(c.id) : undefined;
  cardEl.classList.toggle('is-sel', selecting && picked.has(c.id));
  cardEl.classList.toggle('is-fail', st?.k === 'err');
  // Shift 를 누른 채 누르면 글이 골라지지 않게
  head.addEventListener('mousedown', (e) => {
    if (e.shiftKey) e.preventDefault();
  });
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
  // Shift+클릭은 여러 개 선택(꺼져 있으면 켜고) — 마지막으로 누른 카드부터 여기까지
  head.style.cursor = 'pointer';
  head.onclick = (e) => {
    if (e.shiftKey) return shiftPick(c.id);
    anchor = c.id;
    void toTab({ t: 'select', id: c.id }).catch(() => {});
  };
  draggableCard(cardEl, c.id);
  if (isFolded) {
    if (st) cardEl.append(statusLine(st));
    return cardEl;
  }
  // 다른 경로에 단 것 — 그 경로를 작게, 누르면 그 주소로
  if (c.page !== here) {
    const a = el('a', 'card-path', pathOf(c.page));
    a.href = c.url || c.page;
    a.title = c.url || c.page;
    a.onclick = (e) => {
      e.preventDefault();
      if (tab?.id != null) void chrome.tabs.update(tab.id, { url: c.url || c.page });
    };
    cardEl.append(a);
  }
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
  // 답글 — 보낸 Comment 면 Jira 댓글과 오간다
  if (c.replies.length) {
    const rs = el('div', 'replies');
    for (const r of c.replies) {
      const it = el('div', 'reply');
      const m = el('div', 'meta', [r.author, when(r.at)].filter(Boolean).join(' · '));
      if (r.jira) m.append(el('span', 'r-jira', 'Jira'));
      it.append(m, el('div', 'body', r.body));
      rs.append(it);
    }
    cardEl.append(rs);
  }
  if (replying === c.id) {
    const box = el('div', 'reply-in');
    const ta = el('textarea', 'field');
    ta.rows = 2;
    ta.placeholder = c.jira ? `답글 — Jira ${c.jira.key} 에 댓글로도` : '답글';
    const bar = el('div', 'acts');
    const no = el('button', 'btn small', '취소');
    no.type = 'button';
    const ok = el('button', 'btn small primary', '답글');
    ok.type = 'button';
    bar.append(el('span', 'grow'), no, ok);
    box.append(ta, bar);
    cardEl.append(box);
    no.onclick = () => ((replying = null), void render());
    const post = async () => {
      if (!ta.value.trim()) return ta.focus();
      await send({ t: 'reply', id: c.id, body: ta.value, author: s.sig });
      replying = null;
      await render();
    };
    ok.onclick = post;
    ta.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void post();
      if (e.key === 'Escape') no.click();
    };
    queueMicrotask(() => ta.focus());
  }
  const acts = el('div', 'acts');
  const edit = iconButton('btn ico edit-ico', '편집', PENCIL);
  const reply = iconButton('btn ico reply-ico', '답글', BUBBLE);
  const cur = c.group && groups.some((g) => g.id === c.group) ? c.group : '';
  const move = el('button', `btn grp-pick${cur ? '' : ' none'}`);
  move.type = 'button';
  move.dataset.card = c.id;
  move.title = cur ? `그룹: ${groupPath(cur, groups)}` : '그룹 없음';
  move.setAttribute('aria-label', move.title);
  move.setAttribute('aria-haspopup', 'menu');
  move.setAttribute('aria-expanded', 'false');
  move.innerHTML = FOLDER14 + CARET;
  move.insertBefore(el('span', 'gp-n', cur ? (groups.find((g) => g.id === cur)?.name ?? '') : '그룹 없음'), move.lastChild);
  const del = iconButton('btn ico del-ico', '지우기', TRASH);
  acts.append(edit, reply, move, ...cardButtons(c, n), del);
  if (st) cardEl.append(statusLine(st));
  cardEl.append(acts);
  edit.onclick = () => ((editing = c.id), void render());
  reply.onclick = () => ((replying = replying === c.id ? null : c.id), void render());
  move.onclick = (e) => {
    e.stopPropagation();
    if (menu?.card === c.id) return closeGroupMenu();
    openGroupMenu(move, c.id, cur);
  };
  del.onclick = async () => {
    if (!confirm(`#${n} ${c.title ?? ''} 지우기`)) return;
    await send({ t: 'remove', id: c.id });
  };
  return cardEl;
}

/* ── 카드의 아이콘 단추 · 그룹 고르기 메뉴 ─────────────────────────── */
const svg = (size: number, body: string) => `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const PENCIL = svg(16, '<path d="M10.5 2.5l3 3L6 13H3v-3z"/><path d="M9 4l3 3"/>');
const BUBBLE = svg(16, '<path d="M2.5 4a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 13.5 4v5.5A1.5 1.5 0 0 1 12 11H7l-3 2.5V11a1.5 1.5 0 0 1-1.5-1.5z"/><path d="M5.5 6.75h5"/>');
const TRASH = svg(16, '<path d="M2.5 4h11"/><path d="M6 4V2.5h4V4"/><path d="M4 4l.7 9.5h6.6L12 4"/><path d="M6.7 6.5v4.5M9.3 6.5v4.5"/>');
const FOLDER = '<path d="M1.75 4.25v8.5h12.5v-7H8L6.5 4.25z"/>';
const FOLDER14 = svg(14, FOLDER);
const CARET = '<svg class="gp-c" width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4 5 6.5 7.5 4"/></svg>';
const TICK = '<svg class="gm-chk" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2 5 8.5 9.5 3.5"/></svg>';
/** 접기 태그 — 연초록 둥근 사각형 안에 쉐브론(펼침이면 아래 ⌄, 접힘이면 오른쪽 ›)과 번호. 번호가 없으면 쉐브론만(그룹 머리) */
function chevron(): string {
  return '<svg class="chev" width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 5.25L7 8.75l3.5-3.5"/></svg>';
}
function foldTag(no: string, open: boolean): HTMLButtonElement {
  const b = el('button', `tagb${open ? '' : ' is-shut'}`);
  b.type = 'button';
  b.title = open ? '접기' : '펴기';
  b.setAttribute('aria-expanded', String(open));
  b.setAttribute('aria-label', no ? `${no}번 ${b.title}` : b.title);
  b.innerHTML = chevron();
  if (no) b.append(el('span', 'no', no));
  return b;
}

function iconButton(cls: string, label: string, icon: string): HTMLButtonElement {
  const b = el('button', cls);
  b.type = 'button';
  b.title = label;
  b.setAttribute('aria-label', label);
  b.innerHTML = icon;
  return b;
}

/* ── 여러 개 선택 → Jira로 보내기 ────────────────────────────────── */
const SEL_TICK = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 5.2 4.1 7.2 8 3"/></svg>';
const ST_WAIT = svg(14, '<circle cx="8" cy="8" r="6.25"/><path d="M8 4.75V8l2.25 1.5"/>');
const ST_OK = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M5 8.2l2 2 4-4.2" stroke="#fff" stroke-width="1.7" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ST_ERR = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M8 4.5v4.25" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/><circle cx="8" cy="11.4" r="1.05" fill="#fff"/></svg>';

function selBox(c: ExtComment, n: number): HTMLButtonElement {
  const b = el('button', `sel${c.jira ? ' is-sent' : ''}`);
  b.type = 'button';
  b.setAttribute('role', 'checkbox');
  const on = !c.jira && picked.has(c.id);
  b.setAttribute('aria-checked', String(on));
  if (on) b.innerHTML = SEL_TICK;
  if (c.jira) {
    b.disabled = true;
    b.title = `이미 Jira로 보냄 · ${c.jira.key}`;
    b.setAttribute('aria-label', `${n}번 · 이미 Jira로 보냄`);
  } else {
    b.disabled = !!batch;
    b.setAttribute('aria-label', `${n}번 선택`);
  }
  b.addEventListener('mousedown', (e) => {
    if (e.shiftKey) e.preventDefault();
  });
  b.onclick = (e) => {
    e.stopPropagation();
    if (b.disabled) return;
    if (e.shiftKey && anchor && anchor !== c.id && shownOrder.includes(anchor)) pickRange(anchor, c.id);
    else if (picked.has(c.id)) picked.delete(c.id);
    else picked.add(c.id);
    anchor = c.id;
    void render();
  };
  return b;
}
function statusLine(st: { k: 'wait' | 'ok' | 'err'; text: string }): HTMLElement {
  const d = el('div', `sst ${st.k}`);
  d.setAttribute('role', 'status');
  d.innerHTML = st.k === 'wait' ? ST_WAIT : st.k === 'ok' ? ST_OK : ST_ERR;
  d.append(el('span', '', st.text));
  return d;
}
/** a 부터 b 까지(보이는 차례, 그룹을 넘어) — 보낸 것은 건너뛴다 */
function pickRange(a: string, b: string): void {
  let i = shownOrder.indexOf(a);
  let j = shownOrder.indexOf(b);
  if (i < 0 || j < 0) return;
  if (i > j) [i, j] = [j, i];
  for (const id of shownOrder.slice(i, j + 1)) if (!sentIds.has(id)) picked.add(id);
}
/** 카드 머리 Shift+클릭 — 선택이 꺼져 있으면 켠다. 앞서 누른 카드가 있으면 거기서부터, 없으면 이 카드만 */
function shiftPick(id: string): void {
  if (batch) return;
  selecting = true;
  if (anchor && anchor !== id && shownOrder.includes(anchor)) pickRange(anchor, id);
  else if (!sentIds.has(id)) picked.add(id);
  anchor = id;
  void render();
}
function endSelect(): void {
  selecting = false;
  picked.clear();
  sendState.clear();
}
/** 툴바 — 여러 개 선택(켜면 초록) · ✈ Jira로 보내기(고른 수, 보내는 중이면 끝낸 수 / 전체) */
function showSelect(): void {
  const t = $<HTMLButtonElement>('sel-mode');
  t.classList.toggle('is-on', selecting);
  t.setAttribute('aria-pressed', String(selecting));
  t.disabled = !!batch;
  const go = $<HTMLButtonElement>('sel-send');
  go.hidden = !selecting;
  const cnt = go.querySelector<HTMLElement>('.cnt')!;
  const label = batch ? '보내는 중' : 'Jira로 보내기';
  cnt.textContent = batch ? `${batch.done}/${batch.n}` : picked.size ? String(picked.size) : '';
  cnt.hidden = !cnt.textContent;
  go.disabled = !!batch || !picked.size;
  go.title = label;
  go.setAttribute('aria-label', batch ? `${label} ${batch.done}/${batch.n}` : picked.size ? `${label} · ${picked.size}개` : label);
}
$('sel-mode').onclick = () => {
  if (batch) return;
  if (selecting) endSelect();
  else selecting = true;
  void render();
};
const batchHooks: BatchHooks = {
  start(ids) {
    for (const id of ids) sendState.set(id, { k: 'wait', text: '대기중' });
    batch = { done: 0, n: ids.length };
    void render();
  },
  result(id, ok, text, done, n) {
    sendState.set(id, ok ? { k: 'ok', text: text ? `성공 · ${text}` : '성공' } : { k: 'err', text: `실패 : ${text}` });
    if (ok) picked.delete(id);
    batch = { done, n };
    void render();
  },
  end() {
    batch = null;
  },
};
$('sel-send').onclick = () => {
  if (batch || !picked.size) return;
  // 패널 차례대로 — 안 보이는 것(접은 그룹 · 숨긴 완료)도 고른 것이면
  const ids = [...fullOrder.filter((id) => picked.has(id)), ...[...picked].filter((id) => !fullOrder.includes(id))].filter((id) => !sentIds.has(id));
  sendMany(ids, batchHooks);
};

/** 열린 그룹 메뉴 — body 에 붙인 fixed 상자(패널 · .link 의 overflow 에 잘리지 않게). 다시 그려도 같은 카드의 단추에 다시 붙는다 */
let menu: { card: string; cur: string; node: HTMLElement; anchor: HTMLElement } | null = null;
/** 메뉴의 "+ 새 그룹" — 이름을 넣어 만든 그룹으로 옮길 Comment */
let moveAfter: string | null = null;
function closeGroupMenu(focus = false): void {
  if (!menu) return;
  const { node, anchor } = menu;
  menu = null;
  node.remove();
  anchor.classList.remove('is-open');
  anchor.setAttribute('aria-expanded', 'false');
  if (focus && anchor.isConnected) anchor.focus();
}
function placeGroupMenu(): void {
  if (!menu) return;
  const { node, anchor } = menu;
  const r = anchor.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = innerHeight - 8; // 테라리움 테마의 아래 흙 띠(8px)
  node.style.maxHeight = '';
  const w = node.offsetWidth;
  const h = node.offsetHeight;
  const below = vh - r.bottom - 4;
  const above = r.top - 4;
  const up = h > below && above > below;
  const room = Math.max(80, (up ? above : below) - 4);
  if (h > room) node.style.maxHeight = `${room}px`;
  node.style.left = `${Math.max(4, Math.min(r.left, vw - w - 4))}px`;
  node.style.top = `${up ? r.top - 4 - Math.min(h, room) : r.bottom + 4}px`;
  node.classList.toggle('is-up', up);
}
function openGroupMenu(anchor: HTMLElement, card: string, cur: string): void {
  closeGroupMenu();
  const groups = groupsInOrder();
  const known = new Set(groups.map((g) => g.id));
  const depth = (g: Group): number => {
    let d = 0;
    const seen = new Set<string>();
    for (let p = g.parent; p && known.has(p) && !seen.has(p); p = groups.find((x) => x.id === p)?.parent) seen.add(p), d++;
    return d;
  };
  const node = el('div', 'gmenu');
  node.setAttribute('role', 'menu');
  node.setAttribute('aria-label', '그룹');
  const item = (cls: string, html: string, pad: number, act: () => unknown, on = false) => {
    const b = el('button', `gm-i${cls}${on ? ' on' : ''}`);
    b.type = 'button';
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', String(on));
    b.style.paddingLeft = `${8 + pad * 14}px`;
    b.innerHTML = html + (on ? TICK : '');
    b.onclick = (e) => {
      e.stopPropagation();
      closeGroupMenu(true);
      void act();
    };
    node.append(b);
    return b;
  };
  const to = (group: string) => () => (group === cur ? undefined : send({ t: 'move', id: card, group: group || null }));
  item(' none', '<span class="gm-dash">—</span><span class="gm-n">그룹 없음</span>', 0, to(''), !cur);
  for (const g of groups) {
    const b = item('', `${svg(14, FOLDER)}<span class="gm-n"></span>`, depth(g), to(g.id), g.id === cur);
    b.querySelector('.gm-n')!.textContent = g.name;
    b.title = groupPath(g.id, groups);
  }
  node.append(el('div', 'gm-sep'));
  const add = item(' gm-new', '<span class="gm-plus">+</span><span class="gm-n">새 그룹</span>', 0, () => {
    moveAfter = card;
    naming = null;
    return render();
  });
  add.setAttribute('role', 'menuitem');
  add.removeAttribute('aria-checked');
  node.onkeydown = (e) => {
    const items = [...node.querySelectorAll<HTMLElement>('.gm-i')];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    }
    if (e.key === 'Tab') closeGroupMenu();
  };
  document.body.append(node);
  menu = { card, cur, node, anchor };
  anchor.classList.add('is-open');
  anchor.setAttribute('aria-expanded', 'true');
  placeGroupMenu();
  (node.querySelector<HTMLElement>('.gm-i.on') ?? node.querySelector<HTMLElement>('.gm-i'))?.focus({ preventScroll: true });
}
/** 다시 그린 뒤 — 같은 카드의 단추가 있으면 메뉴를 그 단추에 다시 열고, 없으면 닫는다 */
function reanchorGroupMenu(): void {
  if (!menu) return;
  const b = document.querySelector<HTMLElement>(`.grp-pick[data-card="${CSS.escape(menu.card)}"]`);
  if (!b) return closeGroupMenu();
  const focusIn = menu.node.contains(document.activeElement);
  const card = menu.card;
  const cur = b.classList.contains('none') ? '' : (homeOf.get(card) ?? '');
  openGroupMenu(b, card, cur);
  if (!focusIn) (document.activeElement as HTMLElement | null)?.blur();
}
addEventListener('pointerdown', (e) => {
  if (menu && !(e.target as Element).closest?.('.gmenu, .grp-pick')) closeGroupMenu();
}, true);
addEventListener('keydown', (e) => {
  if (!menu || e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  closeGroupMenu(true);
}, true);
addEventListener('scroll', (e) => {
  if (menu && !menu.node.contains(e.target as Node)) placeGroupMenu();
}, true);
addEventListener('resize', () => placeGroupMenu());
addEventListener('blur', () => closeGroupMenu());

/* ── 끌어 놓기 — 카드 · 그룹을 담는 곳(맨 위 · 그룹) 안 아무 자리에. 번호는 그대로 ─────── */
const MARKS = ['drop-before', 'drop-after', 'drop-in'];
function clearMarks(): void {
  for (const e of document.querySelectorAll(MARKS.map((m) => '.' + m).join(','))) e.classList.remove(...MARKS);
}
function mark(e: Element, cls: string): void {
  if (e.classList.contains(cls)) return;
  clearMarks();
  e.classList.add(cls);
}
const whereIs = (it: Item): string => {
  for (const [k, items] of layout) if (items.some((x) => sameItem(x, it))) return k;
  return '';
};
/** 끄는 그룹이 into(담는 곳) 로 가면 제 안으로 드는가 */
const cycles = (into: string): boolean => !!drag && drag.k === 'g' && !!into && subtree(drag.id, groupsHere()).has(into);
/** it 를 into 안에 — ref 의 앞 · 뒤에, 없으면 끝에 */
async function place(it: Item, into: string, ref?: { item: Item; after: boolean }): Promise<void> {
  if (it.k === 'g' && into && subtree(it.id, groupsHere()).has(into)) return;
  if (ref && sameItem(ref.item, it)) return;
  const from = whereIs(it);
  const next = new Map([...layout].map(([k, v]) => [k, v.filter((x) => !sameItem(x, it))]));
  const items = next.get(into) ?? [];
  let i = ref ? items.findIndex((x) => sameItem(x, ref.item)) : -1;
  i = i < 0 ? items.length : i + (ref?.after ? 1 : 0);
  items.splice(i, 0, it);
  next.set(into, items);
  layout = next;
  await setLayout(page, Object.fromEntries(next));
  if (from === into) return void (await render());
  if (it.k === 'c') await send({ t: 'move', id: it.id, group: into || null });
  else await send({ t: 'placeGroup', id: it.id, parent: into || null });
}
function startDrag(e: DragEvent, node: HTMLElement, it: Item): void {
  drag = it;
  e.dataTransfer?.setData(it.k === 'c' ? 'text/x-terr-comment' : 'text/x-terr-group', it.id);
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  node.classList.add('is-dragging');
  // 끄는 동안 카드 · 머리 안의 칸(고르기 · 단추)이 놓는 자리를 가리지 않게
  document.body.classList.add('dragging');
}
function endDrag(node: HTMLElement): void {
  drag = null;
  document.body.classList.remove('dragging');
  node.classList.remove('is-dragging');
  clearMarks();
}
/** 카드 — 그 자체가 손잡이. 단추 · 입력 · 영상 · 그림에서 시작하면 끌지 않는다. 위 반 · 아래 반 = 앞 · 뒤 */
function draggableCard(cardEl: HTMLElement, id: string): void {
  const me: Item = { k: 'c', id };
  cardEl.draggable = true;
  cardEl.addEventListener('pointerdown', (e) => (dragFrom = e.target as Element), true);
  cardEl.ondragstart = (e) => {
    if (e.target !== cardEl) return;
    if (dragFrom?.closest('button, input, select, textarea, video, a, img, .terr-att-strip')) return e.preventDefault();
    e.stopPropagation();
    startDrag(e, cardEl, me);
  };
  cardEl.ondragend = () => endDrag(cardEl);
  const into = () => homeOf.get(id) ?? '';
  const before = (e: DragEvent) => {
    const r = cardEl.getBoundingClientRect();
    return e.clientY < r.top + r.height / 2;
  };
  cardEl.ondragover = (e) => {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    if (sameItem(drag, me) || cycles(into())) {
      if (e.dataTransfer && !sameItem(drag, me)) e.dataTransfer.dropEffect = 'none';
      return clearMarks();
    }
    mark(cardEl, before(e) ? 'drop-before' : 'drop-after');
  };
  cardEl.ondrop = (e) => {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    const it = drag;
    const bad = sameItem(it, me) || cycles(into());
    drag = null;
    clearMarks();
    if (!bad) void place(it, into(), { item: me, after: !before(e) });
  };
}
/** 그룹 머리 — 위 · 아래 가장자리 = 그 앞 · 뒤(같은 담는 곳), 가운데 = 그 안 끝. 그룹은 제 안으로 못 간다 */
function draggableGroup(box: HTMLElement, head: HTMLElement, g: Group): void {
  const me: Item = { k: 'g', id: g.id };
  head.draggable = true;
  head.addEventListener('pointerdown', (e) => (dragFrom = e.target as Element), true);
  head.ondragstart = (e) => {
    if (e.target !== head || dragFrom?.closest('button, input')) return e.preventDefault();
    e.stopPropagation();
    startDrag(e, box, me);
  };
  head.ondragend = () => endDrag(box);
  const zone = (e: DragEvent): 'drop-before' | 'drop-after' | 'drop-in' => {
    const r = head.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    return y < 0.25 ? 'drop-before' : y > 0.75 ? 'drop-after' : 'drop-in';
  };
  const parentKey = () => whereIs(me);
  const target = (z: string) => (z === 'drop-in' ? g.id : parentKey());
  head.addEventListener('dragover', (e) => {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    const z = zone(e);
    if (sameItem(drag, me) || cycles(target(z))) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
      return clearMarks();
    }
    mark(box, z);
  });
  head.addEventListener('drop', (e) => {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    const it = drag;
    const z = zone(e);
    const bad = sameItem(it, me) || cycles(target(z));
    drag = null;
    clearMarks();
    if (bad) return;
    if (z === 'drop-in') {
      closed.delete(g.id);
      localStorage.setItem('closed', JSON.stringify([...closed]));
      void place(it, g.id);
    } else void place(it, parentKey(), { item: me, after: z === 'drop-after' });
  });
}
/** 그룹 몸 · 맨 위(그룹 없음) — 빈 자리에 놓으면 그 끝에 */
function dropZone(zone: HTMLElement, group: string | undefined, self = false): void {
  const into = group ?? '';
  zone.addEventListener('dragover', (e) => {
    if (!drag || (self && e.target !== zone)) return;
    e.preventDefault();
    e.stopPropagation();
    if (cycles(into) || (drag.k === 'g' && drag.id === group)) return clearMarks();
    mark(zone, 'drop-in');
  });
  zone.addEventListener('drop', (e) => {
    if (!drag || (self && e.target !== zone)) return;
    e.preventDefault();
    e.stopPropagation();
    const it = drag;
    drag = null;
    clearMarks();
    if (!cycles(into) && !(it.k === 'g' && it.id === group)) void place(it, into);
  });
}
dropZone($('list'), undefined, true);
dropZone($('g-add').parentElement!, undefined);
addEventListener('dragend', () => (clearMarks(), document.body.classList.remove('dragging')));


/** 이 링크의 그룹 — 보이는 차례(위 그룹 다음에 그 안의 그룹) */
function groupsInOrder(): Group[] {
  const here = groupsHere();
  const byId = new Map(here.map((g) => [g.id, g]));
  const out: Group[] = [];
  const walk = (key: string) => {
    for (const it of layout.get(key) ?? []) {
      const g = it.k === 'g' ? byId.get(it.id) : undefined;
      if (!g || out.includes(g)) continue;
      out.push(g);
      walk(g.id);
    }
  };
  walk('');
  for (const g of here) if (!out.includes(g)) out.push(g);
  return out;
}

/** 모두 접기 · 펴기 — 위로 모이는 / 아래로 펴지는 겹 화살 */
const FOLD_ALL = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 7.5 8 4l3.5 3.5M4.5 12 8 8.5l3.5 3.5"/></svg>';
const UNFOLD_ALL = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 4 8 7.5 11.5 4M4.5 8.5 8 12l3.5-3.5"/></svg>';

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
const recDone = (r: RecState | { error: string }) => ('error' in r ? say(`녹화하지 못했습니다 — ${r.error}`, true) : showRec(r));
/* ● — 이 탭을 tabCapture 로 녹화할 수 있으면(아이콘 · 단축키 · 메뉴로 부른 탭) 그것으로, 아니면 같은 클릭에서 화면 공유.
 * 고르기 창을 닫으면 조용히 */
$('rec').onclick = async () => {
  say('');
  if (displayRecording()) return recDone(await stopDisplay());
  const r = await send<RecState | RecDisplay | { error: string }>({ t: 'rec', tabId: tab?.id, display: true });
  if (!('display' in r)) return recDone(r);
  try {
    recDone(await startDisplay(r, tab, recDone));
  } catch (e) {
    if (!cancelled(e)) say(`녹화하지 못했습니다 — ${(e as Error).message}`, true);
  }
};

/** 이 사이트에서 켠다 — 권한 묻기는 사용자 동작 안에서만 되므로 누른 클릭에서 await 앞에 부른다. 이미 있으면 묻지 않는다.
 *  켜기(content script 를 넣는다)는 enable() 을 부를 때만 — 살아 있는 content script 를 갈아 끼우면 거기서 방금 켠 피커가 꺼진다 */
function enableHere(): { origin: string; tabId: number; enable: () => Promise<boolean> } | null {
  const origin = originOf(tab?.url ?? '');
  if (!isWeb(origin) || tab?.id == null) return null;
  const tabId = tab.id;
  const asked = chrome.permissions.request({ origins: [`${origin}/*`] }).catch(() => false);
  const enable = async () => {
    if (!(await asked)) return false;
    await send({ t: 'enable', origin, tabId });
    return true;
  };
  return { origin, tabId, enable };
}
/** 피커 켜기 — 페이지(맨 위 프레임)의 content script 에. 켠 뒤 상태를 다시 물어 정말 켜졌는지 본다 */
const pickerOn = async (): Promise<boolean> => {
  if (tab?.id == null) return false;
  const id = tab.id;
  try {
    await chrome.tabs.sendMessage(id, { t: 'picker', on: true } satisfies ToContent, { frameId: 0 });
    const st = (await chrome.tabs.sendMessage(id, { t: 'state' } satisfies ToContent, { frameId: 0 })) as { picker?: boolean } | undefined;
    return st?.picker === true;
  } catch {
    return false;
  }
};
$('pick').onclick = async () => {
  say('');
  const req = enableHere();
  if (!req) return say('이 탭에서는 피커를 켤 수 없습니다', true);
  try {
    // 켠 사이트 — 페이지의 content script 가 받으면 끝 (다시 켜지 않는다)
    if (s.sites.includes(req.origin) && (await pickerOn())) return;
    // 아직 안 켰거나 받는 것이 없다(확장을 다시 불러온 뒤의 옛 탭) — 켜서 넣은 뒤 다시
    if (!(await req.enable())) return say('사이트 권한이 없습니다', true);
    for (let i = 0; i < 10; i++) {
      if (await pickerOn()) return;
      await new Promise((ok) => setTimeout(ok, 150));
    }
    say('피커를 켜지 못했습니다', true);
  } catch (e) {
    say(`피커를 켜지 못했습니다 — ${(e as Error).message}`, true);
  }
};

/* ── 켜지 않은 사이트 — "켤까요?" ─────────────────────────────────── */
/** × 로 닫은 사이트 — 이번 브라우저 세션 동안 */
const askOff = async (): Promise<string[]> => ((await chrome.storage.session.get('askOff')).askOff as string[] | undefined) ?? [];
let askFor = '';
async function showAsk(origin: string, my: number): Promise<void> {
  let show = false;
  if (isWeb(origin)) {
    const on = s.sites.includes(origin) && (await chrome.permissions.contains({ origins: [`${origin}/*`] }).catch(() => false));
    show = !on && !(await askOff()).includes(origin);
  }
  if (my !== seq) return;
  askFor = show ? origin : '';
  $('ask').hidden = !show;
  $('ask-text').textContent = show ? `${origin} 에서 켤까요?` : '';
}
$('ask-on').onclick = async () => {
  say('');
  const req = enableHere();
  if (!req || !(await req.enable().catch(() => false))) return;
  await render();
};
$('ask-x').onclick = async () => {
  const o = askFor;
  $('ask').hidden = true;
  if (o) await chrome.storage.session.set({ askOff: [...new Set([...(await askOff()), o])] });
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
$('jira-vis').onclick = async () => {
  await setJiraVis(page, !jiraVisible());
  await render();
};
$('fold-all').onclick = async () => {
  const ids = (await commentsOfSite(page)).filter((c) => showDone || !c.done).map((c) => c.id);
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

/* ── 저장 — 지금 사이트 하나 = 테라리움 파일 하나 (프로그램의 저장 · 다른 이름으로 저장과 같다). 파일 이름은 지금 페이지 제목 ──
 * 버전은 사용자가 친다 — 이 사이트에서 마지막으로 저장한 버전(없으면 예전에 이 링크에서 저장한 버전)이 채워진다(저절로 올리지 않는다), 비우면 0.1.
 * 고른 파일은 사이트마다 기억(files.ts, 없으면 예전 링크 열쇠) — 저장은 그 파일에 덮어쓰고, 없으면 다른 이름으로 저장처럼 묻는다.
 * 파일 고르기를 못 쓰거나 쓰다 실패하면 내려받기로 */
const savePop = $<HTMLFormElement>('save-pop');
const saveBtn = $<HTMLButtonElement>('save');
const exVer = $<HTMLInputElement>('ex-ver');
/** 작성자 — 채우면 쓴 사람이 빈 Comment 와 변경 내역의 작성자, 비우면 넣지 않는다. 친 값을 기억한다(저장소 sig) */
const exAuthor = $<HTMLInputElement>('ex-author');
/** 버전 · 작성자 칸을 채운 링크 — 링크가 바뀌면 다시 채운다 */
let saveFor = '';
let saving = false;
function closeSave(): void {
  savePop.hidden = true;
  saveBtn.setAttribute('aria-expanded', 'false');
}
async function fillSave(): Promise<void> {
  if (saveFor === page) return;
  saveFor = page;
  exVer.value = versionOr((await lastVersion(page)) ?? (here ? await lastVersion(here) : null));
  exAuthor.value = s.sig;
}
async function showSaveFile(): Promise<void> {
  const h = page ? await handleOf(page) : null;
  $('save-file').textContent = h?.name ?? '';
  $('save-file').hidden = !h;
}
saveBtn.onclick = async () => {
  if (!savePop.hidden) return closeSave();
  say('');
  await fillSave();
  void showSaveFile();
  savePop.hidden = false;
  saveBtn.setAttribute('aria-expanded', 'true');
  exVer.focus();
  exVer.select();
};
savePop.onkeydown = (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeSave();
    saveBtn.focus();
  }
};
addEventListener('pointerdown', (e) => {
  if (!savePop.hidden && !(e.target as Element).closest?.('.save-wrap')) closeSave();
});
savePop.onsubmit = (e) => {
  e.preventDefault();
  void saveLink(false);
};
$('save-as').onclick = () => void saveLink(true);
// Ctrl+S 저장 · Ctrl+Shift+S 다른 이름으로 (프로그램과 같다) — 패널 어디서든
addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 's') return;
  e.preventDefault();
  if (!saveBtn.disabled) void saveLink(e.shiftKey);
});

// Ctrl+Z 되돌리기 — 지운 Comment · 바꾼 완료 (undo-key.ts)
initUndo({ send, say, site: () => page });

/** 저장한 파일 — 사이트 열쇠, 없으면 지금 링크로 예전에 고른 것 */
const handleOf = async (site: string): Promise<FileHandle | null> => (await getHandle(site)) ?? (here ? await getHandle(here) : null);

function download(html: string, file: string): void {
  const a = el('a');
  a.href = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  a.download = file;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

async function saveLink(saveAs: boolean): Promise<void> {
  const url = tab?.url ?? '';
  if (!isWeb(url) || saving) return;
  await fillSave();
  const version = versionOr(exVer.value);
  const author = exAuthor.value.trim();
  const link = page;
  const title = $('l-title').textContent || shortUrl(link);
  saving = true;
  try {
    // 파일은 먼저 고른다 — 누른 순간이 지나면(문서를 묶는 동안) 크롬이 고르기 창을 막는다
    const pick = picker();
    let h: FileHandle | null = null;
    let fail = '';
    if (pick) {
      try {
        h = saveAs ? null : await handleOf(link);
        if (h && !(await writable(h))) h = null;
        if (!h) {
          h = await pickFile(pick, fileNameFor({ title, page: link, version }));
          await setHandle(link, h);
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') return; // 고르기를 닫았다 — 조용히
        fail = (err as Error).message;
        h = null;
      }
    }
    const r = await exportLink({
      page: link,
      url,
      title,
      comments: await commentsOfSite(link),
      groups: groupsInOrder().map((g) => ({ id: g.id, name: g.name, ...(g.parent ? { parent: g.parent } : {}) })),
      memos: (await memosOf(link)).map((m) => ({ title: m.title, body: m.body })),
      version,
      ...(author ? { author } : {}),
    });
    const size = `Comment ${r.comments} · ${(r.html.length / 1048576).toFixed(1)}MB`;
    let saved = '';
    if (h) {
      try {
        await writeFile(h, r.html);
        saved = h.name;
      } catch (err) {
        fail = (err as Error).message;
        await forgetHandle(link);
      }
    }
    if (!saved) download(r.html, r.file);
    await recordVersion(link, version);
    if (author !== s.sig) {
      await send({ t: 'setSig', sig: author });
      s.sig = author;
    }
    exVer.value = version;
    closeSave();
    if (saved) say(`저장 — ${saved} · ${size}`);
    else if (fail) say(`파일에 쓰지 못했습니다 — ${fail}\n내려받음 — ${r.file} · ${size}`, true);
    else say(`내려받음 — ${r.file} · ${size}`);
  } catch (err) {
    say(`저장하지 못했습니다 — ${(err as Error).message}`, true);
  } finally {
    saving = false;
  }
}

/* ── 바뀜 따라가기 ────────────────────────────────────────────────── */
chrome.runtime.onMessage.addListener((m: { t: string; rec?: RecState }) => {
  if (m.t === 'changed') void render();
  if (m.t === 'rec' && m.rec) showRec(m.rec);
});
chrome.tabs.onActivated.addListener(() => void render());
// 켠 사이트가 바뀌면(아이콘 · 메뉴 · 단축키 · 다른 창의 패널) 켤까요 줄도 따른다
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.sites) void render();
});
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

/* ── Jira — 설정 창 · 보내기 · 동기화 (jira-ui.ts) ─────────────────── */
initJira({ send, say, render, site: () => page, groups: groupsHere, comments: () => (page ? commentsOfSite(page) : Promise.resolve([])) });

void send<RecState>({ t: 'recState' }).then(showRec);
void render();
