/* 확장 — Comment 에 붙인 그림(Annotation.images)이 테라리움 문서로 그대로 가는지
 *
 *   npx tsx tests/ext-attach.ts
 *
 * 브라우저 없이 도는 부분만: 목록 합치기 · 내보낼 sha · 문서 저장/열기 · 회신본 합치기 · Comment HTML 내보내기.
 * (단추 · 붙여넣기 · 끌어 놓기 · IndexedDB 는 확장 스모크에서) */
import { decodeBlob, encFor, encodeBlob, mergeDoc, newDoc, parseManna, referencedShas, serializeManna, sha256, type Annotation, type BlobStore, type ImageRef } from '@core';
import { imageShas, mergeImages, sameImages } from '../apps/extension/src/attach';
import type { ExtComment } from '../apps/extension/src/shared';

let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
}

// 1×1 PNG
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"/>');

const png: ImageRef = { sha: await sha256(PNG), type: 'image/png', w: 1, h: 1, name: 'a.png' };
const svg: ImageRef = { sha: await sha256(SVG), type: 'image/svg+xml', w: 4, h: 2 };

console.log('순수');
check('mergeImages — 같은 sha 는 한 번, 넣은 차례', JSON.stringify(mergeImages([png], [svg, png]).map((r) => r.sha)) === JSON.stringify([png.sha, svg.sha]));
check('mergeImages — 처음 목록이 없어도', mergeImages(undefined, [png]).length === 1);
check('sameImages', sameImages([png, svg], [png, svg]) && !sameImages([png, svg], [svg, png]) && sameImages(undefined, []));
check('imageShas', JSON.stringify(imageShas({ images: [png, svg] })) === JSON.stringify([png.sha, svg.sha]) && imageShas({}).length === 0);

console.log('내보내기 → 테라리움 문서');
const now = new Date().toISOString();
const ext: ExtComment = {
  id: 'c1', version: 1, title: '그림', body: '본문', images: [png, svg], author: '나', createdAt: now, updatedAt: now, replies: [], history: [],
  page: 'https://ex.com/a', url: 'https://ex.com/a?x=1', project: 'p1',
};
// export.ts 의 toAnnotation 과 같다 — 확장에만 있는 것을 걷는다
const { page: _p, url: _u, pageTitle: _t, project: _j, manual: _m, ...rest } = ext;
const ann: Annotation = { ...rest, version: 1 };
const doc = newDoc('확장');
doc.screens.push({
  id: 'SCR-001', title: 'a', notes: '', annotations: [ann],
  versions: [{ v: 1, createdAt: now, entry: ext.url, source: { url: ext.url, mode: 'site', at: now }, viewport: { w: 1920, h: 1080, fit: 'contain' }, files: {}, external: [] }],
});
const used = referencedShas(doc);
check('referencedShas 가 붙인 그림을 센다', used.has(png.sha) && used.has(svg.sha) && used.size === 2);
check('imageShas ⊂ referencedShas', imageShas(ann).every((s) => used.has(s)));

const blobs: BlobStore = new Map();
blobs.set(png.sha, await encodeBlob(PNG, encFor(png.type)));
blobs.set(svg.sha, await encodeBlob(SVG, encFor(svg.type)));
check('encFor — png 는 b64, svg 는 gz64', encFor(png.type) === 'b64' && encFor(svg.type) === 'gz64');
const html = serializeManna(doc, blobs, { js: '', css: '' });
check('문서에 블롭 두 개', html.includes(`manna-blob-${png.sha}`) && html.includes(`manna-blob-${svg.sha}`));
const back = parseManna(html);
const a2 = back.doc.screens[0]!.annotations[0]!;
check('열면 images 가 그대로', JSON.stringify(a2.images) === JSON.stringify([png, svg]));
const pngBack = await decodeBlob(back.blobs.get(png.sha)!);
const svgBack = await decodeBlob(back.blobs.get(svg.sha)!);
check('블롭 바이트가 그대로', (await sha256(pngBack)) === png.sha && (await sha256(svgBack)) === svg.sha);

console.log('회신본 합치기');
const base = parseManna(html);
const inc = parseManna(html);
const extra = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
const extraRef: ImageRef = { sha: await sha256(extra), type: 'image/svg+xml', w: 1, h: 1 };
inc.doc.screens[0]!.annotations[0]!.images!.push(extraRef);
inc.blobs.set(extraRef.sha, await encodeBlob(extra, 'gz64'));
base.doc.screens[0]!.annotations[0]!.images = [png]; // 원본은 하나만
mergeDoc(base.doc, inc.doc, base.blobs, inc.blobs);
const merged = base.doc.screens[0]!.annotations[0]!.images!.map((i) => i.sha);
check('합치면 그림은 합집합', merged.length === 3 && merged.includes(extraRef.sha) && merged.includes(svg.sha), merged.map((s) => s.slice(0, 6)).join(','));
check('합친 그림의 블롭도 온다', base.blobs.has(extraRef.sha));

console.log('Comment HTML 내보내기(테라리움)');
try {
  const store = await import('../packages/manna/src/store');
  const { commentsHtml } = await import('../packages/manna/src/export-comments');
  for (const [k, v] of back.blobs) store.blobs.set(k, v);
  const out = await commentsHtml(back.doc, back.doc.screens[0]!, [a2], { clips: true });
  check('그림이 data URL 로 들어간다', out.includes('data:image/png;base64,') && out.includes('data:image/svg+xml;base64,'));
  check('JSON 에 그림 수', /"images":2/.test(out));
} catch (e) {
  check('commentsHtml 을 Node 에서 불러오기', false, (e as Error).message);
}

console.log(failed ? `\n실패 ${failed}` : '\n모두 통과');
process.exit(failed ? 1 : 0);
