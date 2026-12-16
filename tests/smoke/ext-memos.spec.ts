/* 크롬 확장 메모 스모크 — memos.ts 를 따로 묶어 확장 사이드 패널 페이지(chrome-extension://…/panel.html)에 올려 본다
 *   추가 · 고르기 · 이름 바꾸기(Enter · Esc) · 저장(500ms · 포커스 잃을 때) · 지우기 · 다른 페이지로 다시 그리기 · 예전 자유 노트 옮기기
 *   라이브 미리보기 — 커서가 있는 줄만 원문, 나머지 줄은 서식
 *
 *   npx tsx tests/smoke/ext-memos.spec.ts      혼자 돌리기 (확장 빌드가 없으면 먼저 빌드)
 *   스모크 묶음에 넣으려면 run.ts 의 all 에 ...extMemoSpecs 를 더한다 */
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Page } from 'playwright-core';
import { build } from 'vite';
import { EXT, check, inSpec, launchExt, results, until, wait, type Spec } from './lib';

const ROOT = resolve('.');
const A = 'https://a.test/x';
const B = 'https://b.test/y';
type Memo = { id: string; title: string; body: string; updatedAt: string };

/** memos.ts → window.terr_memos 로 쓰는 IIFE 한 덩어리 */
async function bundle(): Promise<string> {
  const out = await build({
    configFile: false,
    logLevel: 'warn',
    resolve: { alias: [{ find: '@core', replacement: join(ROOT, 'packages/core/src') }, { find: '@manna', replacement: join(ROOT, 'packages/manna/src') }] },
    build: {
      write: false,
      target: 'es2022',
      minify: false,
      reportCompressedSize: false,
      lib: { entry: join(ROOT, 'apps/extension/src/memos.ts'), formats: ['iife'], name: 'terr_memos', fileName: () => 'memos.js' },
    },
  });
  const o = (Array.isArray(out) ? out[0] : out) as { output: { type: string; code?: string }[] };
  return o.output.find((x) => x.type === 'chunk')!.code!;
}

/** 그 사이트의 메모 — 사이트 열쇠 · 예전 링크 열쇠를 둔 차례대로 (memos.ts 와 같다) */
const memos = (p: Page, page: string) =>
  p.evaluate(async (k) => {
    const site = new URL(k).origin;
    const all = ((await chrome.storage.local.get('memos')).memos ?? {}) as Record<string, Memo[]>;
    const ks = Object.keys(all).filter((x) => new URL(x).origin === site);
    return [...ks.filter((x) => x !== site).sort(), ...ks.filter((x) => x === site)].flatMap((x) => all[x] ?? []);
  }, page);
const tabs = (p: Page) => p.$$eval('#memo-host .memo-tab', (ts) => ts.map((t) => ({ text: t.querySelector('.memo-name')?.textContent ?? '', on: t.classList.contains('is-on') })));
const lines = (p: Page) => p.$$eval('#memo-host .cm-line', (ls) => ls.map((l) => l.textContent ?? ''));
const mount = (p: Page, page: string) => p.evaluate((k) => (window as unknown as { terr_memos: { mountMemos: (h: HTMLElement, p: string) => void } }).terr_memos.mountMemos(document.getElementById('memo-host')!, k), page);

export const extMemoSpecs: Spec[] = [
  {
    name: 'ext-memos',
    kind: 'ext',
    files: [/^apps\/extension\/src\/memos\.ts$/, /^packages\/manna\/src\/ui\/editor\//, /^tests\/smoke\/ext-memos\.spec\.ts$/],
    async run() {
      const code = await bundle();
      const e = await launchExt();
      const p = await e.ctx.newPage();
      p.on('dialog', (d) => void d.accept());
      const warns: string[] = [];
      p.on('console', (m) => void (m.type() === 'warning' && warns.push(m.text())));
      await p.goto(`chrome-extension://${e.id}/panel.html`);
      await wait(300);

      // 예전 자유 노트 하나 (IndexedDB 'terrarium' · notes)
      await p.evaluate(async ([page]) => {
        // 확장이 먼저 열어(시작할 때 고치기 등) 더 높은 판이면 그 판으로 — 낮은 판으로 열면 VersionError
        const have = (await indexedDB.databases()).find((d) => d.name === 'terrarium')?.version ?? 0;
        const db: IDBDatabase = await new Promise((ok, fail) => {
          const r = indexedDB.open('terrarium', Math.max(2, have));
          r.onupgradeneeded = (ev) => {
            if (ev.oldVersion < 1) {
              const c = r.result.createObjectStore('comments', { keyPath: 'id' });
              c.createIndex('page', 'page');
              c.createIndex('project', 'project');
              r.result.createObjectStore('blobs', { keyPath: 'sha' });
            }
            if (ev.oldVersion < 2) r.result.createObjectStore('notes', { keyPath: 'page' });
          };
          r.onsuccess = () => ok(r.result);
          r.onerror = () => fail(r.error);
        });
        await new Promise((ok) => {
          const t = db.transaction('notes', 'readwrite');
          t.objectStore('notes').put({ page, url: page + '?q=1', pageTitle: '옛 페이지', body: '옛 노트', updatedAt: new Date().toISOString() });
          // 모양이 다른 노트(본문 칸 없음) — 이것 하나 때문에 옮기기가 통째로 막히면 안 된다(예전엔 조용히 막혔다)
          t.objectStore('notes').put({ page: page.replace('a.test', 'z.test'), text: '모양이 다른 노트', updatedAt: new Date().toISOString() });
          t.oncomplete = ok;
        });
        db.close();
        await chrome.storage.local.remove(['memos', 'memosMigrated']);
        const h = document.createElement('div');
        h.id = 'memo-host';
        h.style.cssText = 'position:fixed;inset:0 0 auto 0;z-index:9;background:#fff;padding:12px';
        document.body.append(h);
      }, [A] as const);
      await p.evaluate(code);
      await mount(p, A);

      // 옮기기 — "메모 1" 에 옛 노트
      const t0 = await until(async () => ((await tabs(p)).length ? tabs(p) : null), 5000);
      check('모양이 다른 예전 노트 — 그것만 건너뛰고 경고', !!(await until(() => warns.find((w) => w.includes('예전 자유 노트의 본문이 글이 아니라 건너뜀') && w.includes('z.test')) ?? null, 3000)), warns.join(' | '));
      check('옛 자유 노트 → 메모 1', t0?.length === 1 && t0[0]!.text === '메모 1' && t0[0]!.on, JSON.stringify(t0));
      check('메모 1 본문', (await lines(p)).join('\n') === '옛 노트', JSON.stringify(await lines(p)));
      const again = await p.evaluate(() => (window as unknown as { terr_memos: { migrateNotes: () => Promise<number> } }).terr_memos.migrateNotes());
      check('옮기기는 한 번만', again === 0 && (await memos(p, A)).length === 1 && (await p.evaluate(async () => (await chrome.storage.local.get('memosMigrated')).memosMigrated)) === true);

      // + → 메모 2 고르고 쓴다
      await p.click('#memo-host .memo-add');
      const t1 = await until(async () => ((await tabs(p)).length === 2 ? tabs(p) : null), 3000);
      check('+ → 메모 2 를 고른다', t1?.[1]?.text === '메모 2' && t1[1].on && !t1[0]!.on, JSON.stringify(t1));
      await until(() => p.evaluate(() => !!document.activeElement?.closest('#memo-host .cm-content')), 2000);
      await p.keyboard.type('# 제목');
      await p.keyboard.press('Enter');
      await p.keyboard.type('- 항목');
      await p.keyboard.press('Enter'); // 목록을 잇는다
      check('Enter — 목록 표시를 잇는다', (await lines(p))[2] === '- ', JSON.stringify(await lines(p)));
      await p.keyboard.press('Enter'); // 빈 항목 — 목록에서 나온다
      await p.keyboard.type('**굵게** 끝');
      const l1 = await lines(p);
      check('커서 줄(3)만 원문', l1[0] === '제목' && l1[1] === '• 항목' && l1[2] === '**굵게** 끝', JSON.stringify(l1));
      const saved1 = await until(async () => (await memos(p, A)).find((m) => m.title === '메모 2' && m.body.endsWith('끝')), 3000);
      check('쓰면 500ms 뒤 저장', saved1?.body === '# 제목\n- 항목\n**굵게** 끝', JSON.stringify(saved1?.body));

      // 2번째 줄을 누르면 그 줄만 원문
      const box = (await p.$$('#memo-host .cm-line'))[1]!;
      const r = (await box.boundingBox())!;
      await p.mouse.click(r.x + r.width - 4, r.y + r.height / 2);
      await wait(100);
      const l2 = await lines(p);
      const h1 = await p.$eval('#memo-host .cm-line', (l) => l.classList.contains('cm-h1') && !!l.closest('.memo-editor'));
      const strong = await p.$$eval('#memo-host .cm-line', (ls) => Array.from(ls[2]!.querySelectorAll('span')).filter((x) => x.textContent === '굵게').map((x) => getComputedStyle(x).fontWeight).join());
      check('2번째 줄만 원문 · 나머지는 서식', l2[0] === '제목' && l2[1] === '- 항목' && l2[2] === '굵게 끝' && h1 && strong === '700', JSON.stringify({ l2, h1, strong }));
      await p.keyboard.press('End');
      await p.keyboard.type(' 추가');
      await p.click('#memo-host .memo-tabs', { position: { x: 300, y: 5 } }); // 편집기 밖 — 포커스를 잃는다
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const saved2 = await until(async () => (await memos(p, A)).find((m) => m.title === '메모 2' && m.body.includes('추가')), 1500);
      check('포커스를 잃으면 저장 (마크다운 그대로)', saved2?.body === '# 제목\n- 항목 추가\n**굵게** 끝', JSON.stringify(saved2?.body));
      const l3 = (await until(async () => { const v = await lines(p); return v.join('|') === '제목|• 항목 추가|굵게 끝' ? v : null; }, 1500)) ?? (await lines(p));
      check('포커스가 없으면 모든 줄이 서식', l3.join('|') === '제목|• 항목 추가|굵게 끝', JSON.stringify(l3));

      // 여러 줄 붙여 넣기
      await p.click('#memo-host .cm-line >> nth=2');
      await p.keyboard.press('End');
      await p.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', '\n줄 A\n줄 B');
        document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const saved3 = await until(async () => (await memos(p, A)).find((m) => m.body.endsWith('줄 B')), 1500);
      check('여러 줄 붙여 넣기', saved3?.body === '# 제목\n- 항목 추가\n**굵게** 끝\n줄 A\n줄 B', JSON.stringify(saved3?.body));

      // 이름 바꾸기 — 두 번 눌러, Enter 로
      await p.dblclick('#memo-host .memo-tab:nth-of-type(2) .memo-name');
      await p.waitForSelector('#memo-host .memo-input');
      await p.keyboard.press('Control+A');
      await p.keyboard.type('회의 메모');
      await p.keyboard.press('Enter');
      const renamed = await until(async () => (await memos(p, A)).find((m) => m.title === '회의 메모'), 2000);
      check('두 번 눌러 이름 바꾸기 (Enter)', !!renamed && (await tabs(p))[1]?.text === '회의 메모', JSON.stringify(await tabs(p)));
      // Esc — 그대로
      await p.dblclick('#memo-host .memo-tab:nth-of-type(2) .memo-name');
      await p.waitForSelector('#memo-host .memo-input');
      await p.keyboard.type('zzz');
      await p.keyboard.press('Escape');
      await wait(300);
      check('Esc — 이름 그대로', (await tabs(p))[1]?.text === '회의 메모' && !(await memos(p, A)).some((m) => m.title.includes('zzz')));
      // 고르지 않은 탭을 두 번 눌러도 이름 바꾸기
      await p.dblclick('#memo-host .memo-tab:nth-of-type(1) .memo-name');
      check('고르지 않은 탭도 두 번 눌러 이름 칸', !!(await p.waitForSelector('#memo-host .memo-tab:nth-of-type(1) .memo-input', { timeout: 2000 }).catch(() => null)));
      await p.keyboard.press('Escape');
      await wait(100);

      // 고르기 · 지우기
      await p.click('#memo-host .memo-tab:nth-of-type(1) .memo-name');
      await wait(100);
      check('탭을 누르면 그 메모', (await lines(p)).join('\n') === '옛 노트' && (await tabs(p))[0]!.on);
      check('× 는 고른 탭에만', (await p.$$('#memo-host .memo-x')).length === 1 && !!(await p.$('#memo-host .memo-tab.is-on .memo-x')));
      await p.click('#memo-host .memo-tab.is-on .memo-x');
      const left = await until(async () => ((await memos(p, A)).length === 1 ? memos(p, A) : null), 2000);
      check('× → 확인 → 지운다', left?.[0]?.title === '회의 메모' && (await tabs(p)).length === 1 && (await tabs(p))[0]!.on, JSON.stringify(left));

      // 다른 페이지로 다시 그리기
      await mount(p, B);
      await wait(300);
      check('다른 페이지 — 메모 없음', (await tabs(p)).length === 0 && !(await p.$('#memo-host .memo-editor')) && !!(await p.$('#memo-host .memo-add')));
      await p.click('#memo-host .memo-add');
      await until(async () => (await memos(p, B)).length === 1, 2000);
      check('다른 페이지 — 메모 1 부터', (await memos(p, B))[0]?.title === '메모 1');
      await mount(p, A);
      await until(async () => (await tabs(p)).length === 1, 2000);
      check('돌아오면 그 페이지의 메모', (await tabs(p))[0]?.text === '회의 메모' && (await lines(p))[0] === '제목');

      // 탭 끌기 — 셋째 탭을 첫째 앞으로. 저장 차례도 같다, 다시 그려도 그대로
      for (let i = 0; i < 2; i++) {
        await p.click('#memo-host .memo-add');
        await until(async () => (await tabs(p)).length === i + 2, 2000);
      }
      const before3 = (await tabs(p)).map((t) => t.text);
      await p.dragAndDrop('#memo-host .memo-tab:nth-of-type(3) .memo-name', '#memo-host .memo-tab:nth-of-type(1)', { targetPosition: { x: 3, y: 8 } });
      const want = [before3[2], before3[0], before3[1]].join('|');
      const moved = await until(async () => ((await memos(p, A)).map((m) => m.title).join('|') === want ? true : null), 2000);
      check('탭 끌기 — 셋째를 첫째 앞으로 (저장 차례)', !!moved && (await tabs(p)).map((t) => t.text).join('|') === want, `${before3.join('|')} → ${(await memos(p, A)).map((m) => m.title).join('|')}`);
      check('탭 끌기 — + 는 맨 끝', await p.$eval('#memo-host .memo-tabs', (r) => r.lastElementChild?.classList.contains('memo-add') ?? false));
      await mount(p, B);
      await until(async () => (await tabs(p)).length === 1, 2000);
      await mount(p, A);
      await until(async () => (await tabs(p)).length === 3, 2000);
      check('탭 끌기 — 다시 그려도 그 차례', (await tabs(p)).map((t) => t.text).join('|') === want, JSON.stringify(await tabs(p)));

      // 높이 손잡이 — 아래로 120px 끌면 커지고, 다시 그려도 그 높이. 두 번 누르면 내용만큼
      const ed = async () => (await (await p.$('#memo-host .memo-editor'))!.boundingBox())!.height;
      const eh0 = await ed();
      const g = (await (await p.$('#memo-host .memo-grip'))!.boundingBox())!;
      check('높이 손잡이 — 편집기 아래, 글자 없음', !!g && (await p.$eval('#memo-host .memo-grip', (x) => x.textContent === '' && getComputedStyle(x).cursor === 'ns-resize')));
      await p.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
      await p.mouse.down();
      await p.mouse.move(g.x + g.width / 2, g.y + g.height / 2 + 60, { steps: 4 });
      await p.mouse.move(g.x + g.width / 2, g.y + g.height / 2 + 120, { steps: 4 });
      await p.mouse.up();
      const eh1 = await ed();
      const stored = await until(async () => p.evaluate(async () => (await chrome.storage.local.get('memoHeight')).memoHeight as number | undefined), 2000);
      check('높이 손잡이 — 120px 끌면 커진다 · 저장', Math.abs(eh1 - eh0 - 120) <= 4 && Math.abs((stored ?? 0) - eh1) <= 2, `${eh0} → ${eh1} (${stored})`);
      await p.reload();
      await wait(200);
      await p.evaluate(() => {
        const h = document.createElement('div');
        h.id = 'memo-host';
        h.style.cssText = 'position:fixed;inset:0 0 auto 0;z-index:9;background:#fff;padding:12px';
        document.body.append(h);
      });
      await p.evaluate(code);
      await mount(p, A);
      await until(() => p.$('#memo-host .memo-editor'), 3000);
      const eh2 = await ed();
      check('높이 손잡이 — 다시 열어도 그 높이', Math.abs(eh2 - eh1) <= 2, `${eh1} / ${eh2}`);
      await p.dblclick('#memo-host .memo-grip');
      await until(async () => (await p.evaluate(async () => (await chrome.storage.local.get('memoHeight')).memoHeight)) === undefined, 2000);
      check('높이 손잡이 — 두 번 누르면 내용만큼', Math.abs((await ed()) - eh0) <= 2, `${eh0} / ${await ed()}`);
    },
  },
];

// 혼자 돌리기
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!existsSync(join(EXT, 'manifest.json'))) execSync('npm run build:ext --silent', { stdio: 'inherit' });
  const log: string[] = [];
  await inSpec('ext-memos', log, async () => {
    try {
      await extMemoSpecs[0]!.run();
    } catch (err) {
      results.push({ spec: 'ext-memos', name: '실행 중 오류', ok: false, detail: (err as Error).message.split('\n')[0]! });
      log.push(`  ✗ 실행 중 오류 — ${(err as Error).message.split('\n')[0]}`);
    }
  });
  console.log(log.join('\n'));
  const bad = results.filter((x) => !x.ok);
  console.log(`\n${results.length - bad.length}/${results.length} 통과`);
  process.exit(bad.length ? 1 : 0);
}
