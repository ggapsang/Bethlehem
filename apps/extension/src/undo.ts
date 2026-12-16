/// <reference types="chrome" />
/* 되돌리기 — service worker 쪽. 패널의 Ctrl+Z(⌘Z)가 부른다
 *   Comment 지우기 · 완료 바꾸기(패널 · 페이지 창 어디서 했든) · 답글로 넣기를 최근 20개까지 쌓는다 — chrome.storage.session 'undo'
 *   (service worker 가 잠들었다 깨도 남는다. 브라우저를 닫으면 사라진다)
 *   지운 Comment 는 통째로(id · 단 시각 = 번호 · 그룹 · Jira 이슈 · 답글 · 기록 · 그림 · 클립 — 그림 · 영상 blob 은 지우지 않으므로 그대로 이어진다)
 *   와 끌어 놓은 차례(order.ts layout)의 자리를 둔다. 되돌리면 같은 것을 다시 넣고, 그 사이 차례가 다시 쓰여 빠졌으면 같은 자리에 끼운다
 *   완료는 바꾸기 전 상태를 둔다 — 되돌리기는 보통 완료 바꾸기와 같은 길(기록 · Jira 상태 전환)로 */
import { getComment, putComment } from './db';
import type { Item } from './order';
import { sameSite, type ExtComment } from './shared';

const KEY = 'undo';
const MAX = 20;

/** 끌어 놓은 차례 안의 자리 — 저장 열쇠(사이트 · 예전 링크) · 담는 곳('' = 맨 위, 그룹 id) · 앞뒤 것 · 몇째 */
interface Spot {
  key: string;
  box: string;
  i: number;
  prev?: Item;
  next?: Item;
}
type Entry = { k: 'remove'; c: ExtComment; spot?: Spot } | { k: 'done'; id: string; page: string; on: boolean } | { k: 'move'; id: string; page: string };
/** 되돌린 것 — 패널이 한 줄로 알린다 */
export type Undone = { k: 'remove' | 'done' | 'move' };

let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}
const stack = async (): Promise<Entry[]> => ((await chrome.storage.session.get(KEY))[KEY] as Entry[] | undefined) ?? [];
const setStack = (list: Entry[]) => chrome.storage.session.set({ [KEY]: list.slice(-MAX) });
const push = (e: Entry) => serial(async () => setStack([...(await stack()), e]));

type Layout = Record<string, Item[]>;
const layouts = async (): Promise<Record<string, Layout>> => ((await chrome.storage.local.get('layout')).layout as Record<string, Layout> | undefined) ?? {};
const isCard = (id: string) => (x: Item) => x.k === 'c' && x.id === id;

/** 지우기 전에 — Comment 통째와 차례 안의 자리 */
export async function recordRemove(c: ExtComment): Promise<void> {
  let spot: Spot | undefined;
  for (const [key, lay] of Object.entries(await layouts())) {
    if (!sameSite(key, c.page)) continue;
    for (const [box, items] of Object.entries(lay)) {
      const i = items.findIndex(isCard(c.id));
      if (i >= 0) spot ??= { key, box, i, ...(items[i - 1] ? { prev: items[i - 1] } : {}), ...(items[i + 1] ? { next: items[i + 1] } : {}) };
    }
  }
  await push({ k: 'remove', c, ...(spot ? { spot } : {}) });
}

/** 완료를 바꾼 뒤에 — 바꾸기 전 상태 */
export const recordDone = (c: ExtComment) => push({ k: 'done', id: c.id, page: c.page, on: !!c.done });
/** 답글로 넣은 뒤에 — 옮긴 Comment (어디에 넣었는지는 그 Comment 의 moved 에 있다) */
export const recordMove = (c: ExtComment) => push({ k: 'move', id: c.id, page: c.page });

const pageOf = (e: Entry) => (e.k === 'remove' ? e.c.page : e.page);

/** 그 사이트의 마지막 것 하나를 되돌린다 — 없으면 null. 되돌릴 수 없게 된 것(Comment 가 이미 있다 · 없다)은 걷고 그 앞의 것을.
 *  쌓인 것은 되돌리기가 된 뒤에야 뺀다 — 저장이 막혀(예외) 되돌리지 못하면 그대로 남아 다시 누르면 다시 한다 */
export function undo(site: string, deps: { setDone: (id: string, on: boolean) => Promise<unknown>; unmove: (id: string) => Promise<'ok' | 'gone'>; changed: (page: string) => void }): Promise<Undone | null> {
  return serial(async () => {
    const list = await stack();
    const before = list.length;
    try {
      for (let i = list.length - 1; i >= 0; i--) {
        const e = list[i]!;
        if (!sameSite(pageOf(e), site)) continue;
        if (e.k === 'remove') {
          if (await getComment(e.c.id)) {
            list.splice(i, 1);
            continue;
          }
          await putComment(e.c);
          list.splice(i, 1);
          // 차례 자리는 덤 — 끼우지 못해도 Comment 는 돌아왔다(맨 뒤에 보인다)
          if (e.spot) await putBack(e.c.id, e.c.page, e.spot).catch((x: Error) => console.warn('테라리움: 되돌린 Comment 를 끌어 놓은 자리에 끼우지 못했다 — 맨 뒤에 둔다', { id: e.c.id, spot: e.spot, error: x?.message ?? x }));
          deps.changed(e.c.page);
          return { k: 'remove' };
        }
        if (e.k === 'move') {
          // 이미 돌아왔다(옮긴 표시가 없다) · 없다 — 걷고 그 앞의 것을
          if ((await deps.unmove(e.id)) === 'gone') {
            list.splice(i, 1);
            continue;
          }
          list.splice(i, 1);
          deps.changed(e.page);
          return { k: 'move' };
        }
        const c = await getComment(e.id);
        if (!c || !!c.done === e.on) {
          list.splice(i, 1);
          continue;
        }
        const r = await deps.setDone(e.id, e.on);
        if (r && typeof r === 'object' && 'error' in r) throw new Error(String((r as { error: unknown }).error));
        list.splice(i, 1);
        return { k: 'done' };
      }
      return null;
    } catch (x) {
      console.warn('테라리움: 되돌리지 못했다 — 되돌릴 것은 그대로 남긴다', { site, error: (x as Error)?.message ?? x });
      throw x;
    } finally {
      if (list.length !== before) await setStack(list);
    }
  });
}

/** 차례가 그 사이 다시 쓰여(끌어 놓기) 빠졌으면 같은 자리에 — 뒤의 것 앞, 없으면 앞의 것 뒤, 없으면 몇째 */
async function putBack(id: string, page: string, spot: Spot): Promise<void> {
  const all = await layouts();
  const has = Object.entries(all).some(([k, lay]) => sameSite(k, page) && Object.values(lay).some((items) => items.some(isCard(id))));
  if (has || !all[spot.key]?.[spot.box]) return;
  const items = [...all[spot.key]![spot.box]!];
  const at = (x?: Item) => (x ? items.findIndex((y) => y.k === x.k && y.id === x.id) : -1);
  const n = at(spot.next);
  const p = at(spot.prev);
  items.splice(n >= 0 ? n : p >= 0 ? p + 1 : Math.min(spot.i, items.length), 0, { k: 'c', id });
  await chrome.storage.local.set({ layout: { ...all, [spot.key]: { ...all[spot.key], [spot.box]: items } } });
}
