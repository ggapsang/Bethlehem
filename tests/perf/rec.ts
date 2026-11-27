/* 녹화 성능 — 작성 프로그램(Electron)에서 3D 화면을 띄우고, 화면 녹화(긴 녹화) 비트레이트를 바꿔 가며 잰다.
 *
 *   npm run build && npx tsx tests/perf/rec.ts [이름표] [--bps 0,8000000,12000000,16000000] [--sec 10] [--keep-doc]
 *
 *   bps 0 은 지금 앱의 값(크기에 맞춘 비트레이트, bitrateFor). 그 밖의 값은 인코더 설정의 bitrate 만 바꿔 넣는다
 *   (앱 코드는 그대로 — VideoEncoder 를 감싸 configure 를 가로챈다).
 *
 *   녹화 안 함 · 비트레이트마다:
 *     가만히   : 화면 프레임, 프로세스별 CPU(%), 인코더에 들어간 프레임 수(= 녹화 fps) · 나온 바이트(= 실제 Mbps)
 *     글상자   : 테라리움 창에 80자를 칠 때 — 키 하나가 화면에 반영되기까지, 화면 프레임
 *     UI CPU   : 테라리움 창 메인 스레드의 3초 프로필
 *     멈춘 뒤  : 편집기 영상의 4.5초 장면(키프레임 사이 — 화질이 가장 낮은 쪽)을 PNG 로 (out/perf/rec-<이름표>-<bps>.png) — 화질을 눈으로 비교
 *
 * 결과는 out/perf/rec-<이름표>.json. 같은 컴퓨터에서 나란히 비교한다.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Frame, Page } from 'playwright-core';
import { launchApp, nextOpen, tempDir, until, wait } from '../smoke/lib';
import { DOC, OUTDIR, type Frames, type Latency, makeDoc, profile, readFrames, readLatency, resetFrames, resetLatency } from './common';

const args = process.argv.slice(2);
const label = args[0] && !args[0].startsWith('--') ? args[0] : 'run';
const opt = (k: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const BPS = (opt('--bps') ?? '0,8000000,12000000,16000000').split(',').map(Number);
const SEC = Number(opt('--sec') ?? 10);

/** 인코더를 감싼다 — 들어간 프레임 · 나온 바이트를 세고, window.__encBps 가 있으면 bitrate 를 바꿔 넣는다 */
const ENC_HOOK = `(() => {
  if (window.__encHook) return;
  window.__encHook = true;
  const O = window.VideoEncoder;
  window.__enc = { in: 0, out: 0, bytes: 0, keys: 0, qMax: 0, cfg: null };
  window.VideoEncoder = class extends O {
    constructor(init) {
      super({ ...init, output: (c, m) => { const e = window.__enc; e.out++; e.bytes += c.byteLength; if (c.type === 'key') e.keys++; init.output(c, m); } });
    }
    configure(c) {
      const b = window.__encBps;
      const cc = b ? { ...c, bitrate: b } : c;
      window.__enc.cfg = { codec: cc.codec, width: cc.width, height: cc.height, bitrate: cc.bitrate, framerate: cc.framerate };
      return super.configure(cc);
    }
    encode(f, o) { const e = window.__enc; e.in++; e.qMax = Math.max(e.qMax, this.encodeQueueSize); return super.encode(f, o); }
  };
})()`;
const encReset = (page: Page) => page.evaluate('(() => { const e = window.__enc; e.in = 0; e.out = 0; e.bytes = 0; e.keys = 0; e.qMax = 0; })()');
const encRead = (page: Page) => page.evaluate('({ ...window.__enc })') as Promise<{ in: number; out: number; bytes: number; keys: number; qMax: number; cfg: { codec: string; width: number; height: number; bitrate: number; framerate: number } | null }>;

/** 프로세스별 CPU(%) — 지난번 부른 뒤로. UI = 테라리움 창 */
async function cpu(app: ElectronApplication): Promise<Record<string, number>> {
  return app.evaluate(({ app: a, BrowserWindow }) => {
    const ui = BrowserWindow.getAllWindows()[0]?.webContents.getOSProcessId();
    const acc: Record<string, number> = {};
    for (const m of a.getAppMetrics()) {
      const k = m.pid === ui ? 'UI' : m.type === 'Tab' ? '화면' : m.type;
      acc[k] = (acc[k] ?? 0) + m.cpu.percentCPUUsage;
    }
    for (const k of Object.keys(acc)) acc[k] = Math.round(acc[k] * 10) / 10;
    return acc;
  });
}
/** UI 프로세스 메모리(MB) */
const uiMem = (app: ElectronApplication) =>
  app.evaluate(({ app: a, BrowserWindow }) => {
    const ui = BrowserWindow.getAllWindows()[0]?.webContents.getOSProcessId();
    const m = a.getAppMetrics().find((x) => x.pid === ui);
    return m ? Math.round(m.memory.workingSetSize / 1024) : 0;
  });

const TEXT = '측정용 문장을 칩니다 typing latency check 0123456789 ';
const TYPED = (TEXT + TEXT).slice(0, 80);
const BOX = `(() => { if (document.getElementById('perf-box')) return; const t = document.createElement('textarea'); t.id = 'perf-box'; t.style.cssText = 'position:fixed;left:20px;bottom:20px;width:300px;height:60px;z-index:99999'; document.body.appendChild(t); })()`;

interface Run {
  bps: number;
  enc?: { cfg: unknown; fps: number; mbps: number; keys: number; qMax: number; mbPerMin: number };
  idle: Frames;
  cpu: Record<string, number>;
  box: { frames: Frames; ui: Latency };
  uiCpu: Record<string, number>;
  uiMemMB: number;
  video?: { w: number; h: number; dur: number; png: string };
}

async function measure(app: ElectronApplication, page: Page, f: Frame, bps: number | null): Promise<Run> {
  const recOn = bps !== null;
  if (recOn) {
    await page.evaluate(`window.__encBps = ${bps || 0}`);
    await page.click('button[aria-label="화면 녹화"]');
    if (!(await until(() => page.$('.rec-bar'), 10000))) throw new Error('녹화가 시작되지 않았습니다');
    await wait(2000);
    await encReset(page);
  }
  /* 가만히 */
  await cpu(app);
  await resetFrames(f);
  const t0 = Date.now();
  await wait(SEC * 1000);
  const idle = await readFrames(f);
  const c = await cpu(app);
  const span = (Date.now() - t0) / 1000;
  const e = recOn ? await encRead(page) : null;

  /* 글상자에 타자 */
  await page.evaluate(BOX);
  await page.click('#perf-box');
  await resetLatency(page);
  await resetFrames(f);
  await page.keyboard.type(TYPED, { delay: 50 });
  const box = { frames: await readFrames(f), ui: await readLatency(page, TYPED.length) };
  await page.evaluate("document.getElementById('perf-box').remove()");

  const uiCpu = await profile(page, () => wait(3000));
  const uiMemMB = await uiMem(app);
  const run: Run = { bps: bps ?? -1, idle, cpu: c, box, uiCpu, uiMemMB };
  if (e) {
    const mbps = (e.bytes * 8) / span / 1e6;
    run.enc = { cfg: e.cfg, fps: Math.round((e.in / span) * 10) / 10, mbps: Math.round(mbps * 100) / 100, keys: e.keys, qMax: e.qMax, mbPerMin: Math.round(((mbps * 60) / 8) * 10) / 10 };
  }

  if (recOn) {
    await page.click('.rec-bar .rec-stop');
    if (!(await until(() => page.$('.rec-edit .rec-video video'), 15000))) throw new Error('편집기가 열리지 않았습니다');
    // 4.5초 장면 — 키프레임(1초마다) 사이, 화질 비교용 PNG
    const shot = (await page.$eval('.rec-edit .rec-video video', async (el) => {
      const v = el as HTMLVideoElement;
      if (v.readyState < 1) await new Promise((r) => v.addEventListener('loadedmetadata', r, { once: true }));
      v.pause();
      v.currentTime = 4.5;
      await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
      const c = document.createElement('canvas');
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      c.getContext('2d')!.drawImage(v, 0, 0);
      return { w: v.videoWidth, h: v.videoHeight, dur: v.duration, url: c.toDataURL('image/png') };
    })) as { w: number; h: number; dur: number; url: string };
    const png = join(OUTDIR, `rec-${label}-${bps || 'app'}.png`);
    writeFileSync(png, Buffer.from(shot.url.split(',')[1], 'base64'));
    run.video = { w: shot.w, h: shot.h, dur: Math.round(shot.dur * 10) / 10, png };
    // 버리기 (두 번 — '정말 버리기')
    await page.click('.rec-edit-head button:has-text("버리기")');
    await page.click('.rec-edit-head button:has-text("정말 버리기")');
    await until(async () => !(await page.$('.rec-edit')), 10000);
    await wait(1500);
  }
  return run;
}

async function main() {
  mkdirSync(OUTDIR, { recursive: true });
  if (!args.includes('--keep-doc') || !existsSync(DOC)) makeDoc();
  const ud = tempDir('perf-rec-ud');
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

  await nextOpen(app, DOC);
  await page.click('.welcome button:has-text("문서 열기")');
  const f = (await until(async () => {
    for (const fr of page.frames()) if (fr !== page.mainFrame() && (await fr.evaluate('!!window.__perf').catch(() => false))) return fr;
    return null;
  }, 30000))!;
  if (!f) throw new Error('화면이 뜨지 않았습니다');
  await wait(3000);
  await page.evaluate(ENC_HOOK);

  const out: Record<string, unknown> = { label, at: new Date().toISOString(), sec: SEC, dpr: await page.evaluate('devicePixelRatio') };
  out.stage = await page.evaluate("(() => { const r = document.querySelector('.stage-frame, .stage iframe, iframe')?.getBoundingClientRect(); return r ? { w: Math.round(r.width), h: Math.round(r.height) } : null; })()");
  const runs: Run[] = [];
  runs.push(await measure(app, page, f, null));
  print(runs[runs.length - 1]);
  for (const b of BPS) {
    runs.push(await measure(app, page, f, b));
    print(runs[runs.length - 1]);
  }
  out.runs = runs;
  writeFileSync(join(OUTDIR, `rec-${label}.json`), JSON.stringify(out, null, 2));
  console.log(`\n화면 배율 ${out.dpr} · 스테이지 ${JSON.stringify(out.stage)} · 측정 ${SEC}초`);
  await app.close();
}

function print(r: Run) {
  const name = r.bps < 0 ? '녹화 안 함' : r.bps === 0 ? '앱 값' : `${r.bps / 1e6}Mbps`;
  const fr = (x: Frames) => `${String(x.fps).padStart(5)}fps 끊김 ${String(x.janky).padStart(4)}%`;
  console.log(
    `${name.padEnd(8)} 화면 ${fr(r.idle)} | 타자 중 화면 ${fr(r.box.frames)} 키 p95 ${r.box.ui.p95}ms 최악 ${r.box.ui.worst}ms 긴작업 ${r.box.ui.longTasks}개 | CPU ${JSON.stringify(r.cpu)} | UI 메모리 ${r.uiMemMB}MB`,
  );
  if (r.enc) console.log(`         녹화 ${JSON.stringify(r.enc.cfg)} → ${r.enc.fps}fps ${r.enc.mbps}Mbps (분당 ${r.enc.mbPerMin}MB) 키 ${r.enc.keys} 대기열 최대 ${r.enc.qMax} | ${r.video?.w}×${r.video?.h}`);
  console.log(`         UI 스레드 CPU 3초 ${JSON.stringify(r.uiCpu)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
