/* 확장 저장소 — 확장 출처의 IndexedDB. Comment · 예전 자유 노트 JSON 과 그림 · 영상(내용 해시로 한 번만)
 * service worker 와 사이드 패널이 같이 연다 (같은 출처) */
import type { ExtComment, Note } from './shared';

const NAME = 'terrarium';
let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((ok, fail) => {
    const r = indexedDB.open(NAME, 3);
    r.onupgradeneeded = (e) => {
      const db = r.result;
      if (e.oldVersion < 1) {
        const c = db.createObjectStore('comments', { keyPath: 'id' });
        c.createIndex('page', 'page');
        db.createObjectStore('blobs', { keyPath: 'sha' });
      }
      if (e.oldVersion < 2) db.createObjectStore('notes', { keyPath: 'page' });
      // 3 — 프로젝트를 걷는다. Comment 는 페이지(링크)별로 보이고, 그룹은 링크 안에서 다시 만든다
      if (e.oldVersion >= 1 && e.oldVersion < 3) {
        const c = r.transaction!.objectStore('comments');
        if (c.indexNames.contains('project')) c.deleteIndex('project');
        c.openCursor().onsuccess = (ev) => {
          const cur = (ev.target as IDBRequest<IDBCursorWithValue | null>).result;
          if (!cur) return;
          const { project: _p, manual: _m, home: _h, ...rest } = cur.value as Record<string, unknown>;
          cur.update(rest);
          cur.continue();
        };
      }
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => {
      opening = null;
      fail(r.error);
    };
  });
  return opening;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, fail) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}

type StoreName = 'comments' | 'blobs' | 'notes';
async function store(name: StoreName, mode: IDBTransactionMode): Promise<IDBObjectStore> {
  return (await open()).transaction(name, mode).objectStore(name);
}
const byTime = (a: ExtComment, b: ExtComment) => a.createdAt.localeCompare(b.createdAt);

export async function putComment(c: ExtComment): Promise<void> {
  await req((await store('comments', 'readwrite')).put(c));
}
export async function getComment(id: string): Promise<ExtComment | undefined> {
  return req((await store('comments', 'readonly')).get(id));
}
export async function deleteComment(id: string): Promise<void> {
  await req((await store('comments', 'readwrite')).delete(id));
}
/** 그 페이지의 Comment — 단 차례대로 (번호 = 차례) */
export async function commentsOf(page: string): Promise<ExtComment[]> {
  const list = await req((await store('comments', 'readonly')).index('page').getAll(page));
  return (list as ExtComment[]).sort(byTime);
}
export async function allComments(): Promise<ExtComment[]> {
  return ((await req((await store('comments', 'readonly')).getAll())) as ExtComment[]).sort(byTime);
}

export async function putNote(n: Note): Promise<void> {
  const s = await store('notes', 'readwrite');
  // 비우면 지운다 — 빈 노트가 내보낸 문서에 화면을 만들지 않게
  if (n.body.trim()) await req(s.put(n));
  else await req(s.delete(n.page));
}
export async function getNote(page: string): Promise<Note | undefined> {
  return req((await store('notes', 'readonly')).get(page));
}
export async function allNotes(): Promise<Note[]> {
  return (await req((await store('notes', 'readonly')).getAll())) as Note[];
}

export interface StoredBlob {
  sha: string;
  type: string;
  data: Blob;
}
export async function putBlob(b: StoredBlob): Promise<void> {
  const s = await store('blobs', 'readwrite');
  if (!(await req(s.getKey(b.sha)))) await req((await store('blobs', 'readwrite')).put(b));
}
export async function getBlob(sha: string): Promise<StoredBlob | undefined> {
  return req((await store('blobs', 'readonly')).get(sha));
}
