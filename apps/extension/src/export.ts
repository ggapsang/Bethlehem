/* 프로젝트 하나 → 테라리움 문서 한 장 (.terr.html)
 * 프로그램이 만드는 URL 화면과 같은 모양 — 페이지마다 화면 하나(source.mode 'site'), Comment · 달 때 찍은 화면 · 클립 · 자유 노트(화면 노트).
 * 받는 사람은 확장 없이 크롬으로 열어 캡처 모음으로 본다. 런타임은 프로그램과 같은 것(빌드 때 out/manna 에서 복사) */
import { encFor, encodeBlob, newDoc, referencedShas, serializeManna, touchParticipant, type Annotation, type BlobStore, type Screen } from '@core';
import { allNotes, commentsIn, getBlob } from './db';
import { classify, pageKey, settings, type ExtComment, type Note, type Project } from './shared';

interface PageGroup {
  url: string;
  title?: string;
  comments: ExtComment[];
  note?: Note;
}

const pathOf = (url: string) => {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return url;
  }
};

/** 확장에만 있는 것(페이지 · 프로젝트)을 걷어 문서의 Annotation 으로 */
function toAnnotation(c: ExtComment): Annotation {
  const { page: _p, url: _u, pageTitle: _t, project: _j, manual: _m, ...a } = c;
  return { ...a, version: 1 };
}

/** 이 프로젝트의 페이지들 — Comment 가 있는 페이지 + 노트만 있는 페이지(주소 규칙으로 이 프로젝트에 드는 것) */
export async function pagesOf(p: Project): Promise<PageGroup[]> {
  const { projects } = await settings();
  const map = new Map<string, PageGroup>();
  for (const c of await commentsIn(p.id)) {
    const g = map.get(c.page) ?? { url: c.url, comments: [] };
    g.title ??= c.pageTitle;
    g.comments.push(c);
    map.set(c.page, g);
  }
  for (const n of await allNotes()) {
    const g = map.get(n.page);
    if (g) g.note = n;
    else if (classify(n.url, projects)?.id === p.id) map.set(n.page, { url: n.url, title: n.pageTitle, comments: [], note: n });
  }
  return [...map.values()];
}

async function runtime(): Promise<{ js: string; css: string }> {
  const get = async (f: string) => {
    const r = await fetch(chrome.runtime.getURL(f));
    if (!r.ok) throw new Error(`${f} 가 확장 안에 없습니다 — npm run build:ext 로 다시 빌드합니다`);
    return r.text();
  };
  return { js: await get('manna-runtime.js'), css: await get('manna-runtime.css') };
}

export async function exportProject(p: Project): Promise<{ file: string; html: string; screens: number; comments: number }> {
  const pages = await pagesOf(p);
  const { user } = await settings();
  const doc = newDoc(p.name);
  doc.meta.project = p.name;
  const t = new Date().toISOString();
  doc.screens = pages.map((g, i): Screen => {
    const url = g.comments[0]?.url ?? g.url;
    return {
      id: `SCR-${String(i + 1).padStart(3, '0')}`,
      title: g.title || g.note?.pageTitle || pathOf(pageKey(url)),
      notes: g.note?.body ?? '',
      versions: [
        {
          v: 1,
          label: `URL · ${new URL(url).host}`,
          createdAt: g.comments[0]?.createdAt ?? t,
          entry: url,
          source: { url, mode: 'site', at: t },
          viewport: { w: 1920, h: 1080, fit: 'contain' },
          files: {},
          external: [],
        },
      ],
      annotations: g.comments.map(toAnnotation),
    };
  });
  for (const s of doc.screens) for (const a of s.annotations) {
    touchParticipant(doc, a.author);
    for (const r of a.replies) touchParticipant(doc, r.author);
  }
  doc.changelog.push({ version: doc.meta.version, date: t, author: user || '', note: '크롬 확장에서 내보냄' });

  const blobs: BlobStore = new Map();
  for (const sha of referencedShas(doc)) {
    const b = await getBlob(sha);
    if (!b) throw new Error(`저장된 그림 · 영상 하나를 찾지 못했습니다 (${sha.slice(0, 8)})`);
    blobs.set(sha, await encodeBlob(new Uint8Array(await b.data.arrayBuffer()), encFor(b.type)));
  }
  const html = serializeManna(doc, blobs, await runtime());
  const file = `${p.name.replace(/[\\/:*?"<>|]+/g, '_').trim() || '테라리움'}.terr.html`;
  return { file, html, screens: doc.screens.length, comments: doc.screens.reduce((n, s) => n + s.annotations.length, 0) };
}
