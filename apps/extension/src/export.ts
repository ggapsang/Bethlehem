/* 지금 링크(페이지 하나) → 테라리움 문서 한 장 (.terr.html)
 * 프로그램이 만드는 URL 화면과 같은 모양 — 화면 하나(source.mode 'site'), Comment · 달 때 찍은 화면 · 클립 · 메모(화면 노트).
 * 그룹은 문서의 Comment 그룹(meta.groups)으로, 버전은 문서 버전(meta.version)으로 들어간다. 파일 이름은 프로그램처럼 `이름_v버전.terr.html`.
 * 받는 사람은 확장 없이 크롬으로 열어 캡처 모음으로 본다. 런타임은 프로그램과 같은 것(빌드 때 out/manna 에서 복사) */
import {
  encFor,
  gzip,
  newDoc,
  referencedShas,
  serializeMannaParts,
  toBase64,
  toBase64Parts,
  touchParticipant,
  uid,
  type Annotation,
  type BlobEnc,
  type BlobParts,
  type CommentGroup,
  type MannaDoc,
  type Runtime,
  type Screen,
} from '@core';
import { getBlob } from './db';
import { isRef } from './shared';

/** 확장에 저장된 Comment — 문서의 Annotation 에 페이지 · 주소 · 그룹(home)을 더한 것 */
export type LinkComment = Annotation & { page: string; url: string; pageTitle?: string; home?: string };

export interface LinkGroup {
  id: string;
  name: string;
  parent?: string;
}

export interface LinkInput {
  page: string;
  url: string;
  title: string;
  comments: LinkComment[];
  groups: LinkGroup[];
  memos: { title: string; body: string }[];
  version: string;
  /** 작성자 — 쓴 사람이 빈 Comment 와 변경 내역에 넣는다, 비우면 넣지 않는다 */
  author?: string;
}

export interface ExportResult {
  file: string;
  /** .terr.html 한 장 — 한 글로 만들지 않는다(큰 영상이 있으면 V8 글자 수 한계를 넘는다) */
  blob: Blob;
  screens: number;
  comments: number;
  /** 저장소에 없거나 읽지 못해 문서에서 뺀 그림 · 영상 자리 수 */
  dropped: number;
}

/** 실패 · 뺀 것은 원인과 값을 남긴다 (화면에는 띄우지 않는다) */
const warn = (what: string, ...v: unknown[]) => console.warn(`테라리움: ${what}`, ...v.map((x) => (x instanceof Error ? `${x.name}: ${x.message}` : typeof x === 'string' ? x : JSON.stringify(x))));

const safe = (s: string) => s.replace(/[\\/:*?"<>|]+/g, '_').trim();

const pathOf = (url: string) => {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return url;
  }
};
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** 버전 글자 — 앞의 v 는 뗀다(프로그램은 meta.version 에 숫자만 두고 화면 · 파일 이름에 v 를 붙인다) */
export const cleanVersion = (v: string): string => v.trim().replace(/^v/i, '').trim();

/** 버전 — 프로그램처럼 사용자가 친다. 비우면 0.1 (프로그램 새 문서 · 툴바의 버전 칸과 같다, 저절로 올리지 않는다) */
export const DEFAULT_VERSION = '0.1';
export const versionOr = (v: string | null | undefined): string => cleanVersion(v ?? '') || DEFAULT_VERSION;

/** 파일 이름 — 프로그램과 같은 `제목_v버전.terr.html` */
export function linkFileName(title: string, version: string): string {
  return `${safe(title) || '테라리움'}_v${safe(versionOr(version))}.terr.html`;
}

/* ── 페이지마다 마지막으로 저장한 버전 — chrome.storage.local 의 exportVersions (다음에 그대로 채운다) ── */
type VersionMap = Record<string, string>;
async function versions(): Promise<VersionMap> {
  const r = await chrome.storage.local.get('exportVersions');
  return (r.exportVersions as VersionMap | undefined) ?? {};
}
export async function lastVersion(page: string): Promise<string | null> {
  return (await versions())[page] ?? null;
}
export async function recordVersion(page: string, v: string): Promise<void> {
  const map = await versions();
  map[page] = versionOr(v);
  await chrome.storage.local.set({ exportVersions: map });
}

/** 확장에만 있는 것(페이지 · 주소 · 그룹 자리 등)을 걷어 문서의 Annotation 으로 */
function toAnnotation(c: LinkComment, group?: string, author?: string): Annotation {
  const { page: _p, url: _u, pageTitle: _t, home: _h, ...rest } = c;
  const a = { ...rest } as Annotation & Record<string, unknown>;
  delete a.project;
  delete a.manual;
  delete a.group;
  // 저장되지 않은 그림 · 영상 자리(sha 없음)는 문서에 넣지 않는다 — 넣으면 묶을 블롭이 없어 저장이 막힌다
  if (a.shot && !isRef(a.shot)) delete a.shot;
  if (a.clips) a.clips = a.clips.filter(isRef);
  if (a.images) a.images = a.images.filter(isRef);
  if (a.clips && !a.clips.length) delete a.clips;
  if (a.images && !a.images.length) delete a.images;
  delete a.moved;
  // 답글(옮겨 넣은 Comment)의 그림 · 영상도 같은 규칙으로
  a.replies = (a.replies ?? []).map((r) => {
    const x = { ...r };
    if (x.shot && !isRef(x.shot)) delete x.shot;
    if (x.clips) x.clips = x.clips.filter(isRef);
    if (x.images) x.images = x.images.filter(isRef);
    if (x.clips && !x.clips.length) delete x.clips;
    if (x.images && !x.images.length) delete x.images;
    return x;
  });
  // Jira — 문서에는 이슈 키 · 주소 · 사이트 · 보낸 시각 · 상태만 (확장의 동기화 표시는 걷는다)
  if (c.jira) {
    const { key, url, site, sentAt, status } = c.jira;
    a.jira = { key, url, site, sentAt, ...(status ? { status } : {}) };
  }
  if (group) a.group = group;
  if (author && !a.author?.trim()) a.author = author;
  return { ...a, version: 1 };
}

/** 하위 그룹은 문서에 겹이 없으므로 "그룹 › 하위" 이름으로 편다 */
function flattenGroups(groups: LinkGroup[]): CommentGroup[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const nameOf = (g: LinkGroup): string => {
    const chain = [g.name];
    const seen = new Set([g.id]);
    for (let p = g.parent ? byId.get(g.parent) : undefined; p && !seen.has(p.id); p = p.parent ? byId.get(p.parent) : undefined) {
      seen.add(p.id);
      chain.unshift(p.name);
    }
    return chain.join(' › ');
  };
  const out: LinkGroup[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | undefined): void => {
    for (const g of groups) {
      const up = g.parent && byId.has(g.parent) ? g.parent : undefined;
      if (up !== parent || seen.has(g.id)) continue;
      seen.add(g.id);
      out.push(g);
      walk(g.id);
    }
  };
  walk(undefined);
  for (const g of groups) if (!seen.has(g.id)) out.push(g);
  return out.map((g) => ({ id: g.id, name: nameOf(g) }));
}

function siteScreen(id: string, url: string, title: string, annotations: Annotation[], at: string): Screen {
  return {
    id,
    title,
    notes: '',
    versions: [
      {
        v: 1,
        label: `URL · ${hostOf(url)}`,
        createdAt: annotations[0]?.createdAt ?? at,
        entry: url,
        source: { url, mode: 'site', at },
        viewport: { w: 1920, h: 1080, fit: 'contain' },
        files: {},
        external: [],
      },
    ],
    annotations,
  };
}

function touchAll(doc: MannaDoc): void {
  for (const s of doc.screens)
    for (const a of s.annotations) {
      touchParticipant(doc, a.author);
      for (const r of a.replies) touchParticipant(doc, r.author);
    }
}

const docTitle = (input: Pick<LinkInput, 'title' | 'page'>) => input.title.trim() || pathOf(input.page);

/** 저장할 파일 이름 — 문서를 만들기 전에(파일 고르기는 누른 순간에 해야 한다) */
export const fileNameFor = (input: Pick<LinkInput, 'title' | 'page' | 'version'>): string => linkFileName(docTitle(input), versionOr(input.version));

/** 링크 하나의 문서 — 순수 함수(저장소 · 크롬 없이 돈다) */
export function buildLinkDoc(input: LinkInput, at = new Date().toISOString()): MannaDoc {
  const version = versionOr(input.version);
  const author = input.author?.trim() || undefined;
  const title = docTitle(input);
  const doc = newDoc(title);
  doc.meta.version = version;

  const groups = flattenGroups(input.groups);
  if (groups.length) doc.meta.groups = groups;
  const known = new Set(groups.map((g) => g.id));
  // 그룹(group, 예전 home)이 없거나 `page:<페이지>`(그 페이지 자체) 거나 모르는 그룹이면 그룹 없음
  const groupOf = (c: LinkComment) => {
    const g = c.group ?? c.home;
    return g && !g.startsWith('page:') && known.has(g) ? g : undefined;
  };

  const screen = siteScreen('SCR-001', input.url || input.page, title, input.comments.map((c) => toAnnotation(c, groupOf(c), author)), at);
  // 본문이 빈 메모(새로 만든 "메모 1" 그대로)는 빈 노트 탭이 되므로 넣지 않는다
  const memos = input.memos.filter((m) => m.body.trim());
  if (memos.length) {
    const [first, ...more] = memos;
    screen.notes = first.body;
    if (first.title.trim()) screen.notesTitle = first.title.trim();
    if (more.length) screen.moreNotes = more.map((m, i) => ({ id: uid(), title: m.title.trim() || `노트 ${i + 2}`, body: m.body }));
  }
  doc.screens = [screen];
  touchAll(doc);
  doc.changelog.push({ version, date: at, author: author ?? '', note: '크롬 확장에서 내보냄' });
  return doc;
}

async function runtime(): Promise<Runtime> {
  const get = async (f: string) => {
    const r = await fetch(chrome.runtime.getURL(f));
    if (!r.ok) throw new Error(`${f} 가 확장 안에 없습니다 — npm run build:ext 로 다시 빌드합니다`);
    return r.text();
  };
  return { js: await get('manna-runtime.js'), css: await get('manna-runtime.css') };
}

/** 한 번에 읽는 바이트 — 3 의 배수(base64 조각을 이어 붙이면 통째로 한 것과 같다). 12MB → 글자 16M */
const READ = 3 * 4 * 1024 * 1024;
/** 이보다 크면 저장 크기를 남긴다 */
const BIG = 256 * 1024 * 1024;

/** 블롭 하나를 base64 조각들로 — 조각마다 바로 Blob 으로 넘겨 글이 쌓이지 않게(수백 MB 영상도 메모리에 한 번에 올리지 않는다) */
async function encodeParts(data: Blob, enc: BlobEnc): Promise<Blob[]> {
  if (enc === 'gz64') return toBase64Parts(await gzip(new Uint8Array(await data.arrayBuffer()))).map((p) => new Blob([p]));
  const out: Blob[] = [];
  for (let at = 0; at < data.size; at += READ) out.push(new Blob([toBase64(new Uint8Array(await data.slice(at, at + READ).arrayBuffer()))]));
  return out;
}

/** 저장소에 없는 · 읽지 못한 그림 · 영상 자리를 문서에서 뺀다 — 그 Comment 의 글 · 다른 그림은 그대로 */
function dropRefs(doc: MannaDoc, bad: Map<string, string>): number {
  let n = 0;
  /** where — Comment id, 답글이면 Comment id/답글 id */
  const drop = (m: Pick<Annotation, 'shot' | 'clips' | 'images'>, where: string) => {
    const gone = (kind: string, sha: string) => {
      n++;
      warn('저장 — 그림 · 영상 자리를 문서에서 뺌', `sha=${sha}`, `comment=${where}`, `kind=${kind}`, `cause=${bad.get(sha)}`);
    };
    if (m.shot && bad.has(m.shot.sha)) {
      gone('shot', m.shot.sha);
      delete m.shot;
    }
    if (m.clips) {
      m.clips = m.clips.filter((c) => !bad.has(c.sha) || (gone('clip', c.sha), false));
      if (!m.clips.length) delete m.clips;
    }
    if (m.images) {
      m.images = m.images.filter((i) => !bad.has(i.sha) || (gone('image', i.sha), false));
      if (!m.images.length) delete m.images;
    }
  };
  for (const s of doc.screens)
    for (const a of s.annotations) {
      drop(a, a.id);
      for (const r of a.replies) drop(r, `${a.id}/${r.id}`);
    }
  return n;
}

/** 문서가 쓰는 그림 · 영상을 담아 .terr.html 한 장(Blob)으로 — 없는 · 깨진 것은 그 자리만 빼고 저장한다 */
async function pack(doc: MannaDoc): Promise<{ blob: Blob; dropped: number }> {
  const blobs = new Map<string, BlobParts<Blob>>();
  const bad = new Map<string, string>();
  let media = 0;
  for (const sha of referencedShas(doc)) {
    try {
      const b = await getBlob(sha);
      if (!b) {
        bad.set(sha, '저장소에 없음');
        continue;
      }
      if (!(b.data instanceof Blob)) {
        bad.set(sha, `저장된 값이 Blob 이 아님(${typeof b.data})`);
        continue;
      }
      const enc = encFor(b.type);
      blobs.set(sha, { enc, data: await encodeParts(b.data, enc) });
      media += b.data.size;
    } catch (e) {
      bad.set(sha, `${(e as Error).name}: ${(e as Error).message}`);
    }
  }
  const dropped = bad.size ? dropRefs(doc, bad) : 0;
  if (media > BIG) warn('저장 — 그림 · 영상이 큼', `${(media / 1048576).toFixed(0)}MB`, `${blobs.size}개`);
  return { blob: new Blob(serializeMannaParts(doc, blobs, await runtime()), { type: 'text/html' }), dropped };
}

const count = (doc: MannaDoc) => doc.screens.reduce((n, s) => n + s.annotations.length, 0);

/** 지금 링크를 테라리움 파일 하나로 — 버전을 붙이고, 서명이 있으면 쓴 사람이 빈 Comment 에 넣는다 */
export async function exportLink(input: LinkInput): Promise<ExportResult> {
  const doc = buildLinkDoc(input);
  const { blob, dropped } = await pack(doc);
  return { file: linkFileName(doc.meta.title, doc.meta.version), blob, screens: doc.screens.length, comments: count(doc), dropped };
}

/* ── 예전 프로젝트 단위 내보내기 — 사이드 패널이 exportLink 로 옮겨 가면 지운다 ───────── */
