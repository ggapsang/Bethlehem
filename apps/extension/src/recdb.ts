/* 화면 공유 녹화의 조각 — 패널이 녹화하며 0.5초마다 넣고, 끝나면 service worker 가 모아 클립 하나로.
 * 패널을 닫아 녹화가 끊겨도 거기까지는 service worker 가 저장한다. 따로 둔 IndexedDB(본 저장소의 버전을 올리지 않는다) */
const NAME = 'terrarium-rec';
let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((ok, fail) => {
    const r = indexedDB.open(NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('chunks', { autoIncrement: true });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => {
      opening = null;
      fail(r.error);
    };
  });
  return opening;
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const t = (await open()).transaction('chunks', mode);
  const r = fn(t.objectStore('chunks'));
  return new Promise((ok, fail) => {
    t.oncomplete = () => ok(r ? r.result : undefined);
    t.onerror = t.onabort = () => fail(t.error);
  });
}

export const addChunk = (b: Blob) => tx('readwrite', (s) => void s.add(b)).then(() => {});
export const clearChunks = () => tx('readwrite', (s) => void s.clear()).then(() => {});
/** 넣은 차례대로 모두 꺼내고 비운다 */
export async function takeChunks(): Promise<Blob[]> {
  let all: Blob[] = [];
  await tx('readwrite', (s) => {
    const r = s.getAll();
    r.onsuccess = () => {
      all = r.result as Blob[];
      s.clear();
    };
  });
  return all;
}
