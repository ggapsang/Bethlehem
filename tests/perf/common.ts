/* 성능 측정 공통 — 측정용 3D 문서 만들기 · 화면 프레임 · UI 입력 지연 · CPU 프로필 (bench.ts · rec.ts) */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Frame, Page } from 'playwright-core';
import { parseManna, serializeManna } from '../../packages/core/src';
import type { Annotation } from '../../packages/core/src';
import { wait } from '../smoke/lib';

export const OUTDIR = resolve('out/perf');
export const SRC = join(OUTDIR, 'scene3d');
export const DOC = join(OUTDIR, 'scene3d.terr.html');

/* ── 문서 만들기 — 3D 화면 + 큰 데이터 파일(실제 문서 크기) + Comment 40개 ─────────────── */
export function makeDoc(): void {
  rmSync(SRC, { recursive: true, force: true });
  mkdirSync(join(SRC, 'data'), { recursive: true });
  cpSync(resolve('tests/perf/fixtures/scene3d/index.html'), join(SRC, 'index.html'));
  // 섞인 숫자 — 압축이 잘 안 되는 큰 데이터 (실제 문서처럼 20MB 안팎이 되게)
  let r = 7;
  const parts: string[] = [];
  for (let i = 0; i < Number(process.env.PERF_BIG ?? 2_400_000); i++) {
    r = (r * 1103515245 + 12345) % 2147483648;
    parts.push(String(r % 1000003));
  }
  writeFileSync(join(SRC, 'data', 'big.js'), `window.__big=[${parts.join(',')}];\n`);
  execFileSync(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), 'scripts/bake.ts', SRC, DOC, '--title', '성능 측정'], { stdio: 'pipe' });

  const html = readFileSync(DOC, 'utf8');
  const { doc, blobs } = parseManna(html);
  const s = doc.screens[0];
  const at = new Date().toISOString();
  const fp = (i: number) => ({ id: `row-${i}`, selector: `#row-${i}`, tag: 'div', classes: ['row'], attrs: { id: `row-${i}` }, ancestry: ['side'] });
  const canvas = { id: 'gl', selector: '#gl', tag: 'canvas', classes: [], attrs: { id: 'gl' }, ancestry: ['wrap'] };
  const anns: Annotation[] = [];
  for (let i = 0; i < 40; i++) {
    const onCanvas = i % 4 === 3;
    anns.push({
      id: `C${i + 1}`,
      version: 1,
      anchor: onCanvas
        ? { fp: canvas, region: { x: (i % 10) / 10, y: ((i * 7) % 10) / 10, w: 0.05, h: 0.05 }, trail: [] }
        : { fp: fp(i), trail: [] },
      title: `측정 Comment ${i + 1}`,
      body: `- [ ] 확인할 것 ${i + 1}\n\n**굵게** 와 *기울임*, 그리고 긴 설명 문장이 몇 줄 들어간다. `.repeat(3),
      author: '측정',
      createdAt: at,
      updatedAt: at,
      replies: [],
      history: [],
    });
  }
  s.annotations = anns;
  const runtime = { js: readFileSync('out/manna/manna-runtime.js', 'utf8'), css: readFileSync('out/manna/manna-runtime.css', 'utf8') };
  writeFileSync(DOC, serializeManna(doc, blobs, runtime));
}

/* ── 재기 ─────────────────────────────────────────────────────────── */
export interface Frames {
  fps: number;
  p50: number;
  p95: number;
  worst: number;
  /** 33ms 를 넘긴 프레임(한 번 이상 건너뜀) 비율 % */
  janky: number;
}
export function frameStats(fr: { frames: number[]; span: number }): Frames {
  const a = [...fr.frames].sort((x, y) => x - y);
  const q = (p: number) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : 0);
  return {
    fps: Math.round((fr.frames.length / fr.span) * 1000 * 10) / 10,
    p50: Math.round(q(0.5) * 10) / 10,
    p95: Math.round(q(0.95) * 10) / 10,
    worst: Math.round(a[a.length - 1] ?? 0),
    janky: Math.round((a.filter((x) => x > 33).length / Math.max(1, a.length)) * 1000) / 10,
  };
}
export const resetFrames = (f: Frame | Page) => f.evaluate('window.__perf.reset()');
export const readFrames = async (f: Frame | Page) => frameStats((await f.evaluate('window.__perf.read()')) as { frames: number[]; span: number });

/** 렌더러(테라리움 UI)의 입력 지연 · 긴 작업 — 측정 구간마다 비운다 */
export const OBSERVE = `(() => {
  if (window.__lat) return;
  window.__lat = { ev: [], lt: [] };
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === 'keydown' || e.name === 'keypress' || e.name === 'input' || e.name === 'keyup') window.__lat.ev.push({ n: e.name, d: e.duration, id: e.interactionId }); }).observe({ type: 'event', durationThreshold: 16, buffered: false });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lat.lt.push(e.duration); }).observe({ type: 'longtask', buffered: false });
})()`;
export interface Latency {
  keys: number;
  /** 16ms 를 넘긴 키 입력 수(Event Timing 은 16ms 미만은 남기지 않는다) */
  slowKeys: number;
  p95: number;
  worst: number;
  longTasks: number;
  longTotal: number;
  longWorst: number;
}
export async function readLatency(page: Page, keys: number): Promise<Latency> {
  const L = (await page.evaluate('(() => { const x = window.__lat; window.__lat = { ev: [], lt: [] }; return x; })()')) as { ev: { n: string; d: number; id: number }[]; lt: number[] };
  // 한 번의 키 입력(interactionId)마다 가장 긴 것
  const per = new Map<number, number>();
  for (const e of L.ev) if (e.n === 'keydown' || e.n === 'keypress' || e.n === 'keyup') per.set(e.id || Math.random(), Math.max(per.get(e.id) ?? 0, e.d));
  const ds = [...per.values()].sort((a, b) => a - b);
  // 16ms 밑의 키는 기록되지 않는다 — 전체 키 수로 백분위를 잡는다 (안 남은 것은 16ms 미만)
  const q = (p: number) => {
    const idx = Math.floor(keys * p) - (keys - ds.length);
    return idx < 0 ? 0 : Math.round(ds[Math.min(ds.length - 1, idx)] ?? 0);
  };
  return {
    keys,
    slowKeys: ds.length,
    p95: q(0.95),
    worst: Math.round(ds[ds.length - 1] ?? 0),
    longTasks: L.lt.length,
    longTotal: Math.round(L.lt.reduce((a, b) => a + b, 0)),
    longWorst: Math.round(Math.max(0, ...L.lt)),
  };
}
export async function resetLatency(page: Page) {
  await page.evaluate(OBSERVE);
  await page.evaluate('window.__lat = { ev: [], lt: [] }');
}

/** 화면 프로세스의 CPU — 자기 시간이 큰 함수 (화면이 따로 프로세스일 때만) */
export async function topFunctions(page: Page, f: Frame | Page, ms: number): Promise<string[]> {
  const cdp = await ('mainFrame' in f ? f.context().newCDPSession(f) : page.context().newCDPSession(f)).catch(() => null);
  if (!cdp) return ['(같은 프로세스)'];
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
  await cdp.send('Profiler.start');
  await wait(ms);
  const { profile: p } = (await cdp.send('Profiler.stop')) as { profile: { nodes: { id: number; callFrame: { url: string; functionName: string; lineNumber: number } }[]; samples: number[]; timeDeltas: number[] } };
  await cdp.detach();
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const acc = new Map<string, number>();
  p.samples.forEach((id, i) => {
    const c = byId.get(id)!.callFrame;
    const k = `${c.functionName || '(anon)'}@${c.url.slice(0, 30)}:${c.lineNumber}`;
    acc.set(k, (acc.get(k) ?? 0) + (p.timeDeltas[i] ?? 0) / 1000);
  });
  return [...acc].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${Math.round(v)}ms ${k}`);
}

/** UI 창(렌더러 프로세스 메인 스레드)의 CPU 프로필 — 자기 시간을 출처별로 (ms) */
export async function profile(page: Page, during: () => Promise<unknown>): Promise<Record<string, number>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
  await cdp.send('Profiler.start');
  const t0 = Date.now();
  await during();
  const span = Date.now() - t0;
  const { profile: p } = (await cdp.send('Profiler.stop')) as { profile: { nodes: { id: number; callFrame: { url: string; functionName: string } }[]; samples: number[]; timeDeltas: number[] } };
  await cdp.detach();
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const acc: Record<string, number> = {};
  p.samples.forEach((id, i) => {
    const n = byId.get(id)!;
    const u = n.callFrame.url;
    const fn = n.callFrame.functionName;
    const k = fn === '(idle)' ? 'idle' : fn === '(program)' ? '그리기·기타' : fn === '(garbage collector)' ? 'GC' : /^blob:|about:srcdoc|^$/.test(u) && fn !== '(root)' ? '화면' : /renderer|manna|index-|\.js/.test(u) ? '테라리움' : '기타';
    acc[k] = (acc[k] ?? 0) + (p.timeDeltas[i] ?? 0) / 1000;
  });
  for (const k of Object.keys(acc)) acc[k] = Math.round(acc[k]);
  acc.span = span;
  return acc;
}
