/* 지금 링크(페이지 하나) → 테라리움 문서 한 장 (.terr.html)
 * 프로그램이 만드는 URL 화면과 같은 모양 — 화면 하나(source.mode 'site'), Comment · 달 때 찍은 화면 · 클립 · 메모(화면 노트).
 * 그룹은 문서의 Comment 그룹(meta.groups)으로, 버전은 문서 버전(meta.version)으로 들어간다. 파일 이름은 프로그램처럼 `이름_v버전.terr.html`.
 * 받는 사람은 확장 없이 크롬으로 열어 캡처 모음으로 본다. 런타임은 프로그램과 같은 것(빌드 때 out/manna 에서 복사) */
import {
  encFor,
  encodeBlob,
  newDoc,
  referencedShas,
  serializeManna,
  touchParticipant,
  uid,
  type Annotation,
  type BlobStore,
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
  html: string;
  screens: number;
  comments: number;
}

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
  const memos = input.memos.filter((m) => m.title.trim() || m.body.trim());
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

/** 문서가 쓰는 그림 · 영상을 담아 .terr.html 글로 */
async function pack(doc: MannaDoc): Promise<string> {
  const blobs: BlobStore = new Map();
  for (const sha of referencedShas(doc)) {
    const b = await getBlob(sha);
    if (!b) throw new Error(`저장된 그림 · 영상 하나를 찾지 못했습니다 (${sha.slice(0, 8)})`);
    blobs.set(sha, await encodeBlob(new Uint8Array(await b.data.arrayBuffer()), encFor(b.type)));
  }
  return serializeManna(doc, blobs, await runtime());
}

const count = (doc: MannaDoc) => doc.screens.reduce((n, s) => n + s.annotations.length, 0);

/** 지금 링크를 테라리움 파일 하나로 — 버전을 붙이고, 서명이 있으면 쓴 사람이 빈 Comment 에 넣는다 */
export async function exportLink(input: LinkInput): Promise<ExportResult> {
  const doc = buildLinkDoc(input);
  const html = await pack(doc);
  return { file: linkFileName(doc.meta.title, doc.meta.version), html, screens: doc.screens.length, comments: count(doc) };
}

/* ── 예전 프로젝트 단위 내보내기 — 사이드 패널이 exportLink 로 옮겨 가면 지운다 ───────── */
