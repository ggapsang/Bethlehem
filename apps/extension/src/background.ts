/// <reference types="chrome" />
/* 테라리움 확장 — service worker
 * 사이트 켜기/끄기 · 화면 찍기(captureVisibleTab) · 저장(IndexedDB) · 단축키 · 배지 · 녹화(tabCapture → offscreen) */
import type { Clip } from '@core';
import { MAX_W } from '@manna/stage/record';
import { allComments, commentsOf, deleteComment, getBlob, getComment, getNote, putBlob, putComment, putNote } from './db';
import { classify, originOf, pageKey, settings, sha256, type Draft, type ExtComment, type Project, type RecState, type ToContent, type ToOffscreen, type ToWorker } from './shared';

const SCRIPT_ID = 'terrarium-sites';

/* ── 켠 사이트 ─────────────────────────────────────────────────────── */
async function sites(): Promise<string[]> {
  return (await settings()).sites;
}

/** 켠 사이트에 다시 왔을 때 content script 가 저절로 들어가게 — 권한이 있는 사이트만 */
async function syncScripts(): Promise<void> {
  const all = await sites();
  const granted: string[] = [];
  for (const o of all) if (await chrome.permissions.contains({ origins: [`${o}/*`] })) granted.push(`${o}/*`);
  const had = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  if (had.length) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  if (granted.length) {
    await chrome.scripting.registerContentScripts([{ id: SCRIPT_ID, matches: granted, js: ['content.js'], runAt: 'document_idle', persistAcrossSessions: true }]);
  }
}

async function inject(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }).catch(() => {});
}

const toTab = (tabId: number, m: ToContent) => chrome.tabs.sendMessage(tabId, m).catch(() => null);

export async function enableSite(origin: string, tabId?: number): Promise<void> {
  const all = await sites();
  if (!all.includes(origin)) await chrome.storage.local.set({ sites: [...all, origin] });
  await syncScripts();
  if (tabId != null) await inject(tabId);
}

async function disableSite(origin: string, tabId?: number): Promise<void> {
  await chrome.storage.local.set({ sites: (await sites()).filter((o) => o !== origin) });
  await syncScripts();
  if (tabId != null) {
    await toTab(tabId, { t: 'off' });
    await chrome.action.setBadgeText({ tabId, text: '' });
  }
}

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
  })();
});

chrome.runtime.onInstalled.addListener(() => void syncScripts());
chrome.runtime.onStartup.addListener(() => void syncScripts());
chrome.permissions.onAdded.addListener(() => void syncScripts());
chrome.permissions.onRemoved.addListener(() => void syncScripts());

/* ── 단축키 ───────────────────────────────────────────────────────── */
chrome.commands.onCommand.addListener(async (cmd, tab) => {
  if (!tab?.id) return;
  if (cmd === 'panel') return void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  if (cmd === 'record') return void toggleRec(tab.id);
  if (cmd === 'picker') {
    const origin = originOf(tab.url ?? '');
    if (!/^https?:/.test(origin)) return;
    if (!(await sites()).includes(origin)) await enableSite(origin, tab.id);
    await toTab(tab.id, { t: 'picker', on: true });
  }
});

/* ── 저장 ─────────────────────────────────────────────────────────── */
async function user(): Promise<string> {
  return (await settings()).user;
}

/** 패널에 알리고, 켜진 탭의 마커를 다시 그린다 */
function broadcast(m: { t: 'changed'; page?: string }): void {
  chrome.runtime.sendMessage(m).catch(() => {}); // 패널이 닫혀 있으면 받을 곳이 없다
  void chrome.tabs.query({}).then((tabs) => {
    for (const t of tabs) if (t.id != null && /^https?:/.test(t.url ?? '') && (!m.page || pageKey(t.url!) === m.page)) void toTab(t.id, { t: 'refresh' });
  });
}

/* ── 프로젝트 — 주소 규칙으로 저절로, 필요하면 직접 (docs/EXTENSION_PLAN.md §3) ── */
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};
async function setProjects(list: Project[]): Promise<void> {
  await chrome.storage.local.set({ projects: list });
}
/** 이 주소의 프로젝트 — 맞는 규칙이 없으면 사이트 이름으로 하나 만든다(규칙 = 사이트 전체) */
async function projectFor(url: string): Promise<string> {
  const list = (await settings()).projects;
  const hit = classify(url, list);
  if (hit) return hit.id;
  const p: Project = { id: crypto.randomUUID(), name: hostOf(url), rules: [`${hostOf(url)}/`], createdAt: new Date().toISOString() };
  await setProjects([...list, p]);
  return p.id;
}
/** 규칙이 바뀌면 손으로 넣지 않은 Comment 를 다시 나눈다 */
async function reclassify(): Promise<void> {
  for (const c of await allComments()) {
    if (c.manual) continue;
    const p = await projectFor(c.url);
    if (p !== c.project) await putComment({ ...c, project: p });
  }
}
async function saveProject(p: Omit<Project, 'id' | 'createdAt'> & { id?: string }): Promise<Project> {
  const list = (await settings()).projects;
  const clean = { name: p.name.trim().slice(0, 80) || '이름 없는 프로젝트', rules: p.rules.map((r) => r.trim()).filter(Boolean) };
  const old = p.id ? list.find((x) => x.id === p.id) : undefined;
  const next: Project = old ? { ...old, ...clean } : { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...clean };
  await setProjects(old ? list.map((x) => (x.id === old.id ? next : x)) : [...list, next]);
  await reclassify();
  broadcast({ t: 'changed' });
  return next;
}
async function removeProject(id: string): Promise<void> {
  const s = await settings();
  await setProjects(s.projects.filter((p) => p.id !== id));
  if (s.pin === id) await chrome.storage.local.set({ pin: null });
  // 그 프로젝트의 Comment 는 주소 규칙대로 다른 프로젝트로 간다
  for (const c of await allComments()) if (c.project === id) await putComment({ ...c, project: '', manual: false });
  await reclassify();
  broadcast({ t: 'changed' });
}

async function save(d: Draft): Promise<ExtComment> {
  const now = new Date().toISOString();
  const s = await settings();
  const pin = s.pin && s.projects.some((p) => p.id === s.pin) ? s.pin : null;
  const author = (d.author ?? '').trim().slice(0, 40) || s.user || '이름 없음';
  // 처음 쓴 이름이 기본 이름이 된다 (패널에서 바꾼다)
  if (!s.user && d.author?.trim()) await chrome.storage.local.set({ user: author });
  const c: ExtComment = {
    id: crypto.randomUUID(),
    version: 1,
    ...(d.anchor ? { anchor: d.anchor } : {}),
    ...(d.title ? { title: d.title } : {}),
    body: d.body,
    ...(d.shot ? { shot: d.shot } : {}),
    ...(d.clips?.length ? { clips: d.clips } : {}),
    author,
    createdAt: now,
    updatedAt: now,
    replies: [],
    history: [],
    page: d.page,
    url: d.url,
    ...(d.pageTitle ? { pageTitle: d.pageTitle } : {}),
    project: pin ?? (await projectFor(d.url)),
    ...(pin ? { manual: true } : {}),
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

export async function toggleRec(tabId: number): Promise<RecState | { error: string }> {
  const r = await recState();
  if (r.on) return stopRec();
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    // 탭 크기(기기 픽셀) 그대로 — 최대 폭 2560 에서 비율을 지켜 줄인다. 모르면 탭 크기
    const st = (await toTab(tabId, { t: 'state' })) as { vw?: number; vh?: number; dpr?: number } | null;
    const tab = await chrome.tabs.get(tabId);
    const dpr = st?.dpr ?? 1;
    let w = Math.round((st?.vw ?? tab.width ?? 1280) * dpr);
    let h = Math.round((st?.vh ?? tab.height ?? 720) * dpr);
    if (w > MAX_W) [w, h] = [MAX_W, Math.round((h * MAX_W) / w)];
    w -= w % 2;
    h -= h % 2;
    await ensureOffscreen();
    const res = await toOffscreen<{ ok?: true; error?: string }>({ to: 'offscreen', t: 'start', streamId, w, h });
    if (res?.error) throw new Error(res.error);
    const next = { on: true, tabId, since: Date.now() };
    await setRec(next);
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    await chrome.action.setBadgeText({ tabId, text: 'REC' });
    await toTab(tabId, { t: 'trace', on: true });
    return next;
  } catch (e) {
    const msg = (e as Error).message;
    // 크롬은 사용자가 부른 탭(단축키 · 아이콘 · 오른쪽 클릭 메뉴)만 탭 녹화를 허락한다
    if (/invoked|activeTab/.test(msg)) return { error: '크롬은 단축키로 부른 탭만 녹화를 허락합니다 — 그 탭에서 Alt+Shift+R 로 시작합니다' };
    return { error: msg };
  }
}

async function stopRec(): Promise<RecState | { error: string }> {
  const r = await recState();
  await setRec({ on: false });
  if (r.tabId != null) {
    await toTab(r.tabId, { t: 'trace', on: false });
    await chrome.action.setBadgeText({ tabId: r.tabId, text: '' });
  }
  const res = await toOffscreen<{ clip?: Omit<Clip, 'id' | 'author' | 'at'>; error?: string }>({ to: 'offscreen', t: 'stop' }).catch((e: Error) => ({ error: e.message, clip: undefined }));
  if (!res?.clip) return { error: res?.error ?? '녹화된 내용이 없습니다.' };
  const tab = r.tabId != null ? await chrome.tabs.get(r.tabId).catch(() => null) : null;
  const url = tab?.url ?? '';
  const name = (await user()) || '이름 없음';
  const clip: Clip = { id: crypto.randomUUID(), ...res.clip, author: name, at: new Date().toISOString() };
  // 화면 전체 Comment 로 — 녹화 편집기(구간 → Comment)는 1단계
  await save({ url, page: pageKey(url), pageTitle: tab?.title, author: name, title: '화면 녹화', body: '', clips: [clip] });
  return { on: false };
}

/* ── 메시지 ───────────────────────────────────────────────────────── */
async function handle(m: ToWorker, sender: chrome.runtime.MessageSender): Promise<unknown> {
  switch (m.t) {
    case 'capture':
      if (!sender.tab) return null;
      return capture(sender.tab.windowId);
    case 'save':
      return save(m.draft);
    case 'list':
      return commentsOf(m.page);
    case 'remove': {
      const c = await getComment(m.id);
      await deleteComment(m.id);
      if (c) broadcast({ t: 'changed', page: c.page });
      return true;
    }
    case 'update': {
      // 고친 것은 history 에 남긴다 (프로그램과 같다)
      const c = await getComment(m.id);
      if (!c) return null;
      const by = (await user()) || c.author;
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
      if (next.history.length === c.history.length) return c;
      next.updatedAt = at;
      await putComment(next);
      broadcast({ t: 'changed', page: c.page });
      return next;
    }
    case 'move': {
      const c = await getComment(m.id);
      if (!c) return null;
      await putComment({ ...c, project: m.project, manual: true });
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
    case 'saveProject':
      return saveProject(m.project);
    case 'removeProject':
      await removeProject(m.id);
      return true;
    case 'setPin':
      await chrome.storage.local.set({ pin: m.project });
      return true;
    case 'setNote':
      await putNote({ ...m.note, updatedAt: new Date().toISOString() });
      chrome.runtime.sendMessage({ t: 'note', page: m.note.page }).catch(() => {});
      return true;
    case 'blob':
      return dataUrl(m.sha);
    case 'count':
      if (sender.tab?.id != null && !(await recState()).on) await chrome.action.setBadgeText({ tabId: sender.tab.id, text: m.n ? String(m.n) : '' });
      if (sender.tab?.id != null) await chrome.action.setBadgeBackgroundColor({ color: '#f86517' });
      return true;
    case 'user':
      return user();
    case 'setUser':
      await chrome.storage.local.set({ user: m.name.trim().slice(0, 40) });
      return true;
    case 'rec': {
      const tabId = m.tabId ?? sender.tab?.id ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
      if (tabId == null) return { error: '녹화할 탭이 없습니다.' };
      return toggleRec(tabId);
    }
    case 'recState':
      return recState();
  }
}

chrome.runtime.onMessage.addListener((m: ToWorker & { to?: string }, sender, reply) => {
  if (m.to || !('t' in m)) return false; // offscreen 으로 가는 것 · 방송
  handle(m, sender).then(reply, (e: Error) => reply({ error: e.message }));
  return true;
});

/* 테스트(스모크)가 service worker 에서 부른다 — 아이콘 · 단축키를 누를 수 없으므로 */
Object.assign(self, { __terr: { enableSite, disableSite, toggleRec, sites, list: commentsOf, all: allComments, note: getNote, settings } });
