/* 확장 저장소 — 확장 출처의 IndexedDB. Comment JSON 과 그림 · 영상(내용 해시로 한 번만) */
import type { ExtComment } from './shared';

const NAME = 'terrarium';
let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((ok, fail) => {
    const r = indexedDB.open(NAME, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      const c = db.createObjectStore('comments', { keyPath: 'id' });
      c.createIndex('page', 'page');
      c.createIndex('project', 'project');
      db.createObjectStore('blobs', { keyPath: 'sha' });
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

async function store(name: 'comments' | 'blobs', mode: IDBTransactionMode): Promise<IDBObjectStore> {
  return (await open()).transaction(name, mode).objectStore(name);
}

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
  return (list as ExtComment[]).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
