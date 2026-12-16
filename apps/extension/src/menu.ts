/// <reference types="chrome" />
/* 툴바 아이콘 오른쪽 클릭 메뉴 — 이 사이트에서 켜기 / 끄기 · 녹화 시작 / 멈추기. 페이지 오른쪽 클릭 메뉴 — 녹화 시작 / 멈추기
 *
 * 메뉴로 부르면 크롬이 그 탭의 녹화(tabCapture)를 허락한다 — 패널의 ● 와 달리 탭 고르기 창 없이 바로 녹화된다.
 *
 * 항목은 둘(켜기 · 끄기)이고 지금 탭에 맞는 것만 보인다. 누른 항목의 id 로 무엇을 할지 바로 안다 —
 * service worker 가 막 깨어나 상태를 아직 모를 때도 권한 묻기를 사용자 동작 안에서(await 앞에서) 부를 수 있다.
 * 주소를 못 읽으면(탭이 막 열림) 켜기를 보인다(누르면 activeTab 으로 주소를 안다). */
import { errText, logged, quiet as quietMsg, warn } from './log';

export interface SiteMenuDeps {
  isEnabled(origin: string): Promise<boolean>;
  enable(origin: string, tabId: number): Promise<void>;
  disable(origin: string, tabId: number): Promise<void>;
  /** 녹화 켜기 / 멈추기 — 그 탭 */
  rec(tabId: number): Promise<void>;
  recording(): Promise<boolean>;
}

const ON = 'terr-site-on';
const OFF = 'terr-site-off';
const REC = 'terr-rec';
const REC_PAGE = 'terr-rec-page';
const ITEMS = [
  { id: ON, title: '이 사이트에서 켜기' },
  { id: OFF, title: '이 사이트에서 끄기' },
] as const;
const WEB = ['http://*/*', 'https://*/*'];
const PAGE_CONTEXTS = ['page', 'selection', 'link', 'image', 'video', 'frame'] as ['page', 'selection', 'link', 'image', 'video', 'frame'];
const recTitle = (on: boolean) => (on ? '녹화 멈추기' : '녹화 시작');

const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};
const isWeb = (origin: string) => /^https?:/.test(origin);
/** 메뉴 만들기 · 고치기의 끝 — 같은 id 다시 만들기(워커가 다시 깨어남) · 없는 항목은 늘 생긴다. 그 밖의 것은 남긴다 */
const quiet = () => {
  const e = chrome.runtime.lastError;
  if (e && !/duplicate id|Cannot find menu item/i.test(e.message ?? '')) warn('메뉴', e.message);
};

export function initSiteMenu(deps: SiteMenuDeps): void {
  /** 마지막으로 메뉴에 적용한 상태 — 스모크가 읽는다 */
  let shown: { item: typeof ON | typeof OFF; enabled: boolean; origin: string; rec?: string } = { item: ON, enabled: true, origin: '' };
  let seq = 0;

  const apply = (s: typeof shown) => {
    shown = s;
    chrome.contextMenus.update(ON, { visible: s.item === ON, enabled: s.enabled }, quiet);
    chrome.contextMenus.update(OFF, { visible: s.item === OFF }, quiet);
  };

  /** 지금 창의 지금 탭에 맞춘다. 늦게 끝난 이전 호출은 버린다 */
  async function refresh(): Promise<void> {
    const n = ++seq;
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(logged('메뉴 — 지금 탭 읽기', [] as chrome.tabs.Tab[]));
    const url = tab?.url ?? tab?.pendingUrl;
    const origin = originOf(url ?? '');
    let next: typeof shown;
    if (url === undefined) next = { item: ON, enabled: tab != null, origin: '' }; // 주소를 못 읽는다
    else if (!isWeb(origin)) next = { item: ON, enabled: false, origin };
    else next = { item: (await deps.isEnabled(origin).catch(logged('메뉴 — 켠 사이트인지 읽기', false, origin))) ? OFF : ON, enabled: true, origin };
    const rec = recTitle(await deps.recording().catch(logged('메뉴 — 녹화 상태 읽기', false)));
    if (n !== seq) return;
    apply(next);
    shown.rec = rec;
    for (const id of [REC, REC_PAGE]) chrome.contextMenus.update(id, { title: rec }, quiet);
  }
  const sync = () => void refresh().catch(logged('메뉴 고치기', undefined));

  const create = () => {
    for (const it of ITEMS) chrome.contextMenus.create({ id: it.id, title: it.title, contexts: ['action'], visible: it.id === ON }, quiet);
    chrome.contextMenus.create({ id: REC, title: recTitle(false), contexts: ['action'] }, quiet);
    chrome.contextMenus.create({ id: REC_PAGE, title: recTitle(false), contexts: PAGE_CONTEXTS, documentUrlPatterns: WEB }, quiet);
  };
  chrome.runtime.onInstalled.addListener(() => chrome.contextMenus.removeAll(() => (create(), sync())));
  // service worker 가 다시 깨어날 때 — 항목은 남아 있다(같은 id 오류는 삼킨다). 없어졌으면 다시 생긴다
  create();
  sync();

  chrome.tabs.onActivated.addListener(sync);
  chrome.tabs.onUpdated.addListener((_id, info, tab) => {
    if (tab.active && (info.url !== undefined || info.status === 'complete')) sync();
  });
  chrome.windows.onFocusChanged.addListener((w) => {
    if (w !== chrome.windows.WINDOW_ID_NONE) sync();
  });
  // 패널 · 단축키로 켜고 끈 것, 권한이 바뀐 것도
  chrome.storage.onChanged.addListener((ch, area) => {
    if ((area === 'local' && 'sites' in ch) || (area === 'session' && 'rec' in ch)) sync();
  });
  chrome.permissions.onAdded.addListener(sync);
  chrome.permissions.onRemoved.addListener(sync);

  function click(id: string | number, tab?: chrome.tabs.Tab): void {
    if ((id === REC || id === REC_PAGE) && tab?.id != null) return void deps.rec(tab.id).catch(logged('메뉴 — 녹화', undefined, { tabId: tab.id, url: tab.url })).finally(sync);
    if ((id !== ON && id !== OFF) || tab?.id == null) return;
    const tabId = tab.id;
    const known = originOf(tab.url ?? '');
    // 권한 묻기는 사용자 동작 안에서만 된다 — await 앞에서 바로. 이미 있으면 묻지 않고 바로 true
    const asked = id === ON && isWeb(known) ? chrome.permissions.request({ origins: [`${known}/*`] }).catch(logged('메뉴 — 사이트 권한 묻기', false, known)) : null;
    void (async () => {
      const origin = known || originOf((await chrome.tabs.get(tabId).catch(quietMsg('메뉴 — 탭 읽기', tabId)))?.url ?? '');
      if (!isWeb(origin)) return;
      if (id === ON) {
        await asked; // 거절해도 이번에는 켜진다(activeTab)
        await deps.enable(origin, tabId);
      } else await deps.disable(origin, tabId);
    })()
      .catch((e) => warn(id === ON ? '메뉴 — 이 사이트에서 켜기' : '메뉴 — 이 사이트에서 끄기', errText(e), { tabId, url: tab.url }))
      .finally(sync);
  }
  chrome.contextMenus.onClicked.addListener((info, tab) => click(info.menuItemId, tab));

  /* 스모크가 service worker 에서 부른다 — 툴바 메뉴를 누를 수 없으므로 */
  Object.assign(self, { __terrMenu: { shown: () => shown, refresh, click: (item: 'on' | 'off' | 'rec' | 'rec-page', tab: chrome.tabs.Tab) => click({ on: ON, off: OFF, rec: REC, 'rec-page': REC_PAGE }[item], tab) } });
}
