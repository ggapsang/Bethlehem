/// <reference types="chrome" />
/* 접어 둔 것 — 사이트(origin)마다. Comment 카드 id 와 'memo'(메모 칸). chrome.storage.local 'folded'
 * 예전에는 링크(origin + pathname)마다 — 읽을 때 같은 사이트의 것을 합치고, 바꿀 때 사이트 열쇠 하나로 모은다 */
import { originOf, sameSite, siteValues } from './shared';

const KEY = 'folded';
type Store = Record<string, string[]>;
let chain: Promise<unknown> = Promise.resolve();

export async function foldedOf(key: string): Promise<Set<string>> {
  const r = await chrome.storage.local.get(KEY);
  return new Set(siteValues((r[KEY] as Store | undefined) ?? {}, key).flat());
}

/** 접기 · 펴기 — on 이 true 면 접는다. 차례로 쓴다 (패널 · 메모가 같은 칸을 쓴다) */
export function setFolded(key: string, ids: string[], on: boolean): Promise<void> {
  const run = chain.then(async () => {
    const site = originOf(key);
    const r = await chrome.storage.local.get(KEY);
    const all = { ...((r[KEY] as Store | undefined) ?? {}) };
    const set = new Set(siteValues(all, site).flat());
    for (const k of Object.keys(all)) if (sameSite(k, site)) delete all[k];
    for (const id of ids) on ? set.add(id) : set.delete(id);
    if (set.size) all[site] = [...set];
    await chrome.storage.local.set({ [KEY]: all });
  });
  chain = run.catch(() => {});
  return run;
}
