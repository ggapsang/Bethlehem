/* 녹화 조각 — 탭 녹화(offscreen)와 화면 공유 녹화(패널)가 녹화하며 0.5초마다 넣고, 끝나면 service worker 가 모아 클립 하나로.
 * 녹화하던 쪽이 닫혀도(패널을 닫음 · offscreen 이 죽음 · 확장 ↻ · 크롬이 꺼짐) 거기까지는 남아 다음에 저장된다.
 * 따로 둔 IndexedDB(본 저장소의 버전을 올리지 않는다).
 *
 *   chunks — 지금 녹화의 조각(넣은 차례)
 *   left   — 끝난 녹화 하나 = 한 줄 { blob, 녹화 정보 }. 클립으로 저장되면 지운다. 저장이 막히면 남아 다음에 다시 (녹화를 잃지 않는다) */
const NAME = 'terrarium-rec';
/** MediaRecorder 조각 간격 — 남은 조각 수로 길이를 어림한다 */
export const SLICE_MS = 500;

/** 끝난 녹화 — 어디서 · 언제 · 얼마나 */
export interface LeftMeta {
  url?: string;
  title?: string;
  tabId?: number;
  since?: number;
  ms?: number;
  w?: number;
  h?: number;
  /** 넣지 못한 조각 수 — 있으면 그 뒤가 재생되지 않을 수 있다 */
  fails?: number;
  /** 어떻게 끝났나 (tab · display · 남은 조각 …) — 기록용 */
  why: string;
}
export interface Left extends LeftMeta {
  blob: Blob;
  /** 조각 수 */
  n: number;
}

let opening: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  opening ??= new Promise((ok, fail) => {
    const r = indexedDB.open(NAME, 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks', { autoIncrement: true });
      if (!d.objectStoreNames.contains('left')) d.createObjectStore('left', { autoIncrement: true });
    };
    r.onsuccess = () => {
      const d = r.result;
      // 다른 곳(새 판)이 버전을 올리면 비켜 준다 — 다음에 다시 연다
      d.onversionchange = () => {
        d.close();
        opening = null;
      };
      ok(d);
    };
    r.onerror = () => {
      opening = null;
      fail(r.error);
    };
    r.onblocked = () => console.warn('테라리움: 녹화 조각 저장소 — 다른 곳이 옛 판을 열고 있어 기다린다');
  });
  return opening;
}
type Stores = { chunks: IDBObjectStore; left: IDBObjectStore };
async function tx<T>(mode: IDBTransactionMode, fn: (s: Stores) => IDBRequest<T> | void): Promise<T | undefined> {
  const t = (await open()).transaction(['chunks', 'left'], mode);
  const r = fn({ chunks: t.objectStore('chunks'), left: t.objectStore('left') });
  return new Promise((ok, fail) => {
    t.oncomplete = () => ok(r ? r.result : undefined);
    t.onerror = t.onabort = () => fail(t.error ?? new Error('녹화 조각 저장소 — 트랜잭션이 끝나지 않았다'));
  });
}

export const addChunk = (b: Blob) => tx('readwrite', (s) => void s.chunks.add(b)).then(() => {});
export const clearChunks = () => tx('readwrite', (s) => void s.chunks.clear()).then(() => {});
export const countChunks = () => tx('readonly', (s) => s.chunks.count()).then((n) => n ?? 0);

/** 지금 녹화의 조각을 끝난 녹화 한 줄로 옮긴다 — 한 트랜잭션: 옮겨지거나 그대로 남거나. 조각이 없으면 null */
export async function stashChunks(meta: LeftMeta): Promise<{ key: IDBValidKey; n: number; size: number } | null> {
  let out: { key: IDBValidKey; n: number; size: number } | null = null;
  await tx('readwrite', (s) => {
    const r = s.chunks.getAll();
    r.onsuccess = () => {
      const all = r.result as Blob[];
      if (!all.length) return;
      const blob = new Blob(all, { type: 'video/webm' });
      const row: Left = { ...meta, ms: meta.ms ?? all.length * SLICE_MS, blob, n: all.length };
      const p = s.left.add(row);
      p.onsuccess = () => (out = { key: p.result, n: all.length, size: blob.size });
      s.chunks.clear();
    };
  });
  return out;
}

/** 끝났지만 아직 클립으로 저장되지 않은 녹화 */
export async function leftovers(): Promise<{ key: IDBValidKey; rec: Left }[]> {
  let out: { key: IDBValidKey; rec: Left }[] = [];
  await tx('readonly', (s) => {
    const k = s.left.getAllKeys();
    const v = s.left.getAll();
    v.onsuccess = () => (out = (v.result as Left[]).map((rec, i) => ({ key: k.result[i], rec })));
  });
  return out;
}
export const dropLeft = (key: IDBValidKey) => tx('readwrite', (s) => void s.left.delete(key)).then(() => {});
