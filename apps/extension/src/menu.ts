/// <reference types="chrome" />
/* 툴바 아이콘 오른쪽 클릭 메뉴 — 이 사이트에서 켜기 / 끄기
 *
 * 항목은 둘(켜기 · 끄기)이고 지금 탭에 맞는 것만 보인다. 누른 항목의 id 로 무엇을 할지 바로 안다 —
 * service worker 가 막 깨어나 상태를 아직 모를 때도 권한 묻기를 사용자 동작 안에서(await 앞에서) 부를 수 있다.
 * tabs 권한이 없어 권한 없는 사이트의 주소는 읽지 못한다 — 그때는 켜기를 보인다(누르면 activeTab 으로 주소를 안다). */

export interface SiteMenuDeps {
  isEnabled(origin: string): Promise<boolean>;
  enable(origin: string, tabId: number): Promise<void>;
  disable(origin: string, tabId: number): Promise<void>;
}

const ON = 'terr-site-on';
const OFF = 'terr-site-off';
const ITEMS = [
  { id: ON, title: '이 사이트에서 켜기' },
  { id: OFF, title: '이 사이트에서 끄기' },
] as const;

const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};
const isWeb = (origin: string) => /^https?:/.test(origin);
const quiet = () => void chrome.runtime.lastError; // 없는 항목 · 같은 id 다시 만들기 — 오류를 삼킨다

export function initSiteMenu(deps: SiteMenuDeps): void {
  /** 마지막으로 메뉴에 적용한 상태 — 스모크가 읽는다 */
  let shown: { item: typeof ON | typeof OFF; enabled: boolean; origin: string } = { item: ON, enabled: true, origin: '' };
  let seq = 0;

  const apply = (s: typeof shown) => {
    shown = s;
    chrome.contextMenus.update(ON, { visible: s.item === ON, enabled: s.enabled }, quiet);
    chrome.contextMenus.update(OFF, { visible: s.item === OFF }, quiet);
  };

  /** 지금 창의 지금 탭에 맞춘다. 늦게 끝난 이전 호출은 버린다 */
  async function refresh(): Promise<void> {
    const n = ++seq;
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [] as chrome.tabs.Tab[]);
    const url = tab?.url ?? tab?.pendingUrl;
    const origin = originOf(url ?? '');
    let next: typeof shown;
    if (url === undefined) next = { item: ON, enabled: tab != null, origin: '' }; // 주소를 못 읽는다
    else if (!isWeb(origin)) next = { item: ON, enabled: false, origin };
    else next = { item: (await deps.isEnabled(origin).catch(() => false)) ? OFF : ON, enabled: true, origin };
    if (n === seq) apply(next);
  }
  const sync = () => void refresh();

  const create = () => {
    for (const it of ITEMS) chrome.contextMenus.create({ id: it.id, title: it.title, contexts: ['action'], visible: it.id === ON }, quiet);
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
    if (area === 'local' && 'sites' in ch) sync();
  });
  chrome.permissions.onAdded.addListener(sync);
  chrome.permissions.onRemoved.addListener(sync);

  function click(id: string | number, tab?: chrome.tabs.Tab): void {
    if ((id !== ON && id !== OFF) || tab?.id == null) return;
    const tabId = tab.id;
    const known = originOf(tab.url ?? '');
    // 권한 묻기는 사용자 동작 안에서만 된다 — await 앞에서 바로. 이미 있으면 묻지 않고 바로 true
    const asked = id === ON && isWeb(known) ? chrome.permissions.request({ origins: [`${known}/*`] }).catch(() => false) : null;
    void (async () => {
      const origin = known || originOf((await chrome.tabs.get(tabId).catch(() => null))?.url ?? '');
      if (!isWeb(origin)) return;
      if (id === ON) {
        await asked; // 거절해도 이번에는 켜진다(activeTab)
        await deps.enable(origin, tabId);
      } else await deps.disable(origin, tabId);
    })()
      .catch(() => {})
      .finally(sync);
  }
  chrome.contextMenus.onClicked.addListener((info, tab) => click(info.menuItemId, tab));

  /* 스모크가 service worker 에서 부른다 — 툴바 메뉴를 누를 수 없으므로 */
  Object.assign(self, { __terrMenu: { shown: () => shown, refresh, click: (item: 'on' | 'off', tab: chrome.tabs.Tab) => click(item === 'on' ? ON : OFF, tab) } });
}
