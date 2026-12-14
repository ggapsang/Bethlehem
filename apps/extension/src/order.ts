/// <reference types="chrome" />
import { siteValues } from './shared';

/* 보이는 차례 — 사이트마다(예전 링크 열쇠도 그 사이트로 합쳐 읽는다) Comment id 차례. 번호는 바꾸지 않는다(단 차례 그대로). chrome.storage.local 'order'
 * 없는 id 는 단 차례대로 뒤에 붙고, 지워진 id 는 건너뛴다 */
const KEY = 'order';
type Store = Record<string, string[]>;
let chain: Promise<unknown> = Promise.resolve();

export async function orderOf(key: string): Promise<string[]> {
  const r = await chrome.storage.local.get(KEY);
  return siteValues((r[KEY] as Store | undefined) ?? {}, key).flat();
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

/* ── 섞인 차례 — 사이트마다(사이트 열쇠에 쓴다. 예전 링크 열쇠의 차례는 그 뒤에 합쳐 읽는다), 담는 곳(맨 위 '' · 그룹 id)마다 Comment 카드와 안의 그룹을 한 줄 차례로.
 *    chrome.storage.local 'layout'. 저장된 차례가 없으면 그룹 먼저 · 카드 다음(예전 차례 그대로) */
export type Item = { k: 'c' | 'g'; id: string };
type Layout = Record<string, Item[]>;
const LKEY = 'layout';
export const sameItem = (a: Item, b: Item) => a.k === b.k && a.id === b.id;

export async function layoutOf(key: string): Promise<Layout> {
  const r = await chrome.storage.local.get(LKEY);
  const out: Layout = {};
  for (const lay of siteValues((r[LKEY] as Record<string, Layout> | undefined) ?? {}, key)) for (const [k, items] of Object.entries(lay)) out[k] = [...(out[k] ?? []), ...items];
  return out;
}

/** 저장된 차례에서 지금 있는 것만, 빠진 것은 members 차례대로 뒤에 */
export function arrange(saved: Item[] | undefined, members: Item[]): Item[] {
  const has = (x: Item) => members.some((m) => sameItem(m, x));
  const out: Item[] = [];
  for (const x of saved ?? []) if (has(x) && !out.some((o) => sameItem(o, x))) out.push({ k: x.k, id: x.id });
  for (const m of members) if (!out.some((o) => sameItem(o, m))) out.push(m);
  return out;
}

export function setLayout(page: string, lay: Layout): Promise<void> {
  const run = chain.then(async () => {
    const r = await chrome.storage.local.get(LKEY);
    const all = { ...((r[LKEY] as Record<string, Layout> | undefined) ?? {}) };
    all[page] = lay;
    await chrome.storage.local.set({ [LKEY]: all });
  });
  chain = run.catch(() => {});
  return run;
}
