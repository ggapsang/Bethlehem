/// <reference types="chrome" />
/* 테라리움 확장 — service worker
 * 사이트 켜기/끄기 · 화면 찍기(captureVisibleTab) · 저장(IndexedDB) · 단축키 · 배지 · 녹화(tabCapture → offscreen, 막히면 패널의 화면 공유) */
import type { Clip } from '@core';
import { MAX_W } from '@manna/stage/record';
import { handleStoreImage, MAX_IMAGE_BYTES, sameImages } from './attach';
import { addReply, asError, baseForSite, checkMap, hooks as jiraHooks, meta, moveToReply, openGroupIssue, openIssue, projects, pushDone, pushEdit, sendComment, sendGroup, sentComments, sync as jiraSync, unmoveReply } from './jira';
import { initSiteMenu } from './menu';
import { clearChunks, countChunks, dropLeft, leftovers, SLICE_MS, stashChunks, type LeftMeta } from './recdb';
import { allComments, commentsOf, commentsOfSite, deleteComment, getBlob, getComment, getNote, numbersOfSite, putBlob, putComment } from './db';
import { isRef, originOf, pageKey, sameSite, settings, sha256, subtree, type Draft, type ExtComment, type Group, type RecDisplay, type RecState, type ToContent, type ToOffscreen, type ToWorker } from './shared';
import { recordDone, recordMove, recordRemove, undo } from './undo';
import { errText, logged, quiet, warn } from './log';
import { sha256Blob } from './sha-stream';

const SCRIPT_ID = 'terrarium-sites';
/** 녹화 입력 표시(trace.js) — 켠 사이트의 모든 프레임에 document_start 로: 페이지 스크립트보다 먼저 들어야
 *  사이트가 window 캡처 단계에서 이벤트를 멈춰도(stopImmediatePropagation) 영상에 보인다. 녹화 중이 아니면 듣기만 한다 */
const TRACE_ID = 'terrarium-trace';

/* ── 켠 사이트 ─────────────────────────────────────────────────────── */
async function sites(): Promise<string[]> {
  return (await settings()).sites;
}

/** 켠 사이트에 다시 왔을 때 content script 가 저절로 들어가게 — 권한이 있는 사이트만.
 *  한 번에 하나씩 — 켜기와 permissions.onAdded 가 같이 부르면 둘 다 '없음' 을 보고 둘 다 등록해
 *  "Duplicate script ID" 로 깨졌다(아이콘 · 메뉴로 새 사이트를 켤 때마다). 차례로 돌리면 마지막 상태가 남는다 */
let queue: Promise<unknown> = Promise.resolve();
/** 차례로 — 사이트 목록 · 그룹 고치기 · 스크립트 등록이 겹치지 않게 (겹치면 목록이 서로를 덮어쓴다).
 *  실패는 부른 쪽(run)이 받는다 — 줄(queue)만 다음 차례로 넘어간다 */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}
const syncScripts = (): Promise<void> => serial(syncNow);
const granted = (origin: string) => chrome.permissions.contains({ origins: [`${origin}/*`] }).catch(logged('사이트 권한 읽기', false, origin));
/** 등록을 고친다 — 먼저 새 것으로 바꾸거나 넣고, 바꾼 뒤에만 지운다. 넣기가 막히면 앞의 등록이 그대로 남는다(어느 사이트도 스크립트가 없어지지 않게).
 *  크롬이 다시 불러오기 · 업데이트 때 persistAcrossSessions 스크립트를 저 혼자 되살리거나 지운다 — 방금 본 목록과 실제가 다를 수 있다.
 *  그래서 '없음'(Nonexistent)이면 넣기로, '있음'(Duplicate)이면 바꾸기로 한 번 더 */
async function syncNow(): Promise<void> {
  const patterns: string[] = [];
  try {
    for (const o of await sites()) if (await granted(o)) patterns.push(`${o}/*`);
    if (!patterns.length) return await unregister();
    await upsert({ id: SCRIPT_ID, matches: patterns, js: ['content.js'], runAt: 'document_idle', persistAcrossSessions: true });
    await upsert({ id: TRACE_ID, matches: patterns, js: ['trace.js'], runAt: 'document_start', allFrames: true, persistAcrossSessions: true });
  } catch (e) {
    const kept = (await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID, TRACE_ID] }).catch(logged('등록 읽기', []))).map((x) => ({ id: x.id, matches: x.matches ?? [] }));
    warn('사이트 스크립트 등록 — 고치지 못해 앞의 등록을 그대로 둔다', { patterns, kept, err: errText(e) });
    throw e;
  }
}
/** 하나 넣거나 바꾼다 — 있으면 바꾸기, 없으면 넣기. 크롬이 그 사이 되살리거나 지웠으면 반대로 한 번 더 */
async function upsert(def: chrome.scripting.RegisteredContentScript): Promise<void> {
  const update = () => chrome.scripting.updateContentScripts([def]);
  const register = () => chrome.scripting.registerContentScripts([def]);
  if ((await chrome.scripting.getRegisteredContentScripts({ ids: [def.id] })).length) {
    try {
      await update();
    } catch (e) {
      if (!/Nonexistent script ID|does not exist/i.test(errText(e))) throw e;
      await register();
    }
  } else {
    try {
      await register();
    } catch (e) {
      if (!/Duplicate script ID/.test(errText(e))) throw e;
      await update();
    }
  }
}
async function unregister(): Promise<void> {
  // 먼저 목록을 보지 않는다 — 본 뒤 지우기 사이에 크롬이 지울 수 있다(Nonexistent script ID). 하나씩 — 하나가 없어도 다른 것은 지운다
  for (const id of [SCRIPT_ID, TRACE_ID]) {
    try {
      await chrome.scripting.unregisterContentScripts({ ids: [id] });
    } catch (e) {
      if (!/Nonexistent script ID|does not exist/i.test(errText(e))) throw e;
    }
  }
}
/** 이벤트에서 부르는 등록 — 실패해도 확장 오류 목록에 '잡히지 않은 promise' 로 남기지 않는다 */
const syncQuiet = () => syncScripts().catch(() => {}); // syncNow 가 원인 · 값을 남겼다

/** 탭이 다 열릴 때까지 — 여는 중이면 등록된 스크립트(document_idle)와 넣는 스크립트가 둘 다 돌아 뒤의 것이 앞의 것(켠 피커)을 거둔다 */
async function loaded(tabId: number, ms = 10000): Promise<{ tab: chrome.tabs.Tab | null; waited: boolean }> {
  const tab = await chrome.tabs.get(tabId).catch(quiet('탭 읽기', tabId));
  if (!tab || tab.status === 'complete') return { tab, waited: false };
  return new Promise((ok) => {
    const done = (t: chrome.tabs.Tab | null) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUp);
      chrome.tabs.onRemoved.removeListener(onGone);
      ok({ tab: t, waited: true });
    };
    const onUp = (id: number, info: { status?: string }, t: chrome.tabs.Tab) => id === tabId && info.status === 'complete' && done(t);
    const onGone = (id: number) => id === tabId && done(null);
    const timer = setTimeout(() => {
      warn('탭이 다 열리기를 기다리다 넘어간다', { tabId, url: tab.url, ms });
      done(tab);
    }, ms);
    chrome.tabs.onUpdated.addListener(onUp);
    chrome.tabs.onRemoved.addListener(onGone);
  });
}
const alive = (tabId: number) => chrome.tabs.sendMessage(tabId, { t: 'state' } satisfies ToContent, { frameId: 0 }).catch(quiet('content script 상태', tabId));

/** 그 탭에 content script — 살아 있으면 그대로(새로 넣으면 앞의 것을 거두므로 그 탭에서 켠 피커 · 열린 창이 사라진다).
 *  확장을 다시 불러온 뒤의 옛 것은 답하지 않으므로 새로 들어간다. 같은 탭에 동시에 둘이 넣지 않는다.
 *  넣지 못하면(웹 스토어 · PDF · 오류 페이지 · 권한 없음) 원인을 남기고 false */
const injecting = new Map<number, Promise<boolean>>();
function inject(tabId: number): Promise<boolean> {
  let p = injecting.get(tabId);
  if (!p) {
    p = injectNow(tabId).finally(() => injecting.delete(tabId));
    injecting.set(tabId, p);
  }
  return p;
}
async function injectNow(tabId: number): Promise<boolean> {
  const { tab, waited } = await loaded(tabId);
  if (!tab) return false;
  if (await alive(tabId)) return true;
  // 막 다 열린 켠 사이트 — 등록된 스크립트가 onload 바로 뒤에 들어온다. 조금 기다려 본다
  if (waited && (await sites()).includes(originOf(tab.url ?? ''))) {
    for (let i = 0; i < 4; i++) {
      await new Promise((ok) => setTimeout(ok, 150));
      if (await alive(tabId)) return true;
    }
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content.js'] });
    return true;
  } catch (e) {
    warn('페이지에 넣지 못했다', { tabId, url: tab.url, err: errText(e) });
    return false;
  }
}

const toTab = (tabId: number, m: ToContent) => chrome.tabs.sendMessage(tabId, m, { frameId: 0 }).catch(quiet(`탭에 보내기 ${m.t}`, tabId));

/** 그 사이트(origin)의 열린 탭 */
async function tabsOf(origin: string): Promise<number[]> {
  const all = await chrome.tabs.query({}).catch(logged('탭 목록 읽기', [] as chrome.tabs.Tab[]));
  return all.filter((t) => t.id != null && originOf(t.url ?? '') === origin).map((t) => t.id!);
}

/** 사이트를 켠다 — 그 사이트의 열린 탭 모두에 마커를. tabId(누른 탭)에 넣지 못했고 사이트 권한도 없으면 켜지 않는다(목록에 넣으면 켠 것처럼 보이지만 아무것도 돌지 않는다) */
export async function enableSite(origin: string, tabId?: number): Promise<boolean> {
  if (tabId != null && !(await inject(tabId)) && !(await granted(origin))) {
    warn('켜지 않았다 — 페이지에 넣지 못했고 사이트 권한도 없다', { origin, tabId });
    return false;
  }
  await serial(async () => {
    const all = await sites();
    if (!all.includes(origin)) await chrome.storage.local.set({ sites: [...all, origin] });
  });
  // 등록이 막혀도 켠 것은 그대로 — 지금 열린 탭에는 아래에서 넣는다. 다음 등록(권한 · 시작) 때 다시
  await syncScripts().catch(() => {}); // syncNow 가 원인 · 값을 남겼다
  const others = (await tabsOf(origin)).filter((id) => id !== tabId);
  if (others.length) {
    if (await granted(origin)) {
      const ok = await Promise.all(others.map(inject));
      if (ok.includes(false)) warn('같은 사이트의 다른 탭 일부에 넣지 못했다', { origin, tabs: others, ok });
    } else console.info('테라리움: 같은 사이트의 다른 탭 — 사이트 권한이 없어 이번 탭에만 켰다', { origin, tabs: others });
  }
  return true;
}

/** 사이트를 끈다 — 그 사이트의 열린 탭 모두에서 마커를 걷는다(다른 탭에서 계속 Comment 를 달 수 없게) */
async function disableSite(origin: string, tabId?: number): Promise<void> {
  await serial(async () => chrome.storage.local.set({ sites: (await sites()).filter((o) => o !== origin) }));
  await syncScripts().catch(() => {}); // syncNow 가 원인 · 값을 남겼다
  const ids = new Set(await tabsOf(origin));
  if (tabId != null) ids.add(tabId);
  const r = await recState();
  for (const id of ids) {
    await toTab(id, { t: 'off' });
    if (!(r.on && r.tabId === id)) await clearBadge(id); // 녹화 중인 탭의 REC 는 그대로
  }
}

/** 배지 지우기 — 그 사이 탭이 닫혔으면(No tab with id) 지울 것이 없다 */
const clearBadge = (tabId: number) => chrome.action.setBadgeText({ tabId, text: '' }).catch(quiet('배지 지우기', tabId));

/** 확장을 다시 불러오거나 업데이트한 뒤 — 열린 탭의 옛 content script 는 스스로 물러나므로, 켠 사이트(권한 있는)의 열린 탭에 새로 넣는다.
 *  안 하면 새로고침할 때까지 마커 · 피커가 없다 */
async function injectOpen(why: string): Promise<void> {
  const on = await sites();
  const ok = new Map<string, boolean>();
  const ids: number[] = [];
  for (const t of await chrome.tabs.query({}).catch(logged('탭 목록 읽기', [] as chrome.tabs.Tab[]))) {
    const o = originOf(t.url ?? '');
    if (t.id == null || !on.includes(o)) continue;
    if (!ok.has(o)) ok.set(o, await granted(o));
    if (ok.get(o)) ids.push(t.id);
  }
  const res = await Promise.all(ids.map(inject));
  const bad = ids.filter((_, i) => !res[i]);
  console.info('테라리움: 열린 탭에 content script', { why, tabs: ids.length, failed: bad.length });
  if (bad.length) warn('열린 탭 일부에 넣지 못했다', { why, tabs: bad });
}

/* 툴바 아이콘 — 사이드 패널을 열고(창에 붙어 탭을 옮겨도 그대로) 이 사이트에서 테라리움을 켠다. 끄기는 패널에서
 * 패널 열기 · 권한 묻기는 사용자 동작 안에서만 되므로 await 앞에서 바로 부른다 */
chrome.action.onClicked.addListener((tab) => {
  void chrome.sidePanel.open({ windowId: tab.windowId }).catch(logged('아이콘 — 패널 열기', undefined, { windowId: tab.windowId }));
  const origin = originOf(tab.url ?? '');
  if (!/^https?:/.test(origin) || tab.id == null) return;
  const tabId = tab.id;
  // 다시 왔을 때도 마커를 붙이려면 그 사이트 권한이 있어야 한다 — 그 사이트만 묻는다. 거절해도 이번에는 켜진다(activeTab)
  const asked = chrome.permissions.request({ origins: [`${origin}/*`] }).catch(logged('아이콘 — 사이트 권한 묻기', false, origin));
  void (async () => {
    if ((await sites()).includes(origin)) return void (await inject(tabId));
    await asked;
    await enableSite(origin, tabId);
    broadcast({ t: 'changed' });
  })().catch((e: Error) => warn('사이트 켜기', e.message, { origin, tabId }));
});

/** 녹화 켜기 / 멈추기 — 메뉴 · 단축키. 실패는 toggleRec 이 원인 · 값을 남긴다 */
async function recByUser(tabId: number, by: string): Promise<void> {
  const r = await toggleRec(tabId);
  if ('error' in r) warn(`녹화 (${by}) — 되지 않았다`, { tabId, error: r.error });
}

initSiteMenu({
  isEnabled: async (origin) => (await sites()).includes(origin),
  enable: async (origin, tabId) => {
    await enableSite(origin, tabId);
    broadcast({ t: 'changed' });
  },
  disable: async (origin, tabId) => {
    await disableSite(origin, tabId);
    broadcast({ t: 'changed' });
  },
  // 메뉴로 부른 탭 — 크롬이 그 탭의 녹화(tabCapture)를 허락한다
  rec: (tabId) => recByUser(tabId, '메뉴'),
  recording: async () => (await recState()).on,
});
/** 확장 설치 · 업데이트 · ↻ — 등록을 고치고, 열린 켠 사이트 탭에 새 content script 를 넣는다. 남은 녹화도 저장 */
chrome.runtime.onInstalled.addListener((d) => {
  void (async () => {
    await syncQuiet();
    await injectOpen(`onInstalled ${d.reason}`);
  })().catch(logged('설치 · 업데이트 뒤 다시 넣기', undefined));
  void recoverRec(`onInstalled ${d.reason}`);
});
chrome.runtime.onStartup.addListener(() => {
  void syncQuiet();
  void recoverRec('onStartup');
});

/** 깨진 그림 · 영상 자리를 걷는다 — 예전에 크롬이 찍기를 거절했을 때 { error } 가 찍은 화면 자리에 들어갔다.
 * Comment 의 글 · 다른 그림은 그대로 두고, sha 없는 자리만 뺀다 */
export async function repairRefs(): Promise<number> {
  let n = 0;
  /** 깨진 자리를 뺀 것 — 고칠 것이 없으면 null */
  const fix = <T extends Pick<ExtComment, 'shot' | 'clips' | 'images'>>(c: T): T | null => {
    const clips = (c.clips ?? []).filter(isRef);
    const images = (c.images ?? []).filter(isRef);
    const badShot = c.shot !== undefined && !isRef(c.shot);
    if (!badShot && clips.length === (c.clips ?? []).length && images.length === (c.images ?? []).length) return null;
    const next: T = { ...c };
    if (badShot) delete next.shot;
    if (c.clips) { if (clips.length) next.clips = clips; else delete next.clips; }
    if (c.images) { if (images.length) next.images = images; else delete next.images; }
    return next;
  };
  for (const c of await allComments()) {
    const top = fix(c);
    // 답글(옮겨 넣은 Comment)의 그림 · 영상 자리도
    const replies = (c.replies ?? []).map((r) => fix(r) ?? r);
    const badReplies = replies.filter((r, i) => r !== c.replies[i]);
    if (!top && !badReplies.length) continue;
    await putComment({ ...(top ?? c), replies });
    if (top) console.warn('테라리움: 깨진 그림 · 영상 자리를 걷었다', c.id, { shot: c.shot, clips: c.clips, images: c.images });
    for (const r of badReplies) {
      const was = c.replies.find((x) => x.id === r.id)!;
      console.warn('테라리움: 답글의 깨진 그림 · 영상 자리를 걷었다', c.id, r.id, { shot: was.shot, clips: was.clips, images: was.images });
    }
    n++;
  }
  return n;
}
const repairQuiet = () => void repairRefs().catch((e: Error) => console.warn('테라리움: 그림 자리 고치기', e.message));
chrome.runtime.onInstalled.addListener(repairQuiet);
chrome.runtime.onStartup.addListener(repairQuiet);
chrome.permissions.onAdded.addListener(() => void syncQuiet());
chrome.permissions.onRemoved.addListener(() => void syncQuiet());

/* ── 단축키 ───────────────────────────────────────────────────────── */
chrome.commands.onCommand.addListener((cmd, tab) => void onCommand(cmd, tab).catch((e: Error) => warn('단축키', cmd, e.message, { tabId: tab?.id, url: tab?.url })));
async function onCommand(cmd: string, tab?: chrome.tabs.Tab): Promise<void> {
  if (!tab?.id) return void warn('단축키 — 탭이 없다', cmd);
  if (cmd === 'panel') return void chrome.sidePanel.open({ windowId: tab.windowId }).catch(logged('단축키 — 패널 열기', undefined, { windowId: tab.windowId }));
  if (cmd === 'record') return recByUser(tab.id, '단축키');
  if (cmd === 'picker') {
    const origin = originOf(tab.url ?? '');
    if (!/^https?:/.test(origin)) return void console.info('테라리움: 피커 단축키 — 웹 페이지가 아니다', tab.url);
    // 켠 사이트여도 살아 있는 content script 가 없을 수 있다(↻ 뒤 · 켜기 전에 연 탭) — 넣고 나서 켠다
    const ready = (await sites()).includes(origin) ? await inject(tab.id) : await enableSite(origin, tab.id);
    if (!ready) return; // inject · enableSite 가 원인을 남겼다
    // 켜고 끄기 — 패널 피커 단추와 같다. 켜져 있으면 끈다
    const was = (await toTab(tab.id, { t: 'state' })) as { picker?: boolean } | null;
    const on = was?.picker !== true;
    await toTab(tab.id, { t: 'picker', on });
    const st = (await toTab(tab.id, { t: 'state' })) as { picker?: boolean } | null;
    if ((st?.picker === true) !== on) warn(`피커 단축키 — 피커가 ${on ? '켜지지' : '꺼지지'} 않았다`, { tabId: tab.id, url: tab.url, before: was?.picker ?? null, state: st });
  }
}

/* ── 저장 ─────────────────────────────────────────────────────────── */
/** 패널에 알리고, 켜진 탭의 마커를 다시 그린다 */
function broadcast(m: { t: 'changed'; page?: string }): void {
  chrome.runtime.sendMessage(m).catch(quiet('패널에 알리기')); // 패널이 닫혀 있으면 받을 곳이 없다(조용히)
  void chrome.tabs
    .query({})
    .then((tabs) => {
      for (const t of tabs) if (t.id != null && /^https?:/.test(t.url ?? '') && (!m.page || sameSite(t.url!, m.page))) void toTab(t.id, { t: 'refresh' });
    })
    .catch(logged('탭에 알리기 — 탭 목록', undefined));
}

jiraHooks.changed = (page) => broadcast({ t: 'changed', page });

/* ── 그룹 — 사이트 안에서 이름 붙여 만들고, 그룹 안에 그룹 (docs/EXTENSION_PLAN.md §3).
 *    새 그룹의 page 는 사이트(origin), 예전 그룹은 링크(origin + pathname) — 같은 사이트면 한 나무로 본다 ── */
async function setGroups(list: Group[]): Promise<void> {
  await chrome.storage.local.set({ groups: list });
}
/* 그룹 고치기는 차례로(serial) — 읽고 고쳐 쓰는 사이에 다른 것이 끼면 그 그룹이 사라졌다 */
const addGroup = (page: string, name: string, parent?: string) => serial(() => addGroupNow(page, name, parent));
const renameGroup = (id: string, name: string) => serial(() => renameGroupNow(id, name));
const placeGroup = (id: string, parent: string | null, before?: string, after?: string) => serial(() => placeGroupNow(id, parent, before, after));
const removeGroup = (id: string) => serial(() => removeGroupNow(id));
async function addGroupNow(page: string, name: string, parent?: string): Promise<Group> {
  const list = (await settings()).groups;
  const up = parent ? list.find((g) => g.id === parent && sameSite(g.page, page)) : undefined;
  const g: Group = { id: crypto.randomUUID(), name: name.trim().slice(0, 80) || '그룹', page, ...(up ? { parent: up.id } : {}), createdAt: new Date().toISOString() };
  await setGroups([...list, g]);
  broadcast({ t: 'changed', page });
  return g;
}
async function renameGroupNow(id: string, name: string): Promise<void> {
  const list = (await settings()).groups;
  const g = list.find((x) => x.id === id);
  if (!g || !name.trim()) return;
  await setGroups(list.map((x) => (x.id === id ? { ...x, name: name.trim().slice(0, 80) } : x)));
  broadcast({ t: 'changed', page: g.page });
}
/** 그룹을 옮긴다 — 차례(배열 차례 = 보이는 차례 = 문서 그룹 차례)와 위 그룹. 제 안(자기 · 하위)으로는 못 간다 */
async function placeGroupNow(id: string, parent: string | null, before?: string, after?: string): Promise<boolean> {
  const list = (await settings()).groups;
  const g = list.find((x) => x.id === id);
  if (!g) return false;
  const up = parent ? list.find((x) => x.id === parent && sameSite(x.page, g.page)) : undefined;
  if (parent && (!up || subtree(id, list).has(up.id))) return false;
  const moved: Group = { ...g };
  if (up) moved.parent = up.id;
  else delete moved.parent;
  const rest = list.filter((x) => x.id !== id);
  const sib = (x: Group) => sameSite(x.page, g.page) && (x.parent ?? null) === (up?.id ?? null);
  let i = -1;
  if (before) i = rest.findIndex((x) => x.id === before && sib(x));
  else if (after) {
    const j = rest.findIndex((x) => x.id === after && sib(x));
    i = j < 0 ? -1 : j + 1;
  }
  if (i < 0) {
    let last = -1;
    rest.forEach((x, k) => sib(x) && (last = k));
    i = last < 0 ? rest.length : last + 1;
  }
  rest.splice(i, 0, moved);
  await setGroups(rest);
  broadcast({ t: 'changed', page: g.page });
  return true;
}
/** 그룹과 안의 그룹을 지운다 — 든 Comment 는 지우지 않고 지운 그룹의 바깥으로 나온다 */
async function removeGroupNow(id: string): Promise<void> {
  const list = (await settings()).groups;
  const g = list.find((x) => x.id === id);
  if (!g) return;
  const gone = subtree(id, list);
  await setGroups(list.filter((x) => !gone.has(x.id)));
  for (const c of await commentsOfSite(originOf(g.page))) {
    if (!c.group || !gone.has(c.group)) continue;
    const { group: _g, ...rest } = c;
    await putComment(g.parent ? { ...rest, group: g.parent } : rest);
  }
  broadcast({ t: 'changed', page: g.page });
}


async function save(d: Draft): Promise<ExtComment> {
  const now = new Date().toISOString();
  // 그림 · 영상은 저장된 것(sha)만 — 실패 응답이 섞여 들어오면 저장 · 내보내기가 막힌다
  const clips = (d.clips ?? []).filter(isRef);
  const images = (d.images ?? []).filter(isRef);
  if ((d.shot && !isRef(d.shot)) || clips.length !== (d.clips?.length ?? 0) || images.length !== (d.images?.length ?? 0))
    console.warn('테라리움: 저장되지 않은 그림 · 영상 자리를 뺐다', { shot: d.shot, clips: d.clips, images: d.images });
  const group = d.group && (await settings()).groups.some((g) => g.id === d.group && sameSite(g.page, d.page)) ? d.group : undefined;
  const c: ExtComment = {
    id: crypto.randomUUID(),
    version: 1,
    ...(d.anchor ? { anchor: d.anchor } : {}),
    ...(d.title ? { title: d.title } : {}),
    body: d.body,
    ...(isRef(d.shot) ? { shot: d.shot } : {}),
    ...(clips.length ? { clips } : {}),
    ...(images.length ? { images } : {}),
    author: '',
    createdAt: now,
    updatedAt: now,
    replies: [],
    history: [],
    page: d.page,
    url: d.url,
    ...(d.pageTitle ? { pageTitle: d.pageTitle } : {}),
    ...(group ? { group } : {}),
  };
  await putComment(c);
  broadcast({ t: 'changed', page: c.page });
  return c;
}

/** 보이는 영역을 JPEG 로 찍어 저장한다 — Comment 의 "달 때 찍은 화면" */
async function capture(windowId: number): Promise<{ sha: string; w: number; h: number }> {
  return keepShot(await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 85 }));
}

/** 찍은 화면(JPEG data URL)을 저장한다 — captureVisibleTab 것이든, 그것이 막혀 content script 가 페이지를 그린 것(shot.ts)이든 */
async function keepShot(url: string): Promise<{ sha: string; w: number; h: number }> {
  if (!url.startsWith('data:image/jpeg')) throw new Error(`JPEG 가 아니다 (${url.slice(0, 30)})`);
  const blob = await (await fetch(url)).blob();
  if (blob.size > MAX_IMAGE_BYTES) throw new Error(`찍은 화면이 너무 크다 (${blob.size} bytes)`);
  const bytes = await blob.arrayBuffer();
  const sha = await sha256(bytes);
  const bmp = await createImageBitmap(blob);
  const size = { w: bmp.width, h: bmp.height };
  bmp.close();
  await putBlob({ sha, type: 'image/jpeg', data: blob });
  return { sha, ...size };
}

/** content script 가 페이지 출처로 받지 못한(CORS) 그림을 대신 받는다 — 페이지를 그릴 때(shot.ts). 그 출처 권한이 있어야 된다 */
async function fetchImage(url: string): Promise<{ data: string } | { error: string }> {
  if (!/^https?:/.test(url)) return { error: `http(s) 주소가 아니다 (${url.slice(0, 40)})` };
  const r = await fetch(url, { cache: 'force-cache', credentials: 'include', signal: AbortSignal.timeout(5000) });
  if (!r.ok) return { error: `HTTP ${r.status}` };
  const b = await r.blob();
  if (!/^image\//.test(b.type)) return { error: `그림이 아니다 (${b.type || '형식 없음'})` };
  if (b.size > MAX_IMAGE_BYTES) return { error: `그림이 너무 크다 (${b.size} bytes)` };
  return { data: await blobDataUrl(b) };
}

async function blobDataUrl(b: Blob): Promise<string> {
  const bytes = new Uint8Array(await b.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${b.type};base64,${btoa(s)}`;
}

async function dataUrl(sha: string): Promise<string | null> {
  const b = await getBlob(sha);
  if (!b) return null;
  return blobDataUrl(new Blob([b.data], { type: b.type }));
}

/* ── 녹화 — tabCapture 스트림을 offscreen 문서가 받아 webm 으로 ───────── */
async function recState(): Promise<RecState> {
  return ((await chrome.storage.session.get('rec')).rec as RecState | undefined) ?? { on: false };
}
async function setRec(r: RecState): Promise<void> {
  await chrome.storage.session.set({ rec: r });
  chrome.runtime.sendMessage({ t: 'rec', rec: r }).catch(quiet('패널에 녹화 상태 알리기'));
}

async function ensureOffscreen(): Promise<void> {
  const has = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  if (has.length) return;
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: [chrome.offscreen.Reason.USER_MEDIA], justification: '탭 화면 녹화' });
}

const toOffscreen = <T>(m: ToOffscreen): Promise<T> => chrome.runtime.sendMessage(m);

/** 페이지의 화면 크기(CSS 픽셀) · 기기 픽셀 비 — 맨 위 프레임에서 바로 읽는다(content script 가 없는 켜지 않은 사이트도).
 *  읽을 수 없으면(권한 없음 · chrome://) 켠 사이트의 content script 에 묻는다 */
async function viewOf(tabId: number): Promise<{ vw: number; vh: number; dpr: number } | null> {
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, injectImmediately: true, func: () => ({ vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio }) });
    const v = r?.result as { vw: number; vh: number; dpr: number } | undefined;
    if (v?.vw && v.vh) return v;
  } catch {
    /* 아래에서 content script 에 묻는다 — 둘 다 안 되면 recSize 가 남긴다 */
  }
  const st = (await toTab(tabId, { t: 'state' })) as { vw?: number; vh?: number; dpr?: number } | null;
  return st?.vw && st.vh ? { vw: st.vw, vh: st.vh, dpr: st.dpr ?? 1 } : null;
}

/** 녹화 크기 — 페이지 화면 크기(기기 픽셀) 그대로, 최대 폭 2560 에서 비율을 지켜 줄인다.
 *  페이지를 읽지 못하면 탭 크기 — 탭 크기는 CSS 픽셀이라 배율이 1 이 아니면 영상에 검은 띠가 생긴다(남긴다) */
async function recSize(tabId: number, tab: chrome.tabs.Tab | null): Promise<{ w: number; h: number }> {
  const st = await viewOf(tabId);
  if (!st) warn('녹화 크기 — 페이지 화면 크기를 읽지 못해 탭 크기로(배율이 1 이 아니면 검은 띠가 생길 수 있다)', { tabId, url: tab?.url, tab: { w: tab?.width, h: tab?.height } });
  const dpr = st?.dpr ?? 1;
  let w = Math.round((st?.vw ?? tab?.width ?? 1280) * dpr);
  let h = Math.round((st?.vh ?? tab?.height ?? 720) * dpr);
  if (w > MAX_W) [w, h] = [MAX_W, Math.round((h * MAX_W) / w)];
  return { w: w - (w % 2), h: h - (h % 2) };
}

/** 녹화한 탭의 주소 · 제목 — 시작할 때 읽어 둔다 */
async function tabMeta(tabId: number | undefined): Promise<{ url?: string; title?: string }> {
  if (tabId == null) return {};
  const t = await chrome.tabs.get(tabId).catch(quiet('녹화 탭 읽기', tabId));
  return { ...(t?.url ? { url: t.url } : {}), ...(t?.title ? { title: t.title.trim().slice(0, 120) } : {}) };
}

async function recOn(next: RecState): Promise<RecState> {
  await setRec(next);
  // 녹화하던 쪽이 갑자기 끝나면(크롬이 꺼짐 · ↻) 남은 조각을 이 정보로 저장한다 — session 저장소는 그때 비므로 local 에
  await chrome.storage.local.set({ recMeta: next }).catch(logged('녹화 정보 남기기', undefined, next));
  if (next.tabId != null) {
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' }).catch(logged('배지 색', undefined));
    await chrome.action.setBadgeText({ tabId: next.tabId, text: 'REC' }).catch(quiet('배지 REC', next.tabId));
    await traceOn(next.tabId, `녹화 시작 (${next.mode})`);
  } else warn('녹화 — 녹화하는 탭을 몰라 입력 표시를 켜지 못했다', next);
  return next;
}

/* ── 녹화 입력 표시 (trace.ts) ───────────────────────────────────────── */
/** 그 탭의 모든 프레임에 trace.js — 이미 있는 프레임(켠 사이트의 document_start)은 그대로 둔다.
 *  켜지 않은 사이트는 아이콘 · 단축키 · 메뉴로 부른 탭(activeTab)이나 사이트 권한이 있어야 넣을 수 있다.
 *  못 넣으면 원인을 남긴다 — 그 녹화 영상에는 키 · 마우스 표시가 없다 */
async function injectTrace(tabId: number, why: string): Promise<boolean> {
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['trace.js'], injectImmediately: true });
    const bad = res.filter((r) => (r as { error?: unknown }).error);
    if (bad.length) warn('녹화 입력 표시 — 일부 프레임에 넣지 못했다(그 프레임의 입력은 영상에 보이지 않는다)', { why, tabId, frames: res.length, bad: bad.map((r) => ({ frameId: r.frameId, err: errText((r as { error?: unknown }).error) })) });
    return true;
  } catch (e) {
    const tab = await chrome.tabs.get(tabId).catch(quiet('탭 읽기', tabId));
    warn('녹화 입력 표시 — 페이지에 넣지 못했다(이 녹화 영상에는 키 · 마우스 표시가 없다)', { why, tabId, url: tab?.url, err: errText(e) });
    return false;
  }
}
/** 녹화하는 탭의 모든 프레임에 입력 표시를 켠다 — 맨 위 프레임이 정말 켰는지 다시 묻고, 안 켜졌으면 남긴다 */
async function traceOn(tabId: number, why: string): Promise<void> {
  if (!(await injectTrace(tabId, why))) return;
  await chrome.tabs.sendMessage(tabId, { t: 'trace', on: true } satisfies ToContent).catch(quiet('입력 표시 켜기', tabId));
  const st = (await chrome.tabs.sendMessage(tabId, { t: 'traceState' } satisfies ToContent, { frameId: 0 }).catch(quiet('입력 표시 상태', tabId))) as { on?: boolean } | null;
  if (!st?.on) warn('녹화 입력 표시 — 켜지지 않았다(맨 위 프레임이 답하지 않거나 꺼져 있다)', { why, tabId, state: st });
}
const traceOff = (tabId: number) => chrome.tabs.sendMessage(tabId, { t: 'trace', on: false } satisfies ToContent).catch(quiet('입력 표시 끄기', tabId));

/** 녹화 켜기 / 멈추기.
 *  크롬은 확장을 부른 탭(아이콘 · 단축키 · 오른쪽 클릭 메뉴)만 tabCapture 를 허락한다 — 그러면 offscreen 이 녹화해 패널을 닫아도 계속된다.
 *  display(패널에서 누름)이면 막혔을 때 패널에 화면 공유로 하라고 돌려준다 — 같은 클릭 안에서 크롬의 탭 고르기 창이 뜬다 */
export async function toggleRec(tabId: number, display = false): Promise<RecState | RecDisplay | { error: string }> {
  const r = await recState();
  if (r.on) return stopRec();
  // 앞 녹화의 남은 조각을 옮겨 두고(새 조각과 섞이지 않게) 저장은 뒤에서 — 패널의 화면 공유는 클릭 바로 뒤에 떠야 한다
  await stashLeftover('새 녹화 전');
  void flushLeft();
  const tab = await chrome.tabs.get(tabId).catch(quiet('녹화할 탭 읽기', tabId));
  const size = await recSize(tabId, tab);
  let streamId: string;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (e) {
    if (display) return { display: true, ...size };
    warn('녹화 — 탭을 담을 수 없다', { tabId, url: tab?.url, err: errText(e) });
    return { error: errText(e) };
  }
  try {
    await ensureOffscreen();
    const res = await toOffscreen<{ ok?: true; error?: string }>({ to: 'offscreen', t: 'start', streamId, ...size });
    if (res?.error) throw new Error(res.error);
    return await recOn({ on: true, tabId, since: Date.now(), mode: 'tab', ...size, ...(await tabMeta(tabId)) });
  } catch (e) {
    warn('녹화 — 시작하지 못했다', { tabId, url: tab?.url, size, err: errText(e) });
    return { error: errText(e) };
  }
}

async function stopRec(): Promise<RecState | { error: string }> {
  const r = await recState();
  if (r.mode === 'display') {
    // 녹화하는 패널이 멈추고 조각을 다 넣은 뒤 recFinish 로 저장한다. 패널이 없으면(닫힘) 남은 조각으로
    const res = (await chrome.runtime.sendMessage({ to: 'panel', t: 'recStop' }).catch(quiet('패널에 녹화 멈추기'))) as RecState | { error: string } | null;
    return res ?? finishDisplay();
  }
  await recOff(r);
  // 조각은 offscreen 이 받는 대로 recdb 에 넣었다 — 멈추기가 막혀도(offscreen 이 죽음) 거기까지 저장한다
  const res = await toOffscreen<{ ms?: number; w?: number; h?: number; chunks?: number; fails?: number; error?: string }>({ to: 'offscreen', t: 'stop' }).catch((e: Error) => ({ error: e.message }) as { error: string; ms?: number; w?: number; h?: number; fails?: number });
  if (!res || res.error) warn('녹화 멈추기 — offscreen 이 답하지 않았다. 넣어 둔 조각으로 저장', { error: res?.error, rec: r });
  return finishRec(r, { ms: res?.ms ?? Date.now() - (r.since ?? Date.now()), w: res?.w ?? r.w, h: res?.h ?? r.h, fails: res?.fails }, 'tab');
}

async function recOff(r: RecState): Promise<void> {
  await setRec({ on: false });
  if (r.tabId != null) {
    await traceOff(r.tabId);
    await clearBadge(r.tabId);
  }
}

const SAVE_FAIL = '녹화를 저장하지 못했습니다. 다음 녹화를 시작할 때 다시 저장합니다.';

/** 녹화 하나를 끝낸다 — 조각을 끝난 녹화 한 줄로 옮기고(한 트랜잭션) 클립으로 저장한다. 저장이 막히면 그 줄이 남아 다음에 다시 */
async function finishRec(r: RecState, info: { ms?: number; w?: number; h?: number; fails?: number }, why: string): Promise<RecState | { error: string }> {
  const meta: LeftMeta = { ...(r.url ? { url: r.url } : {}), ...(r.title ? { title: r.title } : {}), ...(r.tabId != null ? { tabId: r.tabId } : {}), since: r.since, ms: info.ms, w: info.w ?? r.w ?? 0, h: info.h ?? r.h ?? 0, ...(info.fails ? { fails: info.fails } : {}), why };
  let got: Awaited<ReturnType<typeof stashChunks>>;
  try {
    got = await stashChunks(meta);
  } catch (e) {
    warn('녹화 끝 — 조각을 옮기지 못했다. 조각은 그대로 두고 다음에 다시', { meta, err: errText(e) });
    return { error: SAVE_FAIL };
  }
  if (!got) {
    warn('녹화 끝 — 넣어 둔 조각이 없다', { meta });
    return { error: '녹화된 내용이 없습니다.' };
  }
  const failed = await flushLeft();
  if (failed.has(got.key)) return { error: SAVE_FAIL };
  await chrome.storage.local.remove('recMeta').catch(logged('녹화 정보 지우기', undefined));
  return { on: false };
}

/** 끝나지 않은 채 남은 조각(녹화하던 쪽이 죽음 · ↻ · 크롬이 꺼짐) — 지금 녹화 중이 아니면 끝난 녹화로 옮긴다. 옮기지 못하면 비운다(새 녹화와 섞이면 재생되지 않는다) */
async function stashLeftover(why: string): Promise<void> {
  if ((await recState()).on) return;
  const n = await countChunks().catch(logged('남은 녹화 조각 세기', 0));
  if (!n) return;
  const meta = ((await chrome.storage.local.get('recMeta').catch(logged('녹화 정보 읽기', {} as Record<string, unknown>))).recMeta as RecState | undefined) ?? { on: false };
  warn('끝나지 않은 녹화 조각이 남아 있다 — 클립으로 저장한다', { why, n, meta });
  await stashChunks({ ...(meta.url ? { url: meta.url } : {}), ...(meta.title ? { title: meta.title } : {}), ...(meta.tabId != null ? { tabId: meta.tabId } : {}), since: meta.since, w: meta.w ?? 0, h: meta.h ?? 0, why: `남은 조각 — ${why}` }).catch(async (e) => {
    warn('남은 녹화 조각을 옮기지 못해 비운다', { why, n, err: errText(e) });
    await clearChunks().catch(logged('남은 녹화 조각 비우기', undefined));
  });
  await chrome.storage.local.remove('recMeta').catch(logged('녹화 정보 지우기', undefined));
}

/** 끝난 녹화를 클립으로 — 한 번에 하나씩(같은 것을 두 번 저장하지 않게). 저장하지 못한 줄의 key 를 돌려준다 */
let flushing: Promise<Set<IDBValidKey>> = Promise.resolve(new Set());
function flushLeft(): Promise<Set<IDBValidKey>> {
  flushing = flushing.catch(() => new Set<IDBValidKey>()).then(flushLeftNow);
  return flushing;
}
async function flushLeftNow(): Promise<Set<IDBValidKey>> {
  const failed = new Set<IDBValidKey>();
  const list = await leftovers().catch(logged('끝난 녹화 읽기', [] as Awaited<ReturnType<typeof leftovers>>));
  for (const { key, rec } of list) {
    const info = { key, size: rec.blob?.size, n: rec.n, url: rec.url, ms: rec.ms, why: rec.why };
    try {
      if (!rec.blob?.size) throw new Error('조각이 비어 있다');
      // 조금씩 해시 — 긴 녹화를 한 번에 읽으면 메모리가 모자라 통째로 잃는다
      const sha = await sha256Blob(rec.blob);
      await putBlob({ sha, type: 'video/webm', data: rec.blob });
      await saveClip(rec, { sha, type: 'video/webm', ms: Math.round(rec.ms ?? rec.n * SLICE_MS), w: rec.w ?? 0, h: rec.h ?? 0 });
    } catch (e) {
      warn('녹화를 클립으로 저장하지 못했다 — 남겨 두고 다음에 다시', { ...info, err: errText(e) });
      failed.add(key);
      continue;
    }
    if (rec.fails) warn('녹화 — 넣지 못한 조각이 있는 채로 저장했다(그 뒤가 재생되지 않을 수 있다)', { ...info, fails: rec.fails });
    await dropLeft(key).catch(logged('저장한 녹화의 남은 줄 지우기 — 다음에 한 번 더 저장될 수 있다', undefined, info));
  }
  return failed;
}

/** 남은 녹화를 찾아 저장한다 — 시작 · ↻ · 테스트 */
async function recoverRec(why: string): Promise<number> {
  try {
    await stashLeftover(why);
    const before = (await leftovers()).length;
    const failed = await flushLeft();
    if (before) console.info('테라리움: 남은 녹화 저장', { why, found: before, failed: failed.size });
    return before - failed.size;
  } catch (e) {
    warn('남은 녹화 저장', errText(e), { why });
    return 0;
  }
}

/** 클립 하나 = 화면 전체 Comment 하나 ("화면 녹화") — 녹화를 시작한 페이지에 (멈출 때 탭이 닫혔거나 다른 곳으로 갔어도) */
async function saveClip(r: { url?: string; title?: string; tabId?: number }, meta: Omit<Clip, 'id' | 'author' | 'at'>): Promise<void> {
  let url = r.url ?? '';
  let title = r.title;
  if (!url && r.tabId != null) {
    // 예전 판이 남긴 녹화 상태(주소 없음) — 지금 탭에서
    const tab = await chrome.tabs.get(r.tabId).catch(quiet('녹화 탭 읽기', r.tabId));
    url = tab?.url ?? '';
    title ??= tab?.title;
  }
  if (!url) warn('녹화한 페이지 주소를 모른다 — 페이지 없이 저장(패널의 사이트 목록에 보이지 않는다)', { r, sha: meta.sha });
  const clip: Clip = { id: crypto.randomUUID(), ...meta, author: '', at: new Date().toISOString() };
  await save({ url, page: pageKey(url), pageTitle: title, title: '화면 녹화', body: '', clips: [clip] });
}

/** 화면 공유 녹화를 끝낸다 — 패널이 넣어 둔 조각을 모아 클립으로. 패널이 끝내든 닫히든 한 번만 */
let finishing: Promise<RecState | { error: string }> | null = null;
function finishDisplay(ms?: number): Promise<RecState | { error: string }> {
  finishing ??= (async () => {
    const r = await recState();
    if (!r.on || r.mode !== 'display') return { on: false };
    await recOff(r);
    return finishRec(r, { ms: Math.round(ms ?? Date.now() - (r.since ?? Date.now())), w: r.w, h: r.h }, 'display');
  })().finally(() => (finishing = null));
  return finishing;
}

/* 녹화하는 패널과 이어 둔 줄 — 끊기면(패널을 닫음) 거기까지 저장한다 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'rec') return;
  port.onMessage.addListener(() => {}); // 패널이 20초마다 — service worker 가 잠들지 않게
  port.onDisconnect.addListener(() => void finishDisplay().catch((e: Error) => warn('녹화 저장', e.message)));
});

/* 녹화하던 탭을 닫았다 — 탭 녹화는 거기까지 저장하고 끈다(안 하면 REC 가 계속 남는다). 화면 공유는 패널이 공유 끝남으로 저장한다 */
chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const r = await recState();
    if (!r.on || r.tabId !== tabId || r.mode === 'display') return;
    console.info('테라리움: 녹화하던 탭이 닫혔다 — 거기까지 저장', { tabId, url: r.url });
    const res = await stopRec();
    if ('error' in res) warn('녹화하던 탭이 닫힘 — 저장', { tabId, url: r.url, error: res.error });
  })().catch(logged('녹화하던 탭이 닫힘', undefined, { tabId }));
});

/* 녹화 중 그 탭이 새로 열렸다(새로고침 · 다른 페이지) — 입력 표시를 다시 켠다(켜지 않은 사이트도 넣을 수 있으면 — activeTab 은 다른 사이트로 가면 크롬이 거둔다),
 * 켠 사이트면 새 content script 에도 녹화 중(마커 숨김) */
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'complete') return;
  void (async () => {
    const r = await recState();
    if (!r.on || r.tabId !== tabId) return;
    await traceOn(tabId, '녹화 중 새로 열린 페이지');
    const tab = await chrome.tabs.get(tabId).catch(quiet('녹화 탭 읽기', tabId));
    if (!tab || !(await sites()).includes(originOf(tab.url ?? ''))) return; // 켠 사이트가 아니면 content script 가 없다
    // 등록된 content script 는 onload 바로 뒤에 들어온다 — 답할 때까지 잠깐
    for (let i = 0; i < 20; i++) {
      if (await alive(tabId)) return void (await toTab(tabId, { t: 'trace', on: true }));
      await new Promise((ok) => setTimeout(ok, 150));
    }
    warn('녹화 중 새로 열린 탭 — content script 가 답하지 않아 조작 표시를 켜지 못했다', { tabId, url: tab.url });
  })().catch(logged('녹화 중 새로 열린 탭', undefined, { tabId }));
});

/* ── 메시지 ───────────────────────────────────────────────────────── */
async function handle(m: ToWorker, sender: chrome.runtime.MessageSender): Promise<unknown> {
  switch (m.t) {
    case 'capture':
      if (!sender.tab) return null;
      return capture(sender.tab.windowId);
    case 'pickerState':
      return true; // 패널이 같은 방송을 받아 단추를 바꾼다 — 여기서는 받았다고만
    case 'save':
      return save(m.draft);
    case 'screen': {
      // 화면 전체 Comment — 대상 없이(anchor 없음). 화면을 찍지 않는다 (비어 있는 Comment)
      const tab = await chrome.tabs.get(m.tabId);
      if (!tab.url || !/^https?:/.test(tab.url)) return { error: '웹 페이지가 아닙니다' };
      return save({ url: tab.url, page: pageKey(tab.url), pageTitle: tab.title?.trim().slice(0, 120) || undefined, ...(m.title?.trim() ? { title: m.title.trim() } : {}), body: m.body.trim(), ...(m.images?.length ? { images: m.images } : {}), ...(m.group ? { group: m.group } : {}) });
    }
    case 'storeImage':
      return handleStoreImage(m);
    case 'storeShot':
      return keepShot(m.data);
    case 'fetchImage':
      return fetchImage(m.url);
    case 'list': {
      // 그 링크의 Comment(마커는 앵커가 있는 그 페이지에만) — 번호(no)는 패널과 같은 사이트 차례
      // 답글로 옮긴 Comment 는 마커가 없지만 번호 자리는 지킨다 (db.ts numbersOfSite)
      const site = await commentsOfSite(originOf(m.page));
      const no = await numbersOfSite(originOf(m.page));
      return site.flatMap((c, i) => (c.page === m.page ? [{ ...c, no: no.get(c.id) ?? i + 1 }] : []));
    }
    case 'remove': {
      const c = await getComment(m.id);
      if (c) await recordRemove(c); // 되돌리기 (undo.ts)
      await deleteComment(m.id);
      if (c) broadcast({ t: 'changed', page: c.page });
      return true;
    }
    case 'update': {
      // 고친 것은 history 에 남긴다 (프로그램과 같다)
      const c = await getComment(m.id);
      if (!c) return null;
      const by = c.author;
      const at = new Date().toISOString();
      const next: ExtComment = { ...c, history: [...c.history] };
      for (const f of ['title', 'body'] as const) {
        const v = m[f]?.trim();
        if (v === undefined || v === (c[f] ?? '')) continue;
        next.history.push({ at, by, field: f, from: c[f] ?? '', to: v });
        if (f === 'body') next.body = v;
        else if (v) next.title = v;
        else delete next.title;
      }
      if (m.images) m.images = m.images.filter(isRef);
      if (m.images && !sameImages(m.images, c.images)) {
        next.history.push({ at, by, field: 'images', from: (c.images ?? []).map((i) => i.sha), to: m.images.map((i) => i.sha) });
        if (m.images.length) next.images = m.images;
        else delete next.images;
      }
      if (next.history.length === c.history.length) return c;
      next.updatedAt = at;
      // 보낸 Comment — 제목 · 본문이 바뀌었으면 이슈도 (못 넣으면 dirty 가 남아 다음 동기화 때)
      const textChanged = next.title !== c.title || next.body !== c.body;
      if (next.jira && textChanged) next.jira = { ...next.jira, dirty: true };
      await putComment(next);
      broadcast({ t: 'changed', page: c.page });
      if (next.jira) void pushEdit(next.id);
      return next;
    }
    case 'done': {
      const c = await getComment(m.id);
      if (!c || !!c.done === m.on) return c ?? null;
      const at = new Date().toISOString();
      const done = m.on ? { by: '', at } : undefined;
      const next: ExtComment = { ...c, history: [...c.history, { at, by: '', field: 'done', from: c.done, to: done }], updatedAt: at };
      if (done) next.done = done;
      else delete next.done;
      await putComment(next);
      if (!m.replay) await recordDone(c); // 되돌리기 (undo.ts) — 되돌린 것은 다시 쌓지 않는다
      broadcast({ t: 'changed', page: c.page });
      // 보낸 Comment — Jira 상태도 (기다리지 않는다: 막혀도 완료는 그대로, 다음 동기화 때 다시)
      if (next.jira) void pushDone(next.id);
      return next;
    }
    case 'undo':
      // 되돌리기 — 완료는 보통 완료 바꾸기와 같은 길로 (기록 · Jira 상태 전환)
      return undo(m.site, { setDone: (id, on) => handle({ t: 'done', id, on, replay: true }, sender), unmove: unmoveReply, changed: (page) => broadcast({ t: 'changed', page }) });
    case 'toReply': {
      // 답글로 넣기 — 옮긴 Comment 는 목록 · 마커에서 빠지고(번호 자리는 그대로), Ctrl+Z 로 돌아온다
      const r = await moveToReply(m.id, m.target, (await settings()).sig);
      if ('error' in r) {
        warn('답글로 넣기 — 넣지 못했다', { id: m.id, target: m.target, error: r.error });
        return r;
      }
      await recordMove(r.moved);
      broadcast({ t: 'changed', page: r.target.page });
      if (r.moved.page !== r.target.page) broadcast({ t: 'changed', page: r.moved.page });
      return { ok: true, reply: r.reply, target: r.target.id };
    }
    case 'move': {
      const c = await getComment(m.id);
      if (!c) return null;
      // 같은 링크의 그룹으로만
      const g = m.group ? (await settings()).groups.find((x) => x.id === m.group && sameSite(x.page, c.page)) : undefined;
      const { group: _g, ...rest } = c;
      await putComment(g ? { ...rest, group: g.id } : rest);
      broadcast({ t: 'changed', page: c.page });
      return true;
    }
    case 'enable': {
      const ok = await enableSite(m.origin, m.tabId);
      broadcast({ t: 'changed' });
      return ok;
    }
    case 'disable':
      await disableSite(m.origin, m.tabId);
      broadcast({ t: 'changed' });
      return true;
    case 'addGroup':
      return addGroup(m.page, m.name, m.parent);
    case 'renameGroup':
      await renameGroup(m.id, m.name);
      return true;
    case 'placeGroup':
      return placeGroup(m.id, m.parent, m.before, m.after);
    case 'removeGroup':
      await removeGroup(m.id);
      return true;
    case 'setSig':
      await chrome.storage.local.set({ sig: m.sig.trim().slice(0, 40) });
      return true;
    case 'blob':
      return dataUrl(m.sha);
    case 'reply':
      return addReply(m.id, m.body, m.author ?? (await settings()).sig);
    case 'jiraCheck':
      return checkMap(m.map).catch((e) => asError(e, m.map.base));
    case 'jiraProjects':
      return projects(m.base).then((list) => ({ list }), (e) => asError(e, m.base));
    case 'jiraMeta':
      return meta(m.base, m.project, m.type).then((r) => ({ types: r.types, hasLabels: r.hasLabels, deploy: r.d }), (e) => asError(e, m.base));
    case 'jiraSend': {
      const c = await getComment(m.id);
      return sendComment(m.id).catch(async (e) => asError(e, c ? await baseForSite(originOf(c.page)) : undefined));
    }
    case 'jiraSendGroup': {
      const g = (await settings()).groups.find((x) => x.id === m.group);
      return sendGroup(m.group, m.mode).catch(async (e) => asError(e, g ? await baseForSite(originOf(g.page)) : undefined));
    }
    case 'jiraOpen':
      return (m.group ? openGroupIssue(m.group) : openIssue(m.id!)).catch((e) => asError(e));
    case 'jiraSync':
      return jiraSync(m.site);
    case 'rec': {
      const tabId = m.tabId ?? sender.tab?.id ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
      if (tabId == null) return m.display ? { display: true, w: 1280, h: 720 } : { error: '녹화할 탭이 없습니다.' };
      return toggleRec(tabId, !!m.display);
    }
    case 'recStarted': {
      if ((await recState()).on) return { error: '이미 녹화 중입니다.' };
      return recOn({ on: true, ...(m.tabId != null ? { tabId: m.tabId } : {}), since: Date.now(), mode: 'display', w: m.w, h: m.h, ...(await tabMeta(m.tabId)) });
    }
    case 'recFinish':
      return finishDisplay(m.ms);
    case 'traceFrames': {
      // 녹화하는 탭에 새 프레임 — 모든 프레임에 다시 넣는다(이미 있으면 그대로). 새 프레임은 들어오면서 녹화 상태를 묻고 켠다
      const r = await recState();
      if (!r.on || sender.tab?.id == null || r.tabId !== sender.tab.id) return false;
      return injectTrace(sender.tab.id, '녹화 중 새 프레임');
    }
    case 'recState': {
      // 페이지(content script)가 물으면 그 탭이 녹화 중인 탭인지도 — content script 는 제 탭 id 를 모른다
      const r = await recState();
      return sender.tab ? { ...r, here: r.on && r.tabId === sender.tab.id } : r;
    }
  }
}

chrome.runtime.onMessage.addListener((m: ToWorker & { to?: string }, sender, reply) => {
  if (m.to || !('t' in m)) return false; // offscreen 으로 가는 것 · 방송
  handle(m, sender).then(reply, (e: Error) => {
    warn(`메시지 ${m.t}`, e.message);
    reply({ error: e.message });
  });
  return true;
});

/* 테스트(스모크)가 service worker 에서 부른다 — 아이콘 · 단축키를 누를 수 없으므로 */
Object.assign(self, { __terr: { moveToReply: (id: string, target: string) => handle({ t: 'toReply', id, target }, {}), raw: getComment, repairRefs, enableSite, disableSite, toggleRec, command: onCommand, recoverRec, injectOpen, renameGroup, removeGroup, sites, list: commentsOf, all: allComments, note: getNote, settings, addGroup, placeGroup, save, putBlob, get: getComment, jiraSync, jiraSent: sentComments } });
