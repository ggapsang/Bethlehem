/// <reference types="chrome" />
/* 테라리움 확장 — Comment 에 그림 파일 붙이기 (파일 고르기 · 붙여넣기 · 끌어 놓기)
 *
 * 문서의 Annotation.images(ImageRef[]) 그대로 둔다 — 내보낸 문서에서 테라리움이 본문 아래에 그린다(ui/AnnImages).
 * 블롭은 내용 해시(sha256)로 확장 IndexedDB 'blobs' 에 한 번만. referencedShas 가 images 를 세므로 내보내기는 그대로 담는다.
 * 확장 페이지(사이드 패널 · service worker)는 바로 저장하고, content script 는 페이지 출처라 확장 DB 를 못 열므로
 * 바이트를 data URL 로 service worker 에 보낸다(handleStoreImage). http 페이지에는 crypto.subtle 이 없어 해시도 service worker 가 낸다.
 * CSS 는 이 모듈에 — 닫힌 shadow root(페이지 위 창) · 패널 문서에 한 번씩 넣는다(injectAttachCss). */
import type { Annotation, ImageRef } from '@core';
import { getBlob, putBlob } from './db';
import { sha256 } from './shared';
import { canCopy, COPY_ICON, copyPng, flash } from './clip';

export type { ImageRef };

/** 그림 하나의 최대 크기 — 메시지(JSON) · 내보낸 문서가 감당하는 정도 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** content script → service worker */
export interface StoreImageMsg {
  t: 'storeImage';
  /** data URL (image/…;base64) */
  data: string;
  name?: string;
  w: number;
  h: number;
}

type Root = ShadowRoot | Document;
type OnAdd = (refs: ImageRef[]) => void;

const inExtension = () => typeof location !== 'undefined' && location.protocol === 'chrome-extension:';
const isImage = (f: File) => /^image\//.test(f.type) && f.size > 0 && f.size <= MAX_IMAGE_BYTES;
/** 붙일 수 있는 그림만 — 그림이 아니거나 비었거나 20MB 를 넘는 것은 파일마다 까닭을 남기고 건너뛴다 */
function usable(files: readonly File[]): File[] {
  return files.filter((f) => {
    if (isImage(f)) return true;
    const why = !/^image\//.test(f.type) ? '그림 파일이 아니다' : !f.size ? '빈 파일이다' : `${MAX_IMAGE_BYTES / 1024 / 1024}MB 를 넘는다`;
    console.warn(`테라리움: 그림을 붙이지 않고 건너뛴다 — ${why}`, { name: f.name, type: f.type, size: f.size });
    return false;
  });
}

/* ── 순수 ─────────────────────────────────────────────────────────── */

/** 내보낼 때 담을 블롭 — 이 Comment 에 붙인 그림 */
export function imageShas(c: Pick<Annotation, 'images'>): string[] {
  return (c.images ?? []).map((i) => i.sha);
}

/** 붙인 그림에 더한다 — 같은 그림(sha)은 한 번만, 차례는 넣은 차례 */
export function mergeImages(list: readonly ImageRef[] | undefined, add: readonly ImageRef[]): ImageRef[] {
  const out = [...(list ?? [])];
  for (const r of add) if (!out.some((x) => x.sha === r.sha)) out.push(r);
  return out;
}

/** 두 목록이 같은가 — 고친 기록(history)을 남길지 */
export function sameImages(a: readonly ImageRef[] | undefined, b: readonly ImageRef[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((r, i) => r.sha === y[i]!.sha);
}

/** 원래 파일 이름 — 경로 · 너무 긴 것은 자른다 */
function cleanName(n: string): string | undefined {
  const s = n.split(/[\\/]/).pop()!.trim().slice(0, 120);
  return s || undefined;
}

/* ── 저장 ─────────────────────────────────────────────────────────── */

/** 미리보기 주소 — 방금 넣은 것은 바로 */
const previews = new Map<string, string>();

/** 그림 주소 — 확장 페이지는 확장 DB 에서(object URL), content script 는 service worker 의 'blob'(data URL) */
export async function srcOf(sha: string): Promise<string | null> {
  const hit = previews.get(sha);
  if (hit) return hit;
  let u: string | null = null;
  try {
    if (inExtension()) {
      const b = await getBlob(sha);
      if (b?.data instanceof Blob) u = URL.createObjectURL(b.data);
      else if (b) console.warn('테라리움: 그림 — 저장된 값이 Blob 이 아님', sha, typeof b.data);
    } else {
      // service worker 가 처리 중 예외를 만나면 { error } 로 답한다 — 주소(글자)만 받는다. 실패한 것은 담아 두지 않아 다음에 다시 묻는다
      const r: unknown = await chrome.runtime.sendMessage({ t: 'blob', sha }).catch((e: Error) => ({ error: e?.message ?? String(e) }));
      if (typeof r === 'string') u = r;
      else if (r) console.warn('테라리움: 그림을 불러오지 못했다', { sha, reply: r });
    }
  } catch (e) {
    console.warn('테라리움: 그림을 불러오지 못했다', { sha, error: (e as Error)?.message ?? e });
    return null;
  }
  if (u) previews.set(sha, u);
  else console.warn('테라리움: 저장된 그림이 없다', { sha });
  return u;
}

async function sizeOf(blob: Blob): Promise<{ w: number; h: number }> {
  try {
    const b = await createImageBitmap(blob);
    const s = { w: b.width, h: b.height };
    b.close();
    return s;
  } catch {
    /* SVG 등 — 아래에서 */
  }
  if (typeof Image === 'undefined') return { w: 0, h: 0 };
  const u = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = u;
    await img.decode();
    return { w: img.naturalWidth, h: img.naturalHeight };
  } catch (e) {
    console.warn('테라리움: 그림 크기를 읽지 못했다 — 크기 없이 붙인다', { type: blob.type, size: blob.size, error: (e as Error)?.message ?? e });
    return { w: 0, h: 0 };
  } finally {
    URL.revokeObjectURL(u);
  }
}

function readDataUrl(f: Blob): Promise<string> {
  return new Promise((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(r.result as string);
    r.onerror = () => fail(r.error);
    r.readAsDataURL(f);
  });
}

async function putImage(blob: Blob, type: string, w: number, h: number, name?: string): Promise<ImageRef> {
  const sha = await sha256(await blob.arrayBuffer());
  await putBlob({ sha, type, data: blob });
  return { sha, type, w, h, ...(name ? { name } : {}) };
}

/** service worker — content script 가 보낸 그림을 저장한다 */
export async function handleStoreImage(m: StoreImageMsg): Promise<ImageRef> {
  const blob = await (await fetch(m.data)).blob();
  if (!/^image\//.test(blob.type)) throw new Error('그림 파일이 아닙니다');
  if (blob.size > MAX_IMAGE_BYTES) throw new Error('그림이 너무 큽니다');
  return putImage(blob, blob.type, Math.max(0, m.w | 0), Math.max(0, m.h | 0), m.name ? cleanName(m.name) : undefined);
}

/** 그림 파일들을 저장하고 참조를 돌려준다 — 그림이 아니거나 너무 큰 것은 건너뛴다 */
export async function storeImages(files: readonly File[] | FileList): Promise<ImageRef[]> {
  const out: ImageRef[] = [];
  for (const f of usable(Array.from(files))) {
    try {
      const { w, h } = await sizeOf(f);
      const name = cleanName(f.name);
      let ref: ImageRef;
      if (inExtension()) {
        ref = await putImage(f, f.type, w, h, name);
        if (!previews.has(ref.sha)) previews.set(ref.sha, URL.createObjectURL(f));
      } else {
        const data = await readDataUrl(f);
        const msg: StoreImageMsg = { t: 'storeImage', data, w, h, ...(name ? { name } : {}) };
        const r = (await chrome.runtime.sendMessage(msg)) as ImageRef | { error: string } | null;
        if (!r || 'error' in r || !r.sha) {
          console.warn('테라리움: 그림을 저장하지 못했다 — 이 파일만 건너뛴다', { name: f.name, type: f.type, size: f.size, reply: r });
          continue;
        }
        ref = r;
        if (!previews.has(ref.sha)) previews.set(ref.sha, data);
      }
      out.push(ref);
    } catch (e) {
      console.warn('테라리움: 그림을 저장하지 못했다 — 이 파일만 건너뛴다', { name: f.name, type: f.type, size: f.size, error: (e as Error)?.message ?? e });
    }
  }
  return out;
}

/* ── 화면 ─────────────────────────────────────────────────────────── */

const CSS = `
.terr-att-file { display: none !important; }
.terr-att-thumbs { display: flex; flex-wrap: wrap; gap: 6px; }
.terr-att-thumbs[hidden], .terr-att-strip[hidden] { display: none !important; }
.terr-att-thumb { position: relative; width: 56px; height: 56px; border: 1px solid var(--border, #E7E5E4); border-radius: var(--r-in, 4px); overflow: hidden; background: var(--field, var(--bg-2, #F5F5F4)); }
.terr-att-thumb img { display: block; width: 100%; height: 100%; object-fit: cover; }
.terr-att-x {
  position: absolute; top: 2px; right: 2px; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 50%;
  background: rgb(28 25 23 / .75); color: #fff; font: 600 12px/18px system-ui, sans-serif; text-align: center; cursor: pointer;
}
.terr-att-x:hover { background: var(--accent, #3F7D2B); }
.terr-att-drop { outline: 2px dashed var(--accent, #3F7D2B); outline-offset: -2px; }
.terr-att-view { display: flex; flex-wrap: wrap; gap: 6px; }
.terr-att-view[hidden] { display: none !important; }
.terr-att-img { padding: 0; max-width: 100%; border: 1px solid var(--border, #E7E5E4); border-radius: var(--r-in, 4px); overflow: hidden; background: var(--field, var(--bg-2, #F5F5F4)); cursor: zoom-in; }
.terr-att-img img { display: block; height: 96px; width: auto; max-width: 100%; object-fit: contain; }
.terr-att-img.is-big { flex-basis: 100%; cursor: zoom-out; }
.terr-att-fig { position: relative; display: inline-flex; max-width: 100%; }
.terr-att-fig.is-big { flex-basis: 100%; }
.terr-att-fig.is-big .terr-att-img { flex: 1; }
.terr-att-copy { position: absolute; top: 4px; right: 4px; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 1px solid var(--border, #E7E5E4); border-radius: var(--r-in, 4px); background: var(--bg, #fff); color: var(--text-2, #57534E); cursor: pointer; opacity: .85; }
.terr-att-copy:hover, .terr-att-copy:focus-visible { opacity: 1; color: var(--accent, #F86517); border-color: var(--accent, #F86517); }
.terr-att-copy.is-ok { color: #fff; background: var(--accent, #F86517); border-color: transparent; opacity: 1; }
.terr-att-copy.is-err { color: #fff; background: var(--danger, #dc2626); border-color: transparent; opacity: 1; }
.terr-att-copy svg { display: block; }
.terr-att-img.is-big img { height: auto; width: 100%; }
`;
const injected = new WeakSet<Root>();

/** CSS 를 한 번 넣는다 — 닫힌 shadow root 면 그 안에, 문서면 head 에 */
export function injectAttachCss(root: Root): void {
  if (injected.has(root)) return;
  injected.add(root);
  const doc = root instanceof Document ? root : root.ownerDocument;
  const s = doc.createElement('style');
  s.textContent = CSS;
  if (root instanceof Document) (root.head ?? root.documentElement).append(s);
  else root.append(s);
}

const mk = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};

/** "이미지" 단추 + 숨긴 파일 칸 — 고른 그림을 저장하고 onAdd */
export function attachControl(opts: { onAdd: OnAdd; root?: Root; className?: string }): HTMLElement {
  if (opts.root) injectAttachCss(opts.root);
  const wrap = mk('span', 'terr-att');
  const btn = mk('button', `btn terr-att-btn ${opts.className ?? ''}`.trim(), '이미지');
  btn.type = 'button';
  const input = mk('input', 'terr-att-file');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  input.tabIndex = -1;
  btn.onclick = () => input.click();
  input.onchange = async () => {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) return;
    btn.disabled = true;
    try {
      const refs = await storeImages(files);
      if (refs.length) opts.onAdd(refs);
    } finally {
      btn.disabled = false;
    }
  };
  wrap.append(btn, input);
  return wrap;
}

function filesOf(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const files = Array.from(dt.files ?? []);
  if (files.length) return usable(files);
  const out: File[] = [];
  for (const it of Array.from(dt.items ?? [])) {
    const f = it.kind === 'file' ? it.getAsFile() : null;
    if (f) out.push(f);
  }
  return usable(out);
}
const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types ?? []).includes('Files');

/** 붙여넣기(클립보드 그림) · 끌어 놓기 — target 위에서. 떼는 함수를 돌려준다 */
export function enablePasteDrop(target: HTMLElement, onAdd: OnAdd): () => void {
  const take = (files: File[]) => void storeImages(files).then((r) => r.length && onAdd(r));
  const paste = (e: ClipboardEvent) => {
    const files = filesOf(e.clipboardData);
    if (!files.length) return; // 글자 붙여넣기는 그대로
    e.preventDefault();
    e.stopPropagation();
    take(files);
  };
  const over = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer!.dropEffect = 'copy';
    target.classList.add('terr-att-drop');
  };
  const leave = (e: DragEvent) => {
    if (!target.contains(e.relatedTarget as Node | null)) target.classList.remove('terr-att-drop');
  };
  const drop = (e: DragEvent) => {
    target.classList.remove('terr-att-drop');
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    take(filesOf(e.dataTransfer));
  };
  target.addEventListener('paste', paste);
  target.addEventListener('dragover', over);
  target.addEventListener('dragleave', leave);
  target.addEventListener('drop', drop);
  return () => {
    target.removeEventListener('paste', paste);
    target.removeEventListener('dragover', over);
    target.removeEventListener('dragleave', leave);
    target.removeEventListener('drop', drop);
    target.classList.remove('terr-att-drop');
  };
}

/** 저장 전 미리보기 줄 — 그림마다 × (onRemove). 비면 숨는다 */
export function thumbs(refs: readonly ImageRef[], onRemove: (ref: ImageRef) => void, root?: Root): HTMLElement {
  if (root) injectAttachCss(root);
  const box = mk('div', 'terr-att-thumbs');
  box.hidden = !refs.length;
  for (const r of refs) {
    const t = mk('div', 'terr-att-thumb');
    t.title = r.name ?? '';
    const img = mk('img');
    img.alt = r.name ?? '';
    img.draggable = false;
    void srcOf(r.sha).then((u) => u && (img.src = u));
    const x = mk('button', 'terr-att-x', '×');
    x.type = 'button';
    x.setAttribute('aria-label', '빼기');
    x.onclick = (e) => {
      e.stopPropagation();
      onRemove(r);
    };
    t.append(img, x);
    box.append(t);
  }
  return box;
}

/** 그림 주소(blob: · data:) → Blob — data: 는 직접 풀어(페이지의 CSP 가 fetch 를 막아도) */
async function blobOfUrl(u: string): Promise<Blob> {
  const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(u);
  if (!m) return (await fetch(u)).blob();
  const raw = m[2] ? atob(m[3]!) : decodeURIComponent(m[3]!);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: m[1] || 'application/octet-stream' });
}

/** 붙인 그림 보기 — 보기 창 · 패널 카드. 누르면 크게, 다시 누르면 작게. 그림마다 복사 단추(클립보드에 PNG) */
export function imagesView(refs: readonly ImageRef[] | undefined, root?: Root): HTMLElement {
  if (root) injectAttachCss(root);
  const box = mk('div', 'terr-att-view');
  box.hidden = !refs?.length;
  for (const r of refs ?? []) {
    const fig = mk('span', 'terr-att-fig');
    const b = mk('button', 'terr-att-img');
    b.type = 'button';
    b.title = r.name ?? '';
    const img = mk('img');
    img.alt = r.name ?? '';
    img.draggable = false;
    const src = srcOf(r.sha);
    void src.then((u) => u && (img.src = u));
    b.onclick = (e) => {
      e.stopPropagation();
      fig.classList.toggle('is-big', b.classList.toggle('is-big'));
    };
    b.append(img);
    fig.append(b);
    // 복사 — 클립보드에 그림(PNG). 보안 맥락이 아닌 페이지(http)에서는 클립보드가 없어 단추도 없다
    if (canCopy()) {
      const c = mk('button', 'terr-att-copy');
      c.type = 'button';
      c.title = '그림 복사';
      c.setAttribute('aria-label', '그림 복사');
      c.innerHTML = COPY_ICON;
      c.onclick = (e) => {
        e.stopPropagation();
        void copyPng(async () => {
          const u = await src;
          if (!u) throw new Error('저장된 그림이 없다');
          return blobOfUrl(u);
        }, { sha: r.sha, name: r.name }).then((ok) => flash(c, ok));
      };
      fig.append(c);
    }
    box.append(fig);
  }
  return box;
}

/** 작성 · 편집 창에 붙이는 한 벌 — 단추(button) · 미리보기 줄(strip) · 붙여넣기/끌어 놓기(dropTarget). refs 가 지금 목록 */
export function imageField(o: { root: Root; dropTarget: HTMLElement; initial?: readonly ImageRef[]; className?: string }): {
  button: HTMLElement;
  strip: HTMLElement;
  readonly refs: ImageRef[];
  off(): void;
} {
  injectAttachCss(o.root);
  let refs: ImageRef[] = [...(o.initial ?? [])];
  const strip = mk('div', 'terr-att-strip');
  const draw = () => {
    strip.hidden = !refs.length;
    strip.replaceChildren(thumbs(refs, (r) => ((refs = refs.filter((x) => x.sha !== r.sha)), draw())));
  };
  const add = (more: ImageRef[]) => ((refs = mergeImages(refs, more)), draw());
  draw();
  const button = attachControl({ onAdd: add, className: o.className });
  const off = enablePasteDrop(o.dropTarget, add);
  return {
    button,
    strip,
    get refs() {
      return refs;
    },
    off,
  };
}
