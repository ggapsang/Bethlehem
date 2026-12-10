/// <reference types="chrome" />
/* 보이는 차례 — 링크(페이지)마다 Comment id 차례. 번호는 바꾸지 않는다(단 차례 그대로). chrome.storage.local 'order'
 * 없는 id 는 단 차례대로 뒤에 붙고, 지워진 id 는 건너뛴다 */
const KEY = 'order';
type Store = Record<string, string[]>;
let chain: Promise<unknown> = Promise.resolve();

export async function orderOf(page: string): Promise<string[]> {
  const r = await chrome.storage.local.get(KEY);
  return ((r[KEY] as Store | undefined) ?? {})[page] ?? [];
}

/** ids 를 보이는 차례로 — 저장된 차례가 먼저, 나머지는 받은 차례대로 뒤에 */
export function sortBy(ids: string[], order: string[]): string[] {
  const at = new Map(order.map((id, i) => [id, i]));
  const tail = ids.length + order.length;
  return ids
    .map((id, i) => ({ id, k: at.get(id) ?? tail + i }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.id);
}

export function setOrder(page: string, ids: string[]): Promise<void> {
  const run = chain.then(async () => {
    const r = await chrome.storage.local.get(KEY);
    const all = { ...((r[KEY] as Store | undefined) ?? {}) };
    if (ids.length) all[page] = ids;
    else delete all[page];
    await chrome.storage.local.set({ [KEY]: all });
  });
  chain = run.catch(() => {});
  return run;
}
