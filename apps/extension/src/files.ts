/* 링크마다 저장한 파일 — showSaveFilePicker 로 고른 FileSystemFileHandle 을 기억한다 (프로그램의 idb 'handles' 와 같은 생각).
 * 핸들은 structured clone 되므로 IndexedDB 에 그대로 둔다. 확장 DB(db.ts)와 따로 — 'terrarium-files'
 * 사이드 패널에서만 쓴다 (파일 고르기 · 쓰기 권한은 창이 있는 페이지만) */

export type FileHandle = {
  name: string;
  createWritable(): Promise<{ write(d: BlobPart): Promise<void>; close(): Promise<void> }>;
  queryPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>;
};
type Picker = (o: object) => Promise<FileHandle>;

const NAME = 'terrarium-files';
const STORE = 'handles';
let opening: Promise<IDBDatabase> | null = null;
/** 이 패널에서 고른 핸들 — IndexedDB 에 못 넣는 것(복제 안 되는 것)도 이 창에서는 다시 쓴다 */
const mem = new Map<string, FileHandle>();

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((ok, fail) => {
    const r = indexedDB.open(NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => {
      opening = null;
      fail(r.error);
    };
  });
  return opening;
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const s = (await open()).transaction(STORE, mode).objectStore(STORE);
  return new Promise((ok, fail) => {
    const r = fn(s);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}

export async function getHandle(page: string): Promise<FileHandle | null> {
  const hit = mem.get(page);
  if (hit) return hit;
  return ((await run('readonly', (s) => s.get(page)).catch(() => undefined)) as FileHandle | undefined) ?? null;
}

export async function setHandle(page: string, h: FileHandle): Promise<void> {
  mem.set(page, h);
  await run('readwrite', (s) => s.put(h, page)).catch(() => {});
}

export async function forgetHandle(page: string): Promise<void> {
  mem.delete(page);
  await run('readwrite', (s) => s.delete(page)).catch(() => {});
}

export const picker = (): Picker | undefined => (globalThis as unknown as { showSaveFilePicker?: Picker }).showSaveFilePicker;

/** 파일 고르기 — .terr.html 형식. 크롬이 두 점 확장자를 받지 않으면 .html 로 다시 */
export async function pickFile(pick: Picker, suggestedName: string): Promise<FileHandle> {
  const ask = (ext: string) => pick({ suggestedName, types: [{ description: '테라리움 문서', accept: { 'text/html': [ext] } }] });
  try {
    return await ask('.terr.html');
  } catch (e) {
    if ((e as Error).name === 'TypeError') return ask('.html');
    throw e;
  }
}

/** 쓰기 권한 — 없으면 묻는다(누른 순간에만 물을 수 있다) */
export async function writable(h: FileHandle): Promise<boolean> {
  const q = (await h.queryPermission?.({ mode: 'readwrite' }).catch(() => 'prompt' as const)) ?? 'granted';
  if (q === 'granted') return true;
  return ((await h.requestPermission?.({ mode: 'readwrite' }).catch(() => 'denied' as const)) ?? 'denied') === 'granted';
}

export async function writeFile(h: FileHandle, data: string): Promise<void> {
  const w = await h.createWritable();
  await w.write(data);
  await w.close();
}
