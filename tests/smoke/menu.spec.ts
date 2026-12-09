/* 크롬 확장 스모크 — 툴바 아이콘 오른쪽 클릭 메뉴(이 사이트에서 켜기 / 끄기) */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { check, launchExt, until, wait, type ExtCtx, type Spec } from './lib';

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
function serve(dir: string): Promise<{ url: string; server: Server }> {
  const root = resolve(dir);
  const server = createServer((req, res) => {
    const p = normalize(join(root, decodeURIComponent((req.url ?? '/').split('?')[0])));
    const f = p.startsWith(root) && existsSync(p) && statSync(p).isDirectory() ? join(p, 'index.html') : p;
    if (!f.startsWith(root) || !existsSync(f)) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[extname(f).toLowerCase()] ?? 'application/octet-stream' });
    createReadStream(f).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, server })));
}

type Shown = { item: string; enabled: boolean; origin: string };
type Menu = { shown(): Shown; refresh(): Promise<void>; click(item: 'on' | 'off', tab: chrome.tabs.Tab): void };

const shown = (e: ExtCtx) =>
  e.sw.evaluate(async () => {
    const m = (self as unknown as { __terrMenu?: Menu }).__terrMenu;
    if (!m) return null;
    await m.refresh();
    return m.shown();
  });
const click = (e: ExtCtx, item: 'on' | 'off', origin: string) =>
  e.sw.evaluate(async ([it, o]) => {
    const t = (await chrome.tabs.query({})).find((x) => x.url?.startsWith(o));
    (self as unknown as { __terrMenu: Menu }).__terrMenu.click(it, t!);
  }, [item, origin] as const);
const sites = (e: ExtCtx) => e.sw.evaluate(async () => ((await chrome.storage.local.get('sites')).sites as string[] | undefined) ?? []);

export const menuSpecs: Spec[] = [
  {
    name: 'ext-menu',
    kind: 'ext',
    files: [/^apps\/extension\/(manifest\.json|src\/(menu|background)\.ts)$/, /^tests\/smoke\/menu\.spec\.ts$/],
    async run() {
      const { url: SITE, server } = await serve('example/proto');
      const e = await launchExt();
      e.ctx.on('close', () => server.close());
      const page = await e.ctx.newPage();
      await page.goto(SITE, { waitUntil: 'load' });
      await page.bringToFront();
      await wait(800);
      const origin = new URL(SITE).origin;

      const s0 = await shown(e);
      if (!s0) return check('메뉴가 있다', false, 'background.ts 가 initSiteMenu 를 부르지 않는다');
      check('끈 사이트 — 켜기', s0.item === 'terr-site-on' && s0.enabled && s0.origin === origin, JSON.stringify(s0));

      await click(e, 'on', origin);
      check('켜기를 누르면 켜진다', !!(await until(async () => (await sites(e)).includes(origin), 5000)));
      const s1 = await until(async () => ((await shown(e))?.item === 'terr-site-off' ? true : null), 3000);
      check('켠 사이트 — 끄기', !!s1, JSON.stringify(await shown(e)));

      await click(e, 'off', origin);
      check('끄기를 누르면 꺼진다', !!(await until(async () => !(await sites(e)).includes(origin), 5000)));
      check('끈 뒤 — 켜기', (await shown(e))?.item === 'terr-site-on');

      // 패널 · 단축키로 켠 것도 따라간다
      await e.sw.evaluate(async (o) => chrome.storage.local.set({ sites: [o] }), origin);
      check('다른 데서 켜도 끄기', !!(await until(async () => ((await shown(e))?.item === 'terr-site-off' ? true : null), 3000)));

      // 주소를 읽을 수 있는 웹 아닌 페이지 — 확장 자기 페이지 (about: · chrome: 은 tabs 권한 없이 주소를 못 읽는다)
      await page.goto(`chrome-extension://${e.id}/panel.html`);
      const s2 = await until(async () => {
        const s = await shown(e);
        return s && !s.enabled ? s : null;
      }, 3000);
      check('웹 페이지가 아니면 누를 수 없다', !!s2, JSON.stringify(await shown(e)));
    },
  },
];
