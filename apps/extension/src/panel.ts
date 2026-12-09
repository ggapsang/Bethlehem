/// <reference types="chrome" />
/* 테라리움 확장 — 사이드 패널
 *   - 이 사이트에서 켜기/끄기 · 기본 이름 · 피커 · 녹화
 *   - 프로젝트: 주소 규칙으로 저절로 나뉘고, 직접 만들고 · 규칙을 고치고 · Comment 를 옮긴다. 프로젝트마다 테라리움 파일로 내보낸다
 *   - 자유 노트(페이지마다) · Comment 카드(편집 · 옮기기 · 지우기, 달 때 찍은 화면 · 클립) */
import { allComments, commentsOf, getBlob, getNote } from './db';
import { exportProject, pagesOf } from './export';
import { classify, normRule, originOf, pageKey, ruleKey, settings, type ExtComment, type Project, type RecState, type Settings, type ToContent, type ToWorker } from './shared';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <T = unknown>(m: ToWorker): Promise<T> => chrome.runtime.sendMessage(m);
const toTab = (m: ToContent) => (tab?.id == null ? Promise.reject(new Error('no tab')) : chrome.tabs.sendMessage(tab.id, m));
const urls: string[] = [];
let tab: chrome.tabs.Tab | undefined;
let s: Settings = { sites: [], user: '', projects: [], pin: null };
let chosen = ''; // 패널에서 보고 있는 프로젝트
let chosenFor = ''; // 그 선택을 한 페이지 — 페이지가 바뀌면 그 페이지의 프로젝트로 돌아간다
let view: 'page' | 'project' = 'page';
let editing: string | null = null; // 편집 중인 Comment 카드
let seq = 0;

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
const focused = (id: string) => document.activeElement === $(id);

/** 이 주소에 맞은 규칙 (가장 긴 것) */
function ruleFor(url: string, p: Project): string {
  const key = ruleKey(url);
  return p.rules.filter((r) => normRule(r) && key.startsWith(normRule(r))).sort((a, b) => normRule(b).length - normRule(a).length)[0] ?? '';
}

/* ── 그리기 ───────────────────────────────────────────────────────── */
async function render(): Promise<void> {
  const my = ++seq;
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  s = await settings();
  const url = tab?.url ?? '';
  const web = isWeb(url);
  const page = web ? pageKey(url) : '';
  const origin = web ? originOf(url) : '';
  const all = await allComments();
  if (my !== seq) return;

  // 사이트 · 이름
  $('page').textContent = page || '웹 페이지가 아닙니다';
  const on = !!origin && s.sites.includes(origin);
  const site = $<HTMLButtonElement>('site');
  site.hidden = !web;
  site.textContent = on ? '이 사이트에서 끄기' : '이 사이트에서 켜기';
  site.classList.toggle('primary', !on);
  if (!focused('user')) $<HTMLInputElement>('user').value = s.user;

  // 프로젝트
  const here = web ? classify(url, s.projects) : null;
  if (chosenFor !== page || !s.projects.some((p) => p.id === chosen)) {
    chosen = here?.id ?? (s.projects.some((p) => p.id === chosen) ? chosen : (s.projects[0]?.id ?? ''));
    chosenFor = page;
  }
  const count = new Map<string, number>();
  for (const c of all) count.set(c.project, (count.get(c.project) ?? 0) + 1);
  const sel = $<HTMLSelectElement>('project');
  sel.replaceChildren(...s.projects.map((p) => new Option(`${p.name} (${count.get(p.id) ?? 0})`, p.id)));
  if (!s.projects.length) sel.append(new Option('아직 없음 — Comment 를 달면 사이트 이름으로 생긴다', ''));
  sel.value = chosen;
  const pin = $<HTMLSelectElement>('pin');
  pin.replaceChildren(new Option('주소 규칙대로 (자동)', ''), ...s.projects.map((p) => new Option(`${p.name} 에 넣기`, p.id)));
  pin.value = s.pin && s.projects.some((p) => p.id === s.pin) ? s.pin : '';
  $<HTMLButtonElement>('p-edit').disabled = !chosen;
  $<HTMLButtonElement>('p-export').disabled = !chosen;
  $('p-info').textContent = !web
    ? ''
    : s.pin && s.projects.some((p) => p.id === s.pin)
      ? `다음 Comment → ${s.projects.find((p) => p.id === s.pin)!.name} (손으로 고름)`
      : here
        ? `이 페이지 → ${here.name} · 규칙 ${ruleFor(url, here)}`
        : `이 페이지 → 새 프로젝트 ${new URL(url).host} 가 생긴다 (규칙 ${new URL(url).host}/)`;

  // 보기 탭 · 노트
  for (const b of document.querySelectorAll<HTMLButtonElement>('.tab')) b.classList.toggle('is-on', b.dataset.view === view);
  $('note-box').hidden = view !== 'page' || !web;
  if (web && !focused('note')) $<HTMLTextAreaElement>('note').value = (await getNote(page))?.body ?? '';

  // 목록
  urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  const box = $('list');
  const out: HTMLElement[] = [];
  if (view === 'page') {
    const list = page ? await commentsOf(page) : [];
    if (!list.length && page) out.push(el('div', 'empty', on ? '이 페이지에 Comment 가 없습니다 · Alt+클릭(요소) · Alt+드래그(영역)로 답니다' : '이 사이트에서 테라리움을 켜면 Alt+클릭으로 Comment 를 단다'));
    for (const [i, c] of list.entries()) out.push(await card(c, i + 1));
  } else {
    const p = s.projects.find((x) => x.id === chosen);
    const groups = p ? await pagesOf(p) : [];
    if (!groups.length) out.push(el('div', 'empty', '이 프로젝트에 아직 아무것도 없습니다'));
    for (const g of groups) {
      out.push(el('div', 'group-head', `${g.title ? `${g.title} · ` : ''}${pageKey(g.url)}`));
      if (g.note) out.push(el('div', 'group-note', g.note.body));
      // 번호는 그 페이지 안의 차례 (페이지 보기 · 마커와 같다)
      const order = await commentsOf(pageKey(g.url));
      for (const c of g.comments) out.push(await card(c, order.findIndex((x) => x.id === c.id) + 1));
    }
  }
  if (my !== seq) return;
  box.replaceChildren(...out);
}

/** Comment 카드 — 편집 · 프로젝트 옮기기 · 지우기 */
async function card(c: ExtComment, n: number): Promise<HTMLElement> {
  const cardEl = el('article', 'card');
  cardEl.dataset.id = c.id;
  const head = el('div', 'card-head');
  head.append(el('span', 'no', String(n)), el('span', 'title', c.title ?? ''));
  cardEl.append(head);
  if (editing === c.id) {
    const title = el('input', 'field');
    title.placeholder = '제목 (없어도 됩니다)';
    title.value = c.title ?? '';
    const body = el('textarea', 'field');
    body.rows = 4;
    body.value = c.body;
    const acts = el('div', 'acts');
    const ok = el('button', 'btn small primary', '저장');
    const no = el('button', 'btn small', '취소');
    acts.append(el('span', 'grow'), no, ok);
    cardEl.append(title, body, acts);
    no.onclick = () => ((editing = null), void render());
    const save = async () => {
      if (!title.value.trim() && !body.value.trim()) return body.focus();
      await send({ t: 'update', id: c.id, title: title.value, body: body.value });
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
  // 카드를 누르면 페이지에서 그 Comment 를 연다 (같은 페이지일 때)
  head.style.cursor = 'pointer';
  head.title = '페이지에서 보기';
  head.onclick = () => void toTab({ t: 'select', id: c.id }).catch(() => {});
  const edited = c.updatedAt !== c.createdAt ? ` · 고침 ${when(c.updatedAt)}` : '';
  cardEl.append(el('div', 'meta', `${c.author} · ${when(c.createdAt)}${edited}`));
  if (c.body) cardEl.append(el('div', 'body', c.body));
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
  move.title = '다른 프로젝트로 옮기기';
  move.append(...s.projects.map((p) => new Option(p.id === c.project ? `프로젝트: ${p.name}` : `→ ${p.name} 로 옮기기`, p.id)));
  move.value = c.project;
  const del = el('button', 'btn small danger', '지우기');
  acts.append(edit, move, del);
  cardEl.append(acts);
  edit.onclick = () => ((editing = c.id), void render());
  move.onchange = async () => {
    await send({ t: 'move', id: c.id, project: move.value });
    say(`옮김 — ${s.projects.find((p) => p.id === move.value)?.name ?? ''}`);
  };
  del.onclick = async () => {
    if (!confirm(`#${n} ${c.title ?? ''} — 지웁니다. 되돌릴 수 없습니다.`)) return;
    await send({ t: 'remove', id: c.id });
  };
  return cardEl;
}

/* ── 녹화 · 피커 · 사이트 ─────────────────────────────────────────── */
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
  if (!ok) say('이 사이트에서 테라리움이 꺼져 있습니다 — 위의 "이 사이트에서 켜기"', true);
  else say('피커 켜짐 — 페이지에서 클릭(요소) · 드래그(영역) · Esc 그만');
};
// 피커를 패널에서 켰으면 키보드는 아직 패널에 있다 — 여기서 친 Esc 도 페이지의 피커 · 창을 내린다
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || (e.target as Element).closest?.('.card, form')) return;
  void toTab({ t: 'esc' }).catch(() => {});
  say('');
});
$('site').onclick = async () => {
  const url = tab?.url ?? '';
  const origin = originOf(url);
  if (!isWeb(url)) return;
  if (s.sites.includes(origin)) return void send({ t: 'disable', origin, tabId: tab?.id });
  // 다시 왔을 때도 저절로 붙으려면 그 사이트 권한 — 이 사이트만 묻는다 (사용자 동작 안에서)
  await chrome.permissions.request({ origins: [`${origin}/*`] }).catch(() => false);
  await send({ t: 'enable', origin, tabId: tab?.id });
};
$<HTMLInputElement>('user').onchange = async (e) => {
  await send({ t: 'setUser', name: (e.target as HTMLInputElement).value });
  say('기본 이름을 저장했습니다');
};

/* ── 프로젝트 ─────────────────────────────────────────────────────── */
let formFor: string | null = null; // 고치는 프로젝트 id — 새로 만들 때는 ''
function openForm(p: Project | null): void {
  formFor = p?.id ?? '';
  const url = tab?.url ?? '';
  $<HTMLInputElement>('p-name').value = p?.name ?? '';
  $<HTMLTextAreaElement>('p-rules').value = p ? p.rules.join('\n') : isWeb(url) ? ruleKey(url) : '';
  $('p-del').hidden = !p;
  $('p-form').hidden = false;
  $('p-name').focus();
}
$('p-new').onclick = () => openForm(null);
$('p-edit').onclick = () => openForm(s.projects.find((p) => p.id === chosen) ?? null);
$('p-cancel').onclick = () => ($('p-form').hidden = true);
$('p-form').onsubmit = async (e) => {
  e.preventDefault();
  const rules = $<HTMLTextAreaElement>('p-rules').value.split('\n').map((r) => r.trim()).filter(Boolean);
  const p = await send<Project>({ t: 'saveProject', project: { ...(formFor ? { id: formFor } : {}), name: $<HTMLInputElement>('p-name').value, rules } });
  $('p-form').hidden = true;
  chosen = p.id;
  chosenFor = pageKey(tab?.url ?? '');
  say(`프로젝트 저장 — ${p.name}${rules.length ? '' : ' (규칙 없음: 손으로만 채운다)'}`);
  await render();
};
$('p-del').onclick = async () => {
  const p = s.projects.find((x) => x.id === formFor);
  if (!p || !confirm(`프로젝트 "${p.name}" 를 지웁니다. 안의 Comment 는 지워지지 않고 주소 규칙대로 다른 프로젝트로 갑니다.`)) return;
  await send({ t: 'removeProject', id: p.id });
  $('p-form').hidden = true;
  say(`프로젝트 지움 — ${p.name}`);
};
$<HTMLSelectElement>('project').onchange = (e) => {
  chosen = (e.target as HTMLSelectElement).value;
  void render();
};
$<HTMLSelectElement>('pin').onchange = async (e) => {
  await send({ t: 'setPin', project: (e.target as HTMLSelectElement).value || null });
  await render();
};
$('p-export').onclick = async () => {
  const p = s.projects.find((x) => x.id === chosen);
  if (!p) return;
  say('내보내는 중…');
  try {
    const r = await exportProject(p);
    const a = el('a');
    a.href = URL.createObjectURL(new Blob([r.html], { type: 'text/html' }));
    a.download = r.file;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    say(`내보냄 — ${r.file} · 화면 ${r.screens} · Comment ${r.comments} · ${(r.html.length / 1048576).toFixed(1)}MB`);
  } catch (err) {
    say(`내보내지 못했습니다 — ${(err as Error).message}`, true);
  }
};

/* ── 보기 · 노트 ──────────────────────────────────────────────────── */
for (const b of document.querySelectorAll<HTMLButtonElement>('.tab')) {
  b.onclick = () => {
    view = b.dataset.view as typeof view;
    void render();
  };
}
let noteTimer = 0;
const saveNote = async () => {
  clearTimeout(noteTimer);
  const url = tab?.url ?? '';
  if (!isWeb(url)) return;
  await send({ t: 'setNote', note: { page: pageKey(url), url, pageTitle: tab?.title, body: $<HTMLTextAreaElement>('note').value } });
};
$('note').oninput = () => {
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => void saveNote(), 500) as unknown as number;
};
$('note').onblur = () => void saveNote();

/* ── 바뀜 따라가기 ────────────────────────────────────────────────── */
chrome.runtime.onMessage.addListener((m: { t: string; rec?: RecState }) => {
  if (m.t === 'changed') void render();
  if (m.t === 'rec' && m.rec) showRec(m.rec);
});
chrome.tabs.onActivated.addListener(() => void render());
chrome.tabs.onUpdated.addListener((_id, info, t) => {
  if (t.active && (info.url || info.status === 'complete')) void render();
});
for (const b of document.querySelectorAll<HTMLButtonElement>('.tab')) b.classList.toggle('is-on', b.dataset.view === view);

void send<RecState>({ t: 'recState' }).then(showRec);
void render();
