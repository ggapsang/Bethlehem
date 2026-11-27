/* 성능 측정 — 작성 프로그램(Electron)에서 무거운 3D 화면을 띄우고 잰다.
 *
 *   npm run build && npx tsx tests/perf/bench.ts [이름표]
 *
 *   1) 일반 웹      : 같은 화면을 프로그램 밖 보통 창(file://)으로 — 비교 기준
 *   2) 가만히       : 테라리움 안에서 화면만 돌 때
 *   3) 타자 중      : Comment 본문에 120자를 칠 때 — 키 하나가 화면에 반영되기까지(Event Timing), 화면 프레임
 *   4) 타자 뒤 6초  : 자동 저장이 도는 동안
 *   5) 노트 타자 중 : 오른쪽 패널의 자유 노트에 칠 때
 *
 * 결과는 out/perf/<이름표>.json. 같은 컴퓨터에서 고치기 전 · 뒤를 나란히 비교한다.
 *
 *   --url        같은 화면을 로컬 http 로 내놓고 URL 화면(webview)으로
 *   --screen-cpu 화면 프로세스에서 시간을 많이 쓰는 함수
 *   --keep-doc   측정용 문서를 다시 만들지 않는다 · PERF_BIG=8000000 이면 35MB 문서
 *   --doc <파일> 실제 문서의 사본으로 (URL 화면이 들어 있으면 그 사이트에 접속한다)
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Frame, Page } from 'playwright-core';
import { launchApp, nextOpen, tempDir, until, wait } from '../smoke/lib';
import { DOC, OUTDIR, SRC, type Frames, type Latency, makeDoc, profile, readFrames, readLatency, resetFrames, resetLatency, topFunctions } from './common';

const label = process.argv[2] ?? 'run';

const TEXT = '측정용 문장을 칩니다 typing latency check 0123456789 ';
const TYPED = (TEXT + TEXT).slice(0, 80);
/** 프레임 세기 — 측정용이 아닌 실제 문서의 화면에 넣는다 */
const COUNTER = `(() => { if (window.__perf) return; const P = { frames: [], start: performance.now() }; let last = 0;
  const raf = (window.__terrNativeRaf || requestAnimationFrame).bind(window);
  const tick = () => { raf(tick); const t = performance.now(); if (last) P.frames.push(t - last); last = t; }; raf(tick);
  window.__perf = { reset() { P.frames = []; P.start = performance.now(); }, read() { return { frames: P.frames.slice(), span: performance.now() - P.start }; } }; })()`;
/** 맨 글 상자 — 앱의 편집기 · 상태 갱신 없이 키 → 화면 반영만 */
const BOX = `(() => { const t = document.createElement('textarea'); t.id = 'perf-box'; t.style.cssText = 'position:fixed;left:20px;bottom:20px;width:300px;height:60px;z-index:99999'; document.body.appendChild(t); })()`;

async function main() {
  mkdirSync(OUTDIR, { recursive: true });
  const docArg = process.argv.indexOf('--doc');
  let DOCFILE = DOC;
  if (docArg > 0) {
    // 실제 문서 — 사본으로 연다 (자동 저장이 원본을 건드리지 않게)
    DOCFILE = join(OUTDIR, 'real.terr.html');
    cpSync(resolve(process.argv[docArg + 1]), DOCFILE);
  } else if (!process.argv.includes('--keep-doc')) makeDoc();
  const urlArg = process.argv.includes('--url');
  const ud = tempDir('perf-ud');
  const { app, page } = await launchApp(ud, [OUTDIR]);
  page.setDefaultTimeout(20000);
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    w.setBounds({ x: 40, y: 40, width: 1600, height: 960 });
    w.focus();
  });
  await page.waitForSelector('.modal input');
  await page.fill('.modal input', '측정');
  await page.click('.modal button[type=submit]');

  const out: Record<string, unknown> = { label, at: new Date().toISOString() };
  out.gpu = await app.evaluate(async ({ app: a }) => {
    const st = a.getGPUFeatureStatus();
    const info = (await a.getGPUInfo('basic')) as { gpuDevice?: { active?: boolean; vendorId?: number; deviceId?: number }[] };
    return { webgl2: st.webgl2, gpu_compositing: st.gpu_compositing, rasterization: st.rasterization, devices: info.gpuDevice?.map((d) => `${d.active ? '*' : ''}${(d.vendorId ?? 0).toString(16)}:${(d.deviceId ?? 0).toString(16)}`) };
  });
  console.log('GPU', JSON.stringify(out.gpu));

  /* 1) 일반 웹 — 같은 화면을 보통 창으로 */
  await app.evaluate(({ BrowserWindow }, url) => {
    const w = new BrowserWindow({ x: 40, y: 40, width: 1600, height: 960, show: true, title: 'plain' });
    w.loadURL(url);
  }, pathToFileURL(join(SRC, 'index.html')).href);
  const plain = (await until(async () => app.windows().find((p) => p.url().startsWith('file:') && p.url().includes('scene3d')), 10000))!;
  await plain.waitForFunction('!!window.__perf');
  await wait(2000);
  await resetFrames(plain);
  await wait(5000);
  out.web = await readFrames(plain);
  // 같은 창에서 글 상자에 타자 — 보통 브라우저에서 3D 화면을 띄워 둔 채 칠 때
  await plain.evaluate(BOX);
  await plain.click('#perf-box');
  await resetLatency(plain);
  await resetFrames(plain);
  await plain.keyboard.type(TYPED, { delay: 50 });
  out.webTyping = { frames: await readFrames(plain), ui: await readLatency(plain, TYPED.length) };
  await plain.close();

  /* 문서 열기 */
  await page.bringToFront();
  let f: Frame | Page;
  if (urlArg) {
    // URL 화면 — 같은 3D 화면을 로컬 http 로 내놓고 URL 로 연다 (webview, 별도 프로세스)
    const http = await import('node:http');
    const { readFile } = await import('node:fs/promises');
    const srv = http.createServer(async (q, res) => {
      const p = join(SRC, decodeURIComponent((q.url ?? '/').split('?')[0]).replace(/^\/$/, '/index.html'));
      try {
        const b = await readFile(p);
        res.writeHead(200, { 'content-type': p.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript' });
        res.end(b);
      } catch {
        res.writeHead(404).end();
      }
    }).listen(0);
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    await page.click('.welcome button:has-text("URL 열기")');
    await page.fill('.modal input', `http://127.0.0.1:${port}/index.html`);
    await page.click('.modal button[type=submit]');
    f = (await until(async () => {
      for (const w of app.windows()) if (w.url().includes(`127.0.0.1:${port}`) && (await w.evaluate('!!window.__perf').catch(() => false))) return w;
      return null;
    }, 30000))!;
    if (!f) throw new Error('URL 화면이 뜨지 않았습니다');
    // Comment 하나 — 타자 칠 곳 (Ctrl 로 집어 단다)
    await page.waitForTimeout(1500);
  } else {
    await nextOpen(app, DOCFILE);
    await page.click('.welcome button:has-text("문서 열기")');
    f = (await until(async () => {
      for (const fr of page.frames()) {
        if (fr === page.mainFrame()) continue;
        if (await fr.evaluate('!!window.__perf').catch(() => false)) return fr;
        if (docArg > 0 && (await fr.evaluate('!!window.__manna || !!document.body').catch(() => false))) {
          await fr.evaluate(COUNTER);
          return fr;
        }
      }
      return null;
    }, 30000))!;
    if (!f) throw new Error('화면이 뜨지 않았습니다');
  }
  await page.waitForSelector('.cards > .card', { timeout: urlArg ? 3000 : 20000 }).catch(() => null);
  await wait(3000);

  out.canvas = await f.evaluate("(() => { const c = document.querySelector('canvas'); return c ? { w: c.width, h: c.height, dpr: devicePixelRatio } : null; })()").catch(() => null);

  /* 2) 가만히 */
  await resetLatency(page);
  await resetFrames(f);
  await wait(5000);
  out.idle = { frames: await readFrames(f), ui: await readLatency(page, 0) };

  /* 2b) 테라리움 창에 맨 글 상자 — 앱 코드 없이 같은 스레드만 나눌 때 */
  await page.evaluate(BOX);
  await page.click('#perf-box');
  await resetLatency(page);
  await resetFrames(f);
  await page.keyboard.type(TYPED, { delay: 50 });
  out.box = { frames: await readFrames(f), ui: await readLatency(page, TYPED.length) };
  await page.evaluate("document.getElementById('perf-box').remove()");

  if (process.argv.includes('--screen-cpu')) console.log((await topFunctions(page, f, 3000)).join(String.fromCharCode(10)));

  /* 2c) 가만히 있을 때 UI 스레드가 무엇에 쓰이나 — 화면 스크립트 · 테라리움 · 그리기 */
  out.cpuIdle = await profile(page, () => wait(3000));

  /* 3) Comment 본문에 타자 */
  if (await page.$('.cards > .card')) {
    await page.click('.cards > .card >> nth=0');
    const body = page.locator('.body-editor .cm-content').first();
    await body.click();
    await page.keyboard.press('End');
    await wait(800);
    await resetLatency(page);
    await resetFrames(f);
    const typed = TYPED;
    const t0 = Date.now();
    out.cpuTyping = await profile(page, () => page.keyboard.type(typed, { delay: 50 }));
    const typingMs = Date.now() - t0;
    out.typing = { frames: await readFrames(f), ui: await readLatency(page, typed.length), ms: typingMs };

    /* 4) 타자 뒤 — 자동 저장 */
    await resetFrames(f);
    await wait(6000);
    out.after = { frames: await readFrames(f), ui: await readLatency(page, 0) };
  }

  /* 5) 자유 노트에 타자 */
  await page.keyboard.press('Escape');
  await wait(300);
  const notesHead = page.locator('.notes .section-head').first();
  if (await notesHead.count()) {
    const ed = page.locator('.notes-editor .cm-content').first();
    if (!(await ed.isVisible().catch(() => false))) await notesHead.click();
    if (await ed.isVisible().catch(() => false)) {
      await ed.click();
      await wait(500);
      await resetLatency(page);
      await resetFrames(f);
      await page.keyboard.type(TYPED, { delay: 50 });
      out.notes = { frames: await readFrames(f), ui: await readLatency(page, TYPED.length) };
    }
  }

  out.docBytes = readFileSync(DOCFILE).length;
  writeFileSync(join(OUTDIR, `${label}.json`), JSON.stringify(out, null, 2));
  print(out);
  await app.close();
}

function print(o: Record<string, unknown>) {
  const row = (name: string, x: { frames?: Frames; ui?: Latency } | Frames | undefined) => {
    if (!x) return;
    const fr = ('frames' in x ? x.frames : x) as Frames | undefined;
    const ui = 'ui' in x ? x.ui : undefined;
    console.log(
      `${name.padEnd(10)} 화면 ${fr ? `${String(fr.fps).padStart(5)}fps p95 ${String(fr.p95).padStart(5)}ms 최악 ${String(fr.worst).padStart(4)}ms 끊김 ${String(fr.janky).padStart(4)}%` : ''}` +
        (ui ? ` | UI 키 ${ui.keys ? `p95 ${ui.p95}ms 최악 ${ui.worst}ms 느린키 ${ui.slowKeys}/${ui.keys}` : '-'} 긴작업 ${ui.longTasks}개 ${ui.longTotal}ms(최대 ${ui.longWorst})` : ''),
    );
  };
  console.log(`\n[${o.label}] 문서 ${(Number(o.docBytes) / 1e6).toFixed(1)}MB`);
  row('일반 웹', o.web as Frames);
  row('웹 글상자', o.webTyping as never);
  row('테라 글상자', o.box as never);
  row('가만히', o.idle as never);
  row('Comment타자', o.typing as never);
  row('타자 뒤 6초', o.after as never);
  row('노트 타자', o.notes as never);
  if (o.cpuIdle) console.log('UI 스레드 CPU(가만히 3초)', JSON.stringify(o.cpuIdle));
  if (o.cpuTyping) console.log('UI 스레드 CPU(Comment 타자)', JSON.stringify(o.cpuTyping));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
