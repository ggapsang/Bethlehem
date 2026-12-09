/// <reference types="chrome" />
/* 테라리움 확장 — 사이드 패널
 *   - 피커 · 녹화 · 내보내기(지금 링크 하나 → 테라리움 파일 하나: 버전 · 이름 넣기)
 *   - 지금 링크(origin + pathname)만 보인다: 메모 · 그룹(그룹 안에 그룹) · Comment 카드(편집 · 옮기기 · 지우기)
 *   - ＋ Comment — 피커 없이 화면 전체에 다는 Comment (보이는 화면을 찍어 둔다) */
import { imageField, imagesView } from './attach';
import { commentsOf, getBlob } from './db';
import { exportLink, lastVersion, nextVersion, recordVersion } from './export';
import { memosOf, mountMemos } from './memos';
import { groupPath, pageKey, settings, shortUrl, type ExtComment, type Group, type RecState, type Settings, type ToContent, type ToWorker } from './shared';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <T = unknown>(m: ToWorker): Promise<T> => chrome.runtime.sendMessage(m);
const toTab = (m: ToContent) => (tab?.id == null ? Promise.reject(new Error('no tab')) : chrome.tabs.sendMessage(tab.id, m));
const urls: string[] = [];
let tab: chrome.tabs.Tab | undefined;
let page = '';
let s: Settings = { sites: [], groups: [], sig: '' };
let editing: string | null = null; // 편집 중인 Comment 카드
/** 이름을 받는 중 — null: 맨 위에 새 그룹, 그룹 id: 그 안에 새 그룹 */
let naming: string | null | undefined;
let renaming: string | null = null;
let memosFor = '';
let seq = 0;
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
async function blobUrl(sha: string): Promise<string | null> {
  const b = await getBlob(sha);
  if (!b) return null;
  const u = URL.createObjectURL(b.data);
  urls.push(u);
  return u;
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
  $('l-title').textContent = tab?.title?.trim() || list.find((c) => c.pageTitle)?.pageTitle || shortUrl(page);
  $('l-path').textContent = shortUrl(page);
  if (memosFor !== page) {
    memosFor = page;
    mountMemos($('memos'), page);
  }

  // 그룹 나무 — 번호는 이 링크 안의 단 차례 (마커와 같다)
  urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  const groups = groupsHere();
  const known = new Set(groups.map((g) => g.id));
  const no = new Map(list.map((c, i) => [c.id, i + 1]));
  const inGroup = (id: string | undefined) => list.filter((c) => (c.group && known.has(c.group) ? c.group : undefined) === id);
  const count = (id: string): number => inGroup(id).length + groups.filter((g) => g.parent === id).reduce((n, g) => n + count(g.id), 0);

  const tree = async (parent: string | undefined): Promise<HTMLElement[]> => {
    const out: HTMLElement[] = [];
    if (naming !== undefined && (naming ?? undefined) === parent) out.push(nameInput('', (name) => send({ t: 'addGroup', page, name, ...(parent ? { parent } : {}) })));
    for (const g of groups.filter((x) => x.parent === parent)) out.push(await groupBox(g, count(g.id), await tree(g.id)));
    for (const c of inGroup(parent)) out.push(await card(c, no.get(c.id)!, groups));
    return out;
  };
  const out = await tree(undefined);
  if (my !== seq) return;
  $('list').replaceChildren(...out);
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
async function card(c: ExtComment, n: number, groups: Group[]): Promise<HTMLElement> {
  const cardEl = el('article', 'card');
  cardEl.dataset.id = c.id;
  const head = el('div', 'card-head');
  head.append(el('span', 'no', String(n)), el('span', 'title', c.title ?? ''));
  if (!c.anchor) head.append(el('span', 'tag', '화면 전체'));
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
  const edited = c.updatedAt !== c.createdAt ? ` · 고침 ${when(c.updatedAt)}` : '';
  cardEl.append(el('div', 'meta', [c.author, when(c.createdAt)].filter(Boolean).join(' · ') + edited));
  if (c.body) cardEl.append(el('div', 'body', c.body));
  if (c.images?.length) cardEl.append(imagesView(c.images, document));
  if (c.shot) {
    const u = await blobUrl(c.shot.sha);
    if (u) {
      const sh = el('div', 'shot');
      const img = el('img');
      img.src = u;
      sh.append(img);
      if (c.shot.box) {
        const b = el('i');
        Object.assign(b.style, { left: `${c.shot.box.x * 100}%`, top: `${c.shot.box.y * 100}%`, width: `${c.shot.box.w * 100}%`, height: `${c.shot.box.h * 100}%` });
        sh.append(b);
      }
      cardEl.append(sh);
    }
  }
  for (const clip of c.clips ?? []) {
    const u = await blobUrl(clip.sha);
    if (!u) continue;
    const v = el('video');
    v.src = u;
    v.controls = true;
    v.muted = true;
    v.loop = true;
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

/* ── 녹화 · 피커 ──────────────────────────────────────────────────── */
function showRec(r: RecState): void {
  const b = $('rec');
  b.classList.toggle('is-on', r.on);
  b.textContent = r.on ? '■ 멈추기' : '● 녹화';
}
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
type Theme = 'default' | 'terrarium';
const setTheme = (t: Theme) => {
  if (t === 'terrarium') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
};
void chrome.storage.local.get('theme').then((r) => setTheme(r.theme === 'terrarium' ? 'terrarium' : 'default'));
$('theme').onclick = () => {
  const next: Theme = document.documentElement.dataset.theme === 'terrarium' ? 'default' : 'terrarium';
  setTheme(next);
  void chrome.storage.local.set({ theme: next });
};
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.theme) setTheme(ch.theme.newValue === 'terrarium' ? 'terrarium' : 'default');
});

void send<RecState>({ t: 'recState' }).then(showRec);
void render();
