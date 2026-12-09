/// <reference types="chrome" />
/* 테라리움 확장 — 사이드 패널 (0단계): 이 페이지의 Comment · 달 때 찍은 화면 · 녹화 클립, 녹화 · 피커 단추.
 * 프로젝트 · 그룹 · 자유 노트 · 내보내기는 1단계 (docs/EXTENSION_PLAN.md) */
import { commentsOf, getBlob } from './db';
import { pageKey, type RecState, type ToWorker } from './shared';

const $ = (id: string) => document.getElementById(id)!;
const send = <T = unknown>(m: ToWorker): Promise<T> => chrome.runtime.sendMessage(m);
const urls: string[] = [];
let tab: chrome.tabs.Tab | undefined;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
async function blobUrl(sha: string): Promise<string | null> {
  const b = await getBlob(sha);
  if (!b) return null;
  const u = URL.createObjectURL(b.data);
  urls.push(u);
  return u;
}
const when = (iso: string) => new Date(iso).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

async function render(): Promise<void> {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url ?? '';
  const page = /^https?:/.test(url) ? pageKey(url) : '';
  $('page').textContent = page || '웹 페이지가 아닙니다';
  const list = page ? await commentsOf(page) : [];
  urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  const box = $('list');
  box.replaceChildren();
  if (!list.length && page) box.append(el('div', 'empty', '이 페이지에 Comment 가 없습니다 · Alt+클릭으로 답니다'));
  for (const [i, c] of list.entries()) {
    const card = el('article', 'card');
    card.dataset.id = c.id;
    const head = el('div', 'card-head');
    head.append(el('span', 'no', String(i + 1)), el('span', 'title', c.title ?? ''));
    card.append(head, el('div', 'meta', `${c.author} · ${when(c.createdAt)}`));
    if (c.body) card.append(el('div', 'body', c.body));
    if (c.shot) {
      const u = await blobUrl(c.shot.sha);
      if (u) {
        const s = el('div', 'shot');
        const img = el('img');
        img.src = u;
        s.append(img);
        if (c.shot.box) {
          const b = el('i');
          Object.assign(b.style, { left: `${c.shot.box.x * 100}%`, top: `${c.shot.box.y * 100}%`, width: `${c.shot.box.w * 100}%`, height: `${c.shot.box.h * 100}%` });
          s.append(b);
        }
        card.append(s);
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
      card.append(v, el('div', 'meta', `${(clip.ms / 1000).toFixed(1)}초 · ${clip.w}×${clip.h}`));
    }
    box.append(card);
  }
}

function showRec(r: RecState): void {
  const b = $('rec');
  b.classList.toggle('is-on', r.on);
  b.textContent = r.on ? '■ 멈추기' : '● 녹화';
}

$('rec').onclick = async () => {
  $('note').textContent = '';
  const r = await send<RecState | { error: string }>({ t: 'rec', tabId: tab?.id });
  if ('error' in r) $('note').textContent = `녹화하지 못했습니다 — ${r.error}`;
  else showRec(r);
};
$('pick').onclick = async () => {
  $('note').textContent = '';
  if (tab?.id == null) return;
  const ok = await chrome.tabs.sendMessage(tab.id, { t: 'picker' }).then(() => true, () => false);
  if (!ok) $('note').textContent = '이 사이트에서 테라리움이 꺼져 있습니다 — 툴바의 테라리움 아이콘으로 켭니다';
};

chrome.runtime.onMessage.addListener((m: { t: string; rec?: RecState }) => {
  if (m.t === 'changed') void render();
  if (m.t === 'rec' && m.rec) showRec(m.rec);
});
chrome.tabs.onActivated.addListener(() => void render());
chrome.tabs.onUpdated.addListener((_id, info, t) => {
  if (t.active && (info.url || info.status === 'complete')) void render();
});

void send<RecState>({ t: 'recState' }).then(showRec);
void render();
