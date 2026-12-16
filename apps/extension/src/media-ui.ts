/// <reference types="chrome" />
/* 사이드 패널 — 찍은 화면 보기(캡처 보기) · 영상 단추 (장면 복사 · 파일로 꺼내기)
 *
 * 캡처 보기 — Comment(또는 옮겨 넣은 답글)를 달 때 찍은 화면을 패널 위에 크게. 고른 영역은 내보낸 문서 · Jira 첨부와 같은 붉은 상자.
 *   패널 폭에 맞춰 보이고 − / + (또는 그림 클릭)로 키워 스크롤한다. Esc · × · 바깥 클릭으로 닫는다. 복사 = 상자를 그린 PNG 를 클립보드에.
 *   카드의 캡처 단추로 열고, 카드를 눌렀는데 페이지에서 그 대상을 찾지 못하면(다른 페이지 · 요소가 바뀜) 저절로 열린다.
 * 영상 단추 — 웹 클립보드에는 영상 파일을 넣을 수 없어(clip.ts) 지금 장면을 그림으로 복사하는 단추와, 끌어서 · 눌러서 파일로 꺼내는 단추 */
import type { Clip, Shot } from '@core';
import { canCopy, COPY_ICON, copyPng, dragFile, FILE_ICON, fileName, flash, framePng, saveFile } from './clip';
import { getBlob } from './db';
import { boxedPng, boxLine } from './shotbox';

const warn = (what: string, ...v: unknown[]) => console.warn(`테라리움: ${what}`, ...v);
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const svg = (size: number, body: string) => `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
/** 캡처 — 그림 틀 안의 점선 상자 */
export const SHOT_ICON = svg(16, '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5"/><rect x="5" y="5.5" width="5.5" height="4.5" rx=".5" stroke-dasharray="1.6 1.4"/>');
const ZOOM_IN = svg(14, '<path d="M3.5 8h9M8 3.5v9"/>');
const ZOOM_OUT = svg(14, '<path d="M3.5 8h9"/>');
const CLOSE = svg(14, '<path d="M4 4l8 8M12 4l-8 8"/>');
const FRAME_ICON = COPY_ICON;

function iconBtn(cls: string, label: string, icon: string): HTMLButtonElement {
  const b = el('button', cls);
  b.type = 'button';
  b.title = label;
  b.setAttribute('aria-label', label);
  b.innerHTML = icon;
  return b;
}

/* ── 캡처 보기 ───────────────────────────────────────────────────── */
const ZOOMS = [1, 1.5, 2, 3, 4];
let open: { node: HTMLElement; url: string | null; off: () => void } | null = null;

export const shotOpen = () => !!open;
export function closeShot(): void {
  if (!open) return;
  const o = open;
  open = null;
  o.off();
  o.node.remove();
  if (o.url) URL.revokeObjectURL(o.url);
}

/** 캡처 보기를 연다 — title: 머리에 보일 글(#번호 제목), reason: 저절로 열린 까닭(로그에) */
export async function openShot(shot: Shot, title: string, reason?: string): Promise<void> {
  closeShot();
  if (reason) console.info('테라리움: 캡처 보기를 연다', { reason, sha: shot.sha, title });
  const node = el('div', 'shotv');
  node.setAttribute('role', 'dialog');
  node.setAttribute('aria-label', `캡처 보기 — ${title}`);
  node.tabIndex = -1;
  const bar = el('div', 'shotv-bar');
  const t = el('span', 'shotv-t', title);
  t.title = title;
  const minus = iconBtn('btn ico shotv-zo', '작게', ZOOM_OUT);
  const zoomText = el('span', 'shotv-z', '맞춤');
  const plus = iconBtn('btn ico shotv-zi', '크게', ZOOM_IN);
  const copy = iconBtn('btn ico shotv-copy', '캡처 복사 (상자 포함)', COPY_ICON);
  const x = iconBtn('btn ico shotv-x', '닫기', CLOSE);
  copy.hidden = !canCopy();
  bar.append(t, el('span', 'grow'), minus, zoomText, plus, copy, x);
  const scroll = el('div', 'shotv-scroll');
  const frame = el('div', 'shotv-frame');
  frame.style.aspectRatio = `${shot.w} / ${shot.h}`;
  const img = el('img', 'shotv-img');
  img.alt = title;
  img.draggable = false;
  frame.append(img);
  if (shot.box) {
    const b = el('div', 'shotv-box');
    b.style.left = `${shot.box.x * 100}%`;
    b.style.top = `${shot.box.y * 100}%`;
    b.style.width = `${shot.box.w * 100}%`;
    b.style.height = `${shot.box.h * 100}%`;
    // 선 굵기 — 내보낸 문서 · Jira 첨부와 같은 비율(그림 폭 640px 마다 1px)을 보이는 크기에 맞춘다
    b.style.setProperty('--lw', String(boxLine(shot.w) / shot.w));
    frame.append(b);
  }
  scroll.append(frame);
  node.append(bar, scroll);
  document.body.append(node);

  let zi = 0;
  const zoom = (i: number) => {
    zi = Math.max(0, Math.min(ZOOMS.length - 1, i));
    frame.style.width = `${ZOOMS[zi]! * 100}%`;
    zoomText.textContent = zi ? `${Math.round(ZOOMS[zi]! * 100)}%` : '맞춤';
    minus.disabled = zi === 0;
    plus.disabled = zi === ZOOMS.length - 1;
    node.dataset.zoom = String(ZOOMS[zi]);
  };
  zoom(0);
  minus.onclick = () => zoom(zi - 1);
  plus.onclick = () => zoom(zi + 1);
  img.onclick = (e) => {
    e.stopPropagation();
    zoom(zi ? 0 : 2);
  };
  x.onclick = () => closeShot();
  // 바깥(그림 · 머리 줄이 아닌 곳)을 누르면 닫는다
  node.addEventListener('click', (e) => {
    if (e.target === node || e.target === scroll) closeShot();
  });
  const key = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    closeShot();
  };
  addEventListener('keydown', key, true);
  const state = { node, url: null as string | null, off: () => removeEventListener('keydown', key, true) };
  open = state;
  node.focus();

  const b = await getBlob(shot.sha).catch((e: Error) => void warn('캡처 보기 — 찍은 화면을 읽지 못했다', shot.sha, e?.message ?? e));
  if (open !== state) return;
  if (!b || !(b.data instanceof Blob)) {
    warn('캡처 보기 — 찍은 화면이 저장소에 없다', shot.sha, b ? typeof b.data : 'none');
    node.classList.add('is-missing');
    frame.append(el('div', 'shotv-missing', '찍은 화면 파일이 없습니다'));
    copy.disabled = true;
    return;
  }
  state.url = URL.createObjectURL(b.data);
  img.src = state.url;
  copy.onclick = () => void copyPng(() => boxedPng(b.data, shot.box), { sha: shot.sha, box: shot.box }).then((ok) => flash(copy, ok));
}

/** 캡처 보기 단추 — 카드 · 답글 */
export function shotButton(shot: Shot, title: () => string): HTMLButtonElement {
  const b = iconBtn('btn ico shot-ico', '캡처 보기', SHOT_ICON);
  b.onclick = (e) => {
    e.stopPropagation();
    void openShot(shot, title());
  };
  return b;
}

/* ── 영상 단추 ───────────────────────────────────────────────────── */
/** 영상 아래 줄 — 길이 · 크기, 지금 장면 복사, 파일로 꺼내기(끌기 · 누르기). base = 파일 이름 앞 */
export function clipBar(clip: Clip, video: HTMLVideoElement, base: string): HTMLElement {
  const row = el('div', 'clip-bar');
  row.append(el('span', 'meta', `${(clip.ms / 1000).toFixed(1)}초 · ${clip.w}×${clip.h}`), el('span', 'grow'));
  if (canCopy()) {
    const frame = iconBtn('btn ico clip-copy', '지금 장면 복사', FRAME_ICON);
    frame.onclick = (e) => {
      e.stopPropagation();
      void copyPng(() => framePng(video), { sha: clip.sha, at: video.currentTime }).then((ok) => flash(frame, ok));
    };
    row.append(frame);
  }
  const name = fileName(base, clip.type || 'video/webm');
  const file = iconBtn('btn ico clip-file', '영상 파일 — 끌어서 놓기 · 눌러서 저장', FILE_ICON);
  file.dataset.name = name;
  // 끌기 — 영상 요소의 blob: 주소를 그대로 (패널이 들고 있는 동안 살아 있다)
  dragFile(file, () => (video.src ? { url: video.src, name, type: clip.type || 'video/webm' } : null));
  file.onclick = async (e) => {
    e.stopPropagation();
    const b = await getBlob(clip.sha).catch((x: Error) => void warn('영상 파일 — 저장소를 읽지 못했다', clip.sha, x?.message ?? x));
    if (!b || !(b.data instanceof Blob)) {
      warn('영상 파일 — 저장소에 없다', clip.sha);
      return flash(file, false);
    }
    saveFile(b.data, name);
    flash(file, true);
  };
  row.append(file);
  return row;
}
