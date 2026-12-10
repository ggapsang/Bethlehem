/// <reference types="chrome" />
/* 접어 둔 것 — 링크(페이지)마다. Comment 카드 id 와 'memo'(메모 칸). chrome.storage.local 'folded' */
const KEY = 'folded';
type Store = Record<string, string[]>;
let chain: Promise<unknown> = Promise.resolve();

export async function foldedOf(page: string): Promise<Set<string>> {
  const r = await chrome.storage.local.get(KEY);
  return new Set(((r[KEY] as Store | undefined) ?? {})[page] ?? []);
}

/** 접기 · 펴기 — on 이 true 면 접는다. 차례로 쓴다 (패널 · 메모가 같은 칸을 쓴다) */
export function setFolded(page: string, ids: string[], on: boolean): Promise<void> {
  const run = chain.then(async () => {
    const r = await chrome.storage.local.get(KEY);
    const all = { ...((r[KEY] as Store | undefined) ?? {}) };
    const set = new Set(all[page] ?? []);
    for (const id of ids) on ? set.add(id) : set.delete(id);
    if (set.size) all[page] = [...set];
    else delete all[page];
    await chrome.storage.local.set({ [KEY]: all });
  });
  chain = run.catch(() => {});
  return run;
}
