/// <reference types="chrome" />
/* 테라리움 확장 — service worker
 * 사이트 켜기/끄기 · 화면 찍기(captureVisibleTab) · 저장(IndexedDB) · 단축키 · 배지 · 녹화(tabCapture → offscreen, 막히면 패널의 화면 공유) */
import type { Clip } from '@core';
import { MAX_W } from '@manna/stage/record';
import { handleStoreImage, sameImages } from './attach';
import { addReply, asError, baseForSite, checkMap, hooks as jiraHooks, meta, openGroupIssue, openIssue, projects, pushDone, pushEdit, sendComment, sendGroup, sentComments, sync as jiraSync } from './jira';
import { initSiteMenu } from './menu';
import { takeChunks } from './recdb';
import { allComments, commentsOf, commentsOfSite, deleteComment, getBlob, getComment, getNote, putBlob, putComment } from './db';
import { isRef, originOf, pageKey, sameSite, settings, sha256, subtree, type Draft, type ExtComment, type Group, type RecDisplay, type RecState, type ToContent, type ToOffscreen, type ToWorker } from './shared';
import { recordDone, recordRemove, undo } from './undo';

const SCRIPT_ID = 'terrarium-sites';

/* ── 켠 사이트 ─────────────────────────────────────────────────────── */
async function sites(): Promise<string[]> {
  return (await settings()).sites;
}

/** 켠 사이트에 다시 왔을 때 content script 가 저절로 들어가게 — 권한이 있는 사이트만.
 *  한 번에 하나씩 — 켜기와 permissions.onAdded 가 같이 부르면 둘 다 '없음' 을 보고 둘 다 등록해
 *  "Duplicate script ID" 로 깨졌다(아이콘 · 메뉴로 새 사이트를 켤 때마다). 차례로 돌리면 마지막 상태가 남는다 */
let queue: Promise<unknown> = Promise.resolve();
/** 차례로 — 사이트 목록 고치기 · 스크립트 등록이 겹치지 않게 (겹치면 목록이 서로를 덮어쓴다) */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}
const syncScripts = (): Promise<void> => serial(syncNow);
async function syncNow(): Promise<void> {
  const all = await sites();
  const granted: string[] = [];
  for (const o of all) if (await chrome.permissions.contains({ origins: [`${o}/*`] })) granted.push(`${o}/*`);
  // 크롬이 다시 불러오기 · 업데이트 때 persistAcrossSessions 스크립트를 저 혼자 되살리거나 지운다 — 방금 본 목록과
  // 실제가 다를 수 있다. 그래서 '없음'(Nonexistent)은 이미 지워진 것으로, '있음'(Duplicate)은 지우고 한 번 더 등록한다
  await unregister();
  if (!granted.length) return;
  const def = { id: SCRIPT_ID, matches: granted, js: ['content.js'], runAt: 'document_idle' as const, persistAcrossSessions: true };
  try {
    await chrome.scripting.registerContentScripts([def]);
  } catch (e) {
    if (!/Duplicate script ID/.test((e as Error).message)) throw e;
    await unregister();
    await chrome.scripting.registerContentScripts([def]);
  }
}
async function unregister(): Promise<void> {
  // 먼저 목록을 보지 않는다 — 본 뒤 지우기 사이에 크롬이 지울 수 있다(Nonexistent script ID)
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  } catch (e) {
    if (!/Nonexistent script ID/.test((e as Error).message)) throw e;
  }
}
/** 이벤트에서 부르는 등록 — 실패해도 확장 오류 목록에 '잡히지 않은 promise' 로 남기지 않는다 */
const syncQuiet = () => void syncScripts().catch((e: Error) => console.warn('테라리움: 사이트 스크립트 등록', e.message));

async function inject(tabId: number): Promise<void> {
  // 살아 있는 content script 가 있으면 그대로 — 새로 넣으면 앞의 것을 거두므로 그 탭에서 켠 피커 · 열린 창이 사라진다.
  // 확장을 다시 불러온 뒤의 옛 것은 답하지 않으므로 새로 들어간다
  if (await chrome.tabs.sendMessage(tabId, { t: 'state' }).catch(() => null)) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }).catch(() => {});
}

const toTab = (tabId: number, m: ToContent) => chrome.tabs.sendMessage(tabId, m).catch(() => null);

export async function enableSite(origin: string, tabId?: number): Promise<void> {
  await serial(async () => {
    const all = await sites();
    if (!all.includes(origin)) await chrome.storage.local.set({ sites: [...all, origin] });
  });
  await syncScripts();
  if (tabId != null) await inject(tabId);
}

async function disableSite(origin: string, tabId?: number): Promise<void> {
  await serial(async () => chrome.storage.local.set({ sites: (await sites()).filter((o) => o !== origin) }));
  await syncScripts();
  if (tabId != null) {
    await toTab(tabId, { t: 'off' });
    await clearBadge(tabId);
  }
}

/** 배지 지우기 — 그 사이 탭이 닫혔으면(No tab with id) 지울 것이 없다 */
const clearBadge = (tabId: number) => chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});

/* 툴바 아이콘 — 사이드 패널을 열고(창에 붙어 탭을 옮겨도 그대로) 이 사이트에서 테라리움을 켠다. 끄기는 패널에서
 * 패널 열기 · 권한 묻기는 사용자 동작 안에서만 되므로 await 앞에서 바로 부른다 */
chrome.action.onClicked.addListener((tab) => {
  void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  const origin = originOf(tab.url ?? '');
  if (!/^https?:/.test(origin) || tab.id == null) return;
  const tabId = tab.id;
  // 다시 왔을 때도 마커를 붙이려면 그 사이트 권한이 있어야 한다 — 그 사이트만 묻는다. 거절해도 이번에는 켜진다(activeTab)
  const asked = chrome.permissions.request({ origins: [`${origin}/*`] }).catch(() => false);
  void (async () => {
    if ((await sites()).includes(origin)) return inject(tabId);
    await asked;
    await enableSite(origin, tabId);
    broadcast({ t: 'changed' });
  })().catch((e: Error) => console.warn('테라리움: 사이트 켜기', e.message));
});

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
  rec: async (tabId) => void (await toggleRec(tabId)),
  recording: async () => (await recState()).on,
});
chrome.runtime.onInstalled.addListener(syncQuiet);
chrome.runtime.onStartup.addListener(syncQuiet);

/** 깨진 그림 · 영상 자리를 걷는다 — 예전에 크롬이 찍기를 거절했을 때 { error } 가 찍은 화면 자리에 들어갔다.
 * Comment 의 글 · 다른 그림은 그대로 두고, sha 없는 자리만 뺀다 */
export async function repairRefs(): Promise<number> {
  let n = 0;
  for (const c of await allComments()) {
    const clips = (c.clips ?? []).filter(isRef);
    const images = (c.images ?? []).filter(isRef);
    const badShot = c.shot !== undefined && !isRef(c.shot);
    if (!badShot && clips.length === (c.clips ?? []).length && images.length === (c.images ?? []).length) continue;
    const next: ExtComment = { ...c };
    if (badShot) delete next.shot;
    if (c.clips) { if (clips.length) next.clips = clips; else delete next.clips; }
    if (c.images) { if (images.length) next.images = images; else delete next.images; }
    await putComment(next);
    console.warn('테라리움: 깨진 그림 · 영상 자리를 걷었다', c.id, { shot: c.shot, clips: c.clips, images: c.images });
    n++;
  }
  return n;
}
const repairQuiet = () => void repairRefs().catch((e: Error) => console.warn('테라리움: 그림 자리 고치기', e.message));
chrome.runtime.onInstalled.addListener(repairQuiet);
chrome.runtime.onStartup.addListener(repairQuiet);
chrome.permissions.onAdded.addListener(syncQuiet);
chrome.permissions.onRemoved.addListener(syncQuiet);

/* ── 단축키 ───────────────────────────────────────────────────────── */
chrome.commands.onCommand.addListener((cmd, tab) => void onCommand(cmd, tab).catch((e: Error) => console.warn('테라리움: 단축키', e.message)));
async function onCommand(cmd: string, tab?: chrome.tabs.Tab): Promise<void> {
  if (!tab?.id) return;
  if (cmd === 'panel') return void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  if (cmd === 'record') return void (await toggleRec(tab.id));
  if (cmd === 'picker') {
    const origin = originOf(tab.url ?? '');
    if (!/^https?:/.test(origin)) return;
    if (!(await sites()).includes(origin)) await enableSite(origin, tab.id);
    await toTab(tab.id, { t: 'picker', on: true });
  }
}

/* ── 저장 ─────────────────────────────────────────────────────────── */
/** 패널에 알리고, 켜진 탭의 마커를 다시 그린다 */
function broadcast(m: { t: 'changed'; page?: string }): void {
  chrome.runtime.sendMessage(m).catch(() => {}); // 패널이 닫혀 있으면 받을 곳이 없다
  void chrome.tabs.query({}).then((tabs) => {
    for (const t of tabs) if (t.id != null && /^https?:/.test(t.url ?? '') && (!m.page || sameSite(t.url!, m.page))) void toTab(t.id, { t: 'refresh' });
  });
}

jiraHooks.changed = (page) => broadcast({ t: 'changed', page });

/* ── 그룹 — 사이트 안에서 이름 붙여 만들고, 그룹 안에 그룹 (docs/EXTENSION_PLAN.md §3).
 *    새 그룹의 page 는 사이트(origin), 예전 그룹은 링크(origin + pathname) — 같은 사이트면 한 나무로 본다 ── */
async function setGroups(list: Group[]): Promise<void> {
  await chrome.storage.local.set({ groups: list });
}
async function addGroup(page: string, name: string, parent?: string): Promise<Group> {
  const list = (await settings()).groups;
  const up = parent ? list.find((g) => g.id === parent && sameSite(g.page, page)) : undefined;
  const g: Group = { id: crypto.randomUUID(), name: name.trim().slice(0, 80) || '그룹', page, ...(up ? { parent: up.id } : {}), createdAt: new Date().toISOString() };
  await setGroups([...list, g]);
  broadcast({ t: 'changed', page });
  return g;
}
async function renameGroup(id: string, name: string): Promise<void> {
  const list = (await settings()).groups;
  const g = list.find((x) => x.id === id);
  if (!g || !name.trim()) return;
  await setGroups(list.map((x) => (x.id === id ? { ...x, name: name.trim().slice(0, 80) } : x)));
  broadcast({ t: 'changed', page: g.page });
}
/** 그룹을 옮긴다 — 차례(배열 차례 = 보이는 차례 = 문서 그룹 차례)와 위 그룹. 제 안(자기 · 하위)으로는 못 간다 */
async function placeGroup(id: string, parent: string | null, before?: string, after?: string): Promise<boolean> {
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
async function removeGroup(id: string): Promise<void> {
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
  const url = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 85 });
  const blob = await (await fetch(url)).blob();
  const bytes = await blob.arrayBuffer();
  const sha = await sha256(bytes);
  const bmp = await createImageBitmap(blob);
  const size = { w: bmp.width, h: bmp.height };
  bmp.close();
  await putBlob({ sha, type: 'image/jpeg', data: blob });
  return { sha, ...size };
}

async function dataUrl(sha: string): Promise<string | null> {
  const b = await getBlob(sha);
  if (!b) return null;
  const bytes = new Uint8Array(await b.data.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${b.type};base64,${btoa(s)}`;
}

/* ── 녹화 — tabCapture 스트림을 offscreen 문서가 받아 webm 으로 ───────── */
async function recState(): Promise<RecState> {
  return ((await chrome.storage.session.get('rec')).rec as RecState | undefined) ?? { on: false };
}
async function setRec(r: RecState): Promise<void> {
  await chrome.storage.session.set({ rec: r });
  chrome.runtime.sendMessage({ t: 'rec', rec: r }).catch(() => {});
}

async function ensureOffscreen(): Promise<void> {
  const has = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  if (has.length) return;
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: [chrome.offscreen.Reason.USER_MEDIA], justification: '탭 화면 녹화' });
}

const toOffscreen = <T>(m: ToOffscreen): Promise<T> => chrome.runtime.sendMessage(m);

/** 녹화 크기 — 탭 크기(기기 픽셀) 그대로, 최대 폭 2560 에서 비율을 지켜 줄인다. 모르면 탭 크기 */
async function recSize(tabId: number): Promise<{ w: number; h: number }> {
  const st = (await toTab(tabId, { t: 'state' })) as { vw?: number; vh?: number; dpr?: number } | null;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const dpr = st?.dpr ?? 1;
  let w = Math.round((st?.vw ?? tab?.width ?? 1280) * dpr);
  let h = Math.round((st?.vh ?? tab?.height ?? 720) * dpr);
  if (w > MAX_W) [w, h] = [MAX_W, Math.round((h * MAX_W) / w)];
  return { w: w - (w % 2), h: h - (h % 2) };
}

async function recOn(next: RecState): Promise<RecState> {
  await setRec(next);
  if (next.tabId != null) {
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    await chrome.action.setBadgeText({ tabId: next.tabId, text: 'REC' }).catch(() => {});
    await toTab(next.tabId, { t: 'trace', on: true });
  }
  return next;
}

/** 녹화 켜기 / 멈추기.
 *  크롬은 확장을 부른 탭(아이콘 · 단축키 · 오른쪽 클릭 메뉴)만 tabCapture 를 허락한다 — 그러면 offscreen 이 녹화해 패널을 닫아도 계속된다.
 *  display(패널에서 누름)이면 막혔을 때 패널에 화면 공유로 하라고 돌려준다 — 같은 클릭 안에서 크롬의 탭 고르기 창이 뜬다 */
export async function toggleRec(tabId: number, display = false): Promise<RecState | RecDisplay | { error: string }> {
  const r = await recState();
  if (r.on) return stopRec();
  const size = await recSize(tabId);
  let streamId: string;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (e) {
    if (display) return { display: true, ...size };
    return { error: (e as Error).message };
  }
  try {
    await ensureOffscreen();
    const res = await toOffscreen<{ ok?: true; error?: string }>({ to: 'offscreen', t: 'start', streamId, ...size });
    if (res?.error) throw new Error(res.error);
    return await recOn({ on: true, tabId, since: Date.now(), mode: 'tab' });
  } catch (e) {
    return { error: (e as Error).message };
  }
}

async function stopRec(): Promise<RecState | { error: string }> {
  const r = await recState();
  if (r.mode === 'display') {
    // 녹화하는 패널이 멈추고 조각을 다 넣은 뒤 recFinish 로 저장한다. 패널이 없으면(닫힘) 남은 조각으로
    const res = (await chrome.runtime.sendMessage({ to: 'panel', t: 'recStop' }).catch(() => null)) as RecState | { error: string } | null;
    return res ?? finishDisplay();
  }
  await recOff(r);
  const res = await toOffscreen<{ clip?: Omit<Clip, 'id' | 'author' | 'at'>; error?: string }>({ to: 'offscreen', t: 'stop' }).catch((e: Error) => ({ error: e.message, clip: undefined }));
  if (!res?.clip) return { error: res?.error ?? '녹화된 내용이 없습니다.' };
  await saveClip(r, res.clip);
  return { on: false };
}

async function recOff(r: RecState): Promise<void> {
  await setRec({ on: false });
  if (r.tabId != null) {
    await toTab(r.tabId, { t: 'trace', on: false });
    await clearBadge(r.tabId);
  }
}

/** 클립 하나 = 화면 전체 Comment 하나 ("화면 녹화") — 녹화 편집기(구간 → Comment)는 1단계 */
async function saveClip(r: RecState, meta: Omit<Clip, 'id' | 'author' | 'at'>): Promise<void> {
  const tab = r.tabId != null ? await chrome.tabs.get(r.tabId).catch(() => null) : null;
  const url = tab?.url ?? '';
  const clip: Clip = { id: crypto.randomUUID(), ...meta, author: '', at: new Date().toISOString() };
  await save({ url, page: pageKey(url), pageTitle: tab?.title, title: '화면 녹화', body: '', clips: [clip] });
}

/** 화면 공유 녹화를 끝낸다 — 패널이 넣어 둔 조각을 모아 클립으로. 패널이 끝내든 닫히든 한 번만 */
let finishing: Promise<RecState | { error: string }> | null = null;
function finishDisplay(ms?: number): Promise<RecState | { error: string }> {
  finishing ??= (async () => {
    const r = await recState();
    if (!r.on || r.mode !== 'display') return { on: false };
    await recOff(r);
    const blob = new Blob(await takeChunks(), { type: 'video/webm' });
    if (!blob.size) return { error: '녹화된 내용이 없습니다.' };
    const sha = await sha256(await blob.arrayBuffer());
    await putBlob({ sha, type: 'video/webm', data: blob });
    await saveClip(r, { sha, type: 'video/webm', ms: Math.round(ms ?? Date.now() - (r.since ?? Date.now())), w: r.w ?? 0, h: r.h ?? 0 });
    return { on: false };
  })().finally(() => (finishing = null));
  return finishing;
}

/* 녹화하는 패널과 이어 둔 줄 — 끊기면(패널을 닫음) 거기까지 저장한다 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'rec') return;
  port.onMessage.addListener(() => {}); // 패널이 20초마다 — service worker 가 잠들지 않게
  port.onDisconnect.addListener(() => void finishDisplay().catch((e: Error) => console.warn('테라리움: 녹화 저장', e.message)));
});

/* ── 메시지 ───────────────────────────────────────────────────────── */
async function handle(m: ToWorker, sender: chrome.runtime.MessageSender): Promise<unknown> {
  switch (m.t) {
    case 'capture':
      if (!sender.tab) return null;
      return capture(sender.tab.windowId);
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
    case 'list': {
      // 그 링크의 Comment(마커는 앵커가 있는 그 페이지에만) — 번호(no)는 패널과 같은 사이트 차례
      const site = await commentsOfSite(originOf(m.page));
      return site.flatMap((c, i) => (c.page === m.page ? [{ ...c, no: i + 1 }] : []));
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
      return undo(m.site, { setDone: (id, on) => handle({ t: 'done', id, on, replay: true }, sender), changed: (page) => broadcast({ t: 'changed', page }) });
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
    case 'enable':
      await enableSite(m.origin, m.tabId);
      broadcast({ t: 'changed' });
      return true;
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
      return recOn({ on: true, ...(m.tabId != null ? { tabId: m.tabId } : {}), since: Date.now(), mode: 'display', w: m.w, h: m.h });
    }
    case 'recFinish':
      return finishDisplay(m.ms);
    case 'recState': {
      // 페이지(content script)가 물으면 그 탭이 녹화 중인 탭인지도 — content script 는 제 탭 id 를 모른다
      const r = await recState();
      return sender.tab ? { ...r, here: r.on && r.tabId === sender.tab.id } : r;
    }
  }
}

chrome.runtime.onMessage.addListener((m: ToWorker & { to?: string }, sender, reply) => {
  if (m.to || !('t' in m)) return false; // offscreen 으로 가는 것 · 방송
  handle(m, sender).then(reply, (e: Error) => reply({ error: e.message }));
  return true;
});

/* 테스트(스모크)가 service worker 에서 부른다 — 아이콘 · 단축키를 누를 수 없으므로 */
Object.assign(self, { __terr: { repairRefs, enableSite, disableSite, toggleRec, sites, list: commentsOf, all: allComments, note: getNote, settings, addGroup, placeGroup, save, putBlob, get: getComment, jiraSync, jiraSent: sentComments } });
