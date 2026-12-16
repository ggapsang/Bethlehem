/* 확장 저장소 — 확장 출처의 IndexedDB. Comment · 예전 자유 노트 JSON 과 그림 · 영상(내용 해시로 한 번만)
 * service worker 와 사이드 패널이 같이 연다 (같은 출처) */
import { sameSite, type ExtComment, type Note } from './shared';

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
      // 3 — 예전 Comment 의 project · manual 칸은 그대로 둔다(지우지 않는다). 내보낼 때 걷는다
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
/** 답글로 옮긴 Comment(moved) — 저장소에는 남지만(번호 자리 · 되돌리기) 목록 · 마커 · 동기화 · 내보내기에는 없다 */
const live = (c: ExtComment) => !c.moved;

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
  return (list as ExtComment[]).filter(live).sort(byTime);
}
/** 그 사이트(origin)의 Comment 모두 — 어느 링크에 달았든. 단 차례대로 (번호 = 차례) */
export async function commentsOfSite(origin: string): Promise<ExtComment[]> {
  return (await allComments()).filter((c) => sameSite(c.page, origin));
}
export async function allComments(): Promise<ExtComment[]> {
  return (await everything()).filter(live);
}
/** 번호 — 그 사이트의 단 차례. 답글로 옮긴 Comment 도 제 자리를 지킨다(그 번호를 다른 Comment 가 이어받지 않는다) */
export async function numbersOfSite(origin: string): Promise<Map<string, number>> {
  const all = (await everything()).filter((c) => sameSite(c.page, origin));
  return new Map(all.map((c, i) => [c.id, i + 1]));
}
async function everything(): Promise<ExtComment[]> {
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
