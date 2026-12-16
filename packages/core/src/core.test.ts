import { describe, expect, it } from 'vitest';
import { decodeBlob, encFor, encodeBlob, sha256, toBase64, toBase64Parts, typeFor } from './codec';
import { displayNo, moveAnnotation, newDoc, nextScreenId, setField } from './doc';
import { isManna, parseManna, referencedShas, scriptSafeJs, serializeManna, serializeMannaParts } from './manna-file';
import type { Annotation, BlobStore, MannaDoc, Screen, ScreenVersion } from './types';
import { absolutize, buildIndex, cssRefs, entryUrlOf, lookup, pkgPath, pkgUrl, rewriteCss, rewriteSrcset } from './vfs';

const enc = new TextEncoder();
const dec = new TextDecoder();

describe('vfs', () => {
  it('패키지 경로와 외부 URL 을 같은 규칙으로 푼다', () => {
    const base = pkgUrl('index.html');
    expect(absolutize('data/ad7.js', base)).toBe('https://pkg.manna/data/ad7.js');
    expect(absolutize('./data/ad7.js?v=2', base)).toBe('https://pkg.manna/data/ad7.js?v=2');
    expect(absolutize('/img/a.png', pkgUrl('pages/sub.html'))).toBe('https://pkg.manna/img/a.png');
    expect(absolutize('../woff2/x.woff2', 'https://cdn.example.com/a/css/x.css')).toBe('https://cdn.example.com/a/woff2/x.woff2');
    expect(absolutize('data:image/png;base64,AAA', base)).toBeNull();
    expect(absolutize('#top', base)).toBeNull();
  });

  it('공백·한글 파일 이름도 같은 키가 된다', () => {
    const key = pkgUrl('index - old.html');
    expect(absolutize('index - old.html', pkgUrl('index.html'))).toBe(key);
    expect(pkgPath(pkgUrl('자료/설비 목록.json'))).toBe('자료/설비 목록.json');
  });

  it('쿼리·해시를 떼어 가며 찾는다', () => {
    const m = new Map([['https://pkg.manna/a.js', 'A']]);
    expect(lookup(m, 'https://pkg.manna/a.js?v=3#x')).toBe('A');
    expect(lookup(m, 'https://pkg.manna/b.js')).toBeUndefined();
  });

  it('CSS 의 url() · @import 를 그 CSS 위치 기준으로 바꾼다', () => {
    const css = `@import "theme.css"; .a{background:url('../img/a.png')} .b{background:url(data:x)} @font-face{src:url(fonts/f.woff2)}`;
    const base = pkgUrl('css/main.css');
    const map = (abs: string) => ({ 'https://pkg.manna/css/theme.css': 'blob:1', 'https://pkg.manna/img/a.png': 'blob:2', 'https://pkg.manna/css/fonts/f.woff2': 'blob:3' })[abs];
    const out = rewriteCss(css, base, map);
    expect(out).toContain('@import "blob:1"');
    expect(out).toContain("url('blob:2')");
    expect(out).toContain('url(fonts/f.woff2)'.replace('fonts/f.woff2', 'blob:3'));
    expect(out).toContain('url(data:x)');
    expect(cssRefs(css, base)).toEqual(['https://pkg.manna/img/a.png', 'https://pkg.manna/css/fonts/f.woff2', 'https://pkg.manna/css/theme.css']);
  });

  it('srcset 을 바꾼다', () => {
    const out = rewriteSrcset('a.png 1x, b.png 2x', pkgUrl('index.html'), (abs) => (abs.endsWith('b.png') ? 'blob:b' : undefined));
    expect(out).toBe('a.png 1x, blob:b 2x');
  });

  it('제외한 외부 리소스는 색인에 넣지 않는다', () => {
    const idx = buildIndex({
      v: 1, createdAt: '', entry: 'index.html', viewport: { w: 1, h: 1, fit: 'contain' },
      files: { 'index.html': { sha: 'h', size: 1, type: 'text/html' } },
      external: [{ url: 'https://x/a.css', sha: 'a' }, { url: 'https://x/b.css', sha: 'b', excluded: true }],
    });
    expect([...idx.keys()]).toEqual(['https://pkg.manna/index.html', 'https://x/a.css']);
  });
});

describe('codec', () => {
  it('gzip+base64 와 base64 가 원래 바이트로 돌아온다', async () => {
    const text = enc.encode('Time,Tag\n'.repeat(2000) + '한글 ✓');
    const gz = await encodeBlob(text, 'gz64');
    expect(gz.data.length).toBeLessThan(text.length / 10);
    expect(dec.decode(await decodeBlob(gz))).toBe(dec.decode(text));
    const bin = new Uint8Array(70000).map((_, i) => i % 251);
    expect(await decodeBlob(await encodeBlob(bin, 'b64'))).toEqual(bin);
  });

  it('형식별 인코딩', () => {
    expect(encFor(typeFor('a.woff2'))).toBe('b64');
    expect(encFor(typeFor('a.png'))).toBe('b64');
    expect(encFor(typeFor('data/ad7.js'))).toBe('gz64');
    expect(typeFor('x.JSON?v=1')).toBe('application/json');
  });

  it('sha256', async () => {
    expect(await sha256(enc.encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

function annotation(extra: Partial<Annotation> = {}): Annotation {
  return {
    id: crypto.randomUUID(), version: 1, body: 'b', author: 'a',
    createdAt: new Date().toISOString(), updatedAt: '', replies: [], history: [],
    anchor: { fp: { selector: 'div', tag: 'div', classes: [], attrs: {}, ancestry: [] }, trail: [] },
    ...extra,
  };
}

const V1 = (sha: string, size = 1): ScreenVersion => ({ v: 1, createdAt: '', entry: 'index.html', viewport: { w: 1920, h: 1080, fit: 'contain' }, files: { 'index.html': { sha, size, type: 'text/html' } }, external: [] });

describe('manna-file', () => {
  it('직렬화한 문서를 다시 읽으면 같다', async () => {
    const doc = newDoc('테스트 </script> 문서');
    const blobs: BlobStore = new Map();
    const html = enc.encode('<!doctype html><script>alert("</script>")</script>');
    const sha = await sha256(html);
    const clip = enc.encode('webm');
    const clipSha = await sha256(clip);
    blobs.set(sha, await encodeBlob(html, 'gz64'));
    blobs.set(clipSha, await encodeBlob(clip, 'b64'));
    blobs.set('f'.repeat(64), { enc: 'b64', data: 'AAAA' }); // 쓰이지 않는 블롭은 저장하지 않는다
    const lineSep = String.fromCharCode(0x2028);
    const screen: Screen = {
      id: 'SCR-001', title: '화면', notes: '# 개요\n- [ ] 할 일 </script>',
      annotations: [annotation({ body: `**줄**${lineSep}바꿈 </script><b>`, clips: [{ id: 'c', sha: clipSha, type: 'video/webm', ms: 1000, w: 10, h: 10, author: 'a', at: '' }] })],
      versions: [V1(sha, html.length)],
    };
    doc.screens.push(screen);
    const out = serializeManna(doc, blobs, { js: 'console.log("</script>")', css: 'a{}' });

    expect(out.match(/<\/script>/g)!.length).toBe(1 + 2 + 1); // doc · 블롭 둘 · 런타임 — 나머지는 이스케이프
    expect(out).not.toContain('f'.repeat(64));
    expect(out).not.toContain(lineSep);
    expect(isManna(out)).toBe(true);
    const back = parseManna(out);
    expect(back.doc).toEqual(doc);
    expect(back.blobs.size).toBe(2);
    expect(dec.decode(await decodeBlob(back.blobs.get(sha)!))).toBe(dec.decode(html));
    expect(new Set(referencedShas(doc))).toEqual(new Set([sha, clipSha]));
  });

  it('맨 앞에 AI 가 읽는 법이 있고, 그 순서대로 따라가면 Comment 의 자리를 원본에서 찾는다', async () => {
    const doc = newDoc('가이드 --> 문서');
    const src = enc.encode('<!doctype html>\n<body>\n<div id="tabB">설비 정보</div>\n</body>');
    const sha = await sha256(src);
    const blobs: BlobStore = new Map([[sha, await encodeBlob(src, 'gz64')]]);
    const a = annotation({ title: '탭 이름', anchor: { fp: { id: 'tabB', selector: '#tabB', tag: 'div', classes: [], attrs: {}, ancestry: [] }, trail: [], html: '<div id="tabB">설비 정보</div>' } });
    doc.screens.push({ id: 'SCR-001', title: '화면', notes: '', annotations: [a], versions: [V1(sha, src.length)] });
    const out = serializeManna(doc, blobs, { js: '', css: '' });
    // 1) 문서 맨 앞(doctype 바로 다음)에 주석으로 — 주석은 도중에 끝나지 않는다
    const head = out.slice(0, out.indexOf('<html'));
    expect(head.startsWith('<!doctype html>\n<!--')).toBe(true);
    expect(head).toContain('TERRARIUM-AI-GUIDE');
    const inner = head.slice(head.indexOf('<!--') + 4, head.lastIndexOf('-->'));
    expect(inner).not.toContain('--');
    expect(inner).not.toMatch(/<\/script/i); // 제목에 든 </script> 도 다른 글자로 바뀐다
    expect(head).toContain('SCR-001 "화면"');
    // 2) 가이드가 말하는 대로: manna-doc JSON → annotations → anchor → files[entry].sha 블롭(gz64) → id 를 찾는다
    const json = JSON.parse(/<script type="application\/json" id="manna-doc">([\s\S]*?)<\/script>/.exec(out)![1]!.replace(/\\u003c/g, '<'));
    const c = json.screens[0].annotations[0];
    const v = json.screens[0].versions.find((x: { v: number }) => x.v === c.version);
    const m = new RegExp(`id="manna-blob-${v.files[c.anchor.page ?? v.entry].sha}" data-enc="(gz64|b64)">([^<]*)`).exec(out)!;
    const { gunzipSync } = await import('node:zlib');
    const raw = Buffer.from(m[2]!, 'base64');
    const lines = (m[1] === 'gz64' ? gunzipSync(raw) : raw).toString('utf8').split('\n');
    expect(lines.findIndex((l) => l.includes(`id="${c.anchor.fp.id}"`)) + 1).toBe(3);
    expect(c.anchor.html).toContain('설비 정보');
  });

  it('base64 조각 — 3바이트 경계로 잘라 이어 붙이면 통째로 한 것과 같다(크기 · 조각 크기 모두)', () => {
    for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 31, 1000]) {
      const b = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255);
      for (const part of [1, 2, 3, 4, 6, 7, 9, 64]) expect(toBase64Parts(b, part).join('')).toBe(toBase64(b));
    }
    expect(toBase64Parts(new Uint8Array(0))).toEqual([]);
  });

  it('조각으로 쓴 문서 — 이어 붙이면 한 글로 쓴 것과 같고, 큰 블롭을 조각으로 넣어도 되읽힌다', async () => {
    const doc = newDoc('조각');
    const big = Uint8Array.from({ length: 100_003 }, (_, i) => (i * 7) & 255);
    const sha = await sha256(big);
    doc.screens.push({ id: 'S', title: 's', notes: '', annotations: [annotation({ clips: [{ id: 'c', sha, type: 'video/webm', ms: 1, w: 1, h: 1, author: '', at: '' }] })], versions: [] });
    const whole = serializeManna(doc, new Map([[sha, await encodeBlob(big, 'b64')]]), { js: 'j', css: 'c' });
    const parts = serializeMannaParts(doc, new Map([[sha, { enc: 'b64' as const, data: toBase64Parts(big, 999) }]]), { js: 'j', css: 'c' });
    expect(parts.length).toBeGreaterThan(100);
    expect(parts.join('')).toBe(whole);
    const back = parseManna(parts.join(''));
    expect(await decodeBlob(back.blobs.get(sha)!)).toEqual(big);
  });

  it('답글의 그림 · 영상(옮겨 넣은 Comment) — 블롭까지 담기고 다시 읽으면 같다', async () => {
    const doc = newDoc('답글 그림');
    const shot = enc.encode('jpeg-shot');
    const clip = enc.encode('webm-clip');
    const img = enc.encode('png-img');
    const [sShot, sClip, sImg] = await Promise.all([sha256(shot), sha256(clip), sha256(img)]);
    const blobs: BlobStore = new Map([
      [sShot, await encodeBlob(shot, 'b64')],
      [sClip, await encodeBlob(clip, 'b64')],
      [sImg, await encodeBlob(img, 'b64')],
    ]);
    const a = annotation({
      replies: [
        { id: 'r0', author: '갑', at: '2026-12-01T00:00:00.000Z', body: '예전 답글 — 그림 없음' },
        {
          id: 'r1', author: '을', at: '2026-12-02T00:00:00.000Z', body: '옮긴 Comment', title: '옮긴 제목',
          shot: { sha: sShot, w: 800, h: 500, box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } },
          clips: [{ id: 'k', sha: sClip, type: 'video/webm', ms: 1200, w: 640, h: 360, author: '', at: '2026-12-02T00:00:00.000Z' }],
          images: [{ sha: sImg, type: 'image/png', w: 10, h: 10, name: '그림.png' }],
          from: { id: 'old-c', jira: { key: 'QA-1', url: 'https://x.atlassian.net/browse/QA-1' } },
        },
      ],
    });
    doc.screens.push({ id: 'S', title: 's', notes: '', annotations: [a], versions: [] });
    expect(referencedShas(doc)).toEqual(new Set([sShot, sClip, sImg]));
    const back = parseManna(serializeManna(doc, blobs, { js: '', css: '' }));
    expect(back.doc).toEqual(doc);
    expect(new Set(back.blobs.keys())).toEqual(new Set([sShot, sClip, sImg]));
    expect(dec.decode(await decodeBlob(back.blobs.get(sClip)!))).toBe('webm-clip');
    // 답글의 블롭이 없으면 저장을 멈춘다 — 내보내는 쪽(확장 export.ts)이 먼저 그 자리를 뺀다
    blobs.delete(sImg);
    expect(() => serializeManna(doc, blobs, { js: '', css: '' })).toThrow(/블롭이 없습니다/);
  });

  it('예전 문서 — 답글에 그림 · 영상 칸이 없어도 그대로 읽히고 다시 써도 같다', () => {
    const doc = newDoc('예전');
    doc.screens.push({ id: 'S', title: 's', notes: '', annotations: [annotation({ replies: [{ id: 'r', author: '갑', at: '2026-01-01T00:00:00.000Z', body: '글만' }] })], versions: [] });
    const html = serializeManna(doc, new Map(), { js: '', css: '' });
    // 예전 형식 그대로 — 답글에 새 칸이 생기지 않는다
    expect(html).toContain('"replies":[{"id":"r","author":"갑","at":"2026-01-01T00:00:00.000Z","body":"글만"}]');
    const back = parseManna(html);
    expect(back.doc).toEqual(doc);
    expect(back.doc.screens[0]!.annotations[0]!.replies[0]).not.toHaveProperty('shot');
    expect(referencedShas(back.doc).size).toBe(0);
  });

  it('없는 블롭을 참조하면 저장을 멈춘다', () => {
    const doc = newDoc();
    doc.screens.push({ id: 'S', title: 's', notes: '', annotations: [], versions: [V1('nope')] });
    expect(() => serializeManna(doc, new Map(), { js: '', css: '' })).toThrow(/블롭이 없습니다/);
  });

  it('런타임 안의 닫는 태그를 이스케이프한다', () => {
    expect(scriptSafeJs('a="</script>";b="</SCRIPT>"')).toBe('a="<\\/script>";b="<\\/SCRIPT>"');
  });

  it('Manna 가 아닌 HTML', () => {
    expect(isManna('<html></html>')).toBe(false);
    expect(() => parseManna('<html></html>')).toThrow(/Manna 문서가 아닙니다/);
  });
});

describe('zip', () => {
  it('CRC32 · 중앙 목록 · UTF-8 이름', async () => {
    const { crc32, makeZip } = await import('./zip');
    expect(crc32(enc.encode('123456789'))).toBe(0xcbf43926);
    const z = makeZip([{ path: 'index.html', bytes: enc.encode('<p>hi</p>') }, { path: 'data/설비.js', bytes: enc.encode('x=1') }]);
    const dv = new DataView(z.buffer);
    const end = z.length - 22;
    expect(dv.getUint32(end, true)).toBe(0x06054b50);
    expect(dv.getUint16(end + 10, true)).toBe(2);
    const cd = dv.getUint32(end + 16, true);
    expect(dv.getUint32(cd, true)).toBe(0x02014b50);
    expect(dec.decode(z)).toContain('data/설비.js');
  });
});

describe('doc', () => {
  it('화면 ID', () => {
    const d = newDoc();
    expect(nextScreenId(d)).toBe('SCR-001');
    d.screens.push({ id: 'SCR-007', title: '', notes: '', versions: [], annotations: [] });
    expect(nextScreenId(d)).toBe('SCR-008');
  });

  it('번호는 버전 안의 순서이고, 끌어서 옮기면 바뀐다', () => {
    const s: Screen = { id: 'S', title: '', notes: '', versions: [], annotations: [] };
    const [a, b, c] = [annotation({ body: 'a' }), annotation({ body: 'b' }), annotation({ body: 'c' })];
    const old = annotation({ body: 'old', version: 0 });
    s.annotations.push(a, old, b, c);
    expect([a, b, c].map((x) => displayNo(s, x))).toEqual([1, 2, 3]);
    expect(displayNo(s, old)).toBe(1); // 다른 버전은 따로 센다
    moveAnnotation(s, c.id, 0);
    expect(s.annotations.filter((x) => x.version === 1).map((x) => x.body)).toEqual(['c', 'a', 'b']);
    expect(s.annotations[1]).toBe(old); // 다른 버전 항목의 자리는 그대로
    moveAnnotation(s, c.id, 99);
    expect(s.annotations.filter((x) => x.version === 1).map((x) => x.body)).toEqual(['a', 'b', 'c']);
  });

  it('필드 변경을 기록한다', () => {
    const a = annotation();
    setField(a, 'body', '- [x] 완료', '홍길동');
    setField(a, 'body', '- [x] 완료', '홍길동'); // 같은 값은 기록하지 않는다
    expect(a.body).toBe('- [x] 완료');
    expect(a.history).toHaveLength(1);
    expect(a.history[0]).toMatchObject({ by: '홍길동', field: 'body', from: 'b', to: '- [x] 완료' });
  });

  it('URL 스냅샷 엔트리는 원래 주소 그대로', () => {
    expect(entryUrlOf({ entry: 'index.html' })).toBe('https://pkg.manna/index.html');
    expect(entryUrlOf({ entry: 'https://example.com/app?x=1' })).toBe('https://example.com/app?x=1');
  });
});

describe('merge', () => {
  const mk = () => {
    const d = newDoc();
    d.meta.updatedAt = '2026-10-01T00:00:00.000Z';
    const a = annotation({ body: '원본', updatedAt: '2026-10-01T00:00:00.000Z' });
    d.screens.push({ id: 'S', title: '', notes: '개요', versions: [V1('x')], annotations: [a] });
    return d;
  };

  it('회신본의 새 Comment·답글을 덧붙이고, 원본이 그대로면 본문을 바꾼다', async () => {
    const { mergeDoc } = await import('./merge');
    const base = mk();
    const inc: MannaDoc = JSON.parse(JSON.stringify(base));
    inc.origin = { by: '수신자', at: '2026-10-02T00:00:00.000Z', baseUpdatedAt: base.meta.updatedAt };
    const ia = inc.screens[0].annotations[0];
    ia.body = '수신자가 고침';
    ia.updatedAt = '2026-10-02T00:00:00.000Z';
    ia.replies.push({ id: 'r1', author: '수신자', at: '2026-10-02T00:00:00.000Z', body: '확인' });
    inc.screens[0].annotations.push(annotation({ id: 'n1', body: '새 Comment', author: '수신자' }));
    inc.screens[0].notes = '수신자 개요';
    const r = mergeDoc(base, inc, new Map(), new Map());
    expect(r).toMatchObject({ added: 1, updated: 1, replies: 1, notes: 1, conflicts: [] });
    expect(base.screens[0].annotations.map((a) => a.body)).toEqual(['수신자가 고침', '새 Comment']);
    expect(base.screens[0].notes).toBe('수신자 개요');
  });

  it('회신본이 만든 그룹을 더하고, Comment 를 그 그룹으로 옮긴 것을 따른다', async () => {
    const { mergeDoc } = await import('./merge');
    const base = mk();
    base.meta.groups = [{ id: 'g0', name: 'holding', collapsed: true }];
    const inc: MannaDoc = JSON.parse(JSON.stringify(base));
    inc.origin = { by: '수신자', at: '2026-10-02T00:00:00.000Z', baseUpdatedAt: base.meta.updatedAt };
    inc.meta.groups = [{ id: 'g0', name: '이름을 바꿈' }, { id: 'g1', name: '나중에' }];
    inc.screens[0].annotations[0].group = 'g1';
    inc.screens[0].annotations[0].updatedAt = '2026-10-02T00:00:00.000Z';
    mergeDoc(base, inc, new Map(), new Map());
    expect(base.meta.groups).toEqual([{ id: 'g0', name: 'holding', collapsed: true }, { id: 'g1', name: '나중에' }]);
    expect(base.screens[0].annotations[0].group).toBe('g1');
  });

  it('회신본의 답글 그림 · 영상 — 답글과 블롭을 함께 가져온다', async () => {
    const { mergeDoc } = await import('./merge');
    const base = mk();
    const inc: MannaDoc = JSON.parse(JSON.stringify(base));
    inc.origin = { by: '수신자', at: '2026-10-02T00:00:00.000Z', baseUpdatedAt: base.meta.updatedAt };
    inc.screens[0].annotations[0].replies.push({ id: 'rm', author: '수신자', at: '2026-10-02T00:00:00.000Z', body: '그림 답글', images: [{ sha: 'a'.repeat(64), type: 'image/png', w: 1, h: 1 }], shot: { sha: 'b'.repeat(64), w: 1, h: 1 } });
    const baseBlobs: BlobStore = new Map();
    const incBlobs: BlobStore = new Map([['a'.repeat(64), { enc: 'b64', data: 'AAAA' }], ['b'.repeat(64), { enc: 'b64', data: 'BBBB' }]]);
    mergeDoc(base, inc, baseBlobs, incBlobs);
    expect(base.screens[0].annotations[0].replies.at(-1)!.images![0]!.sha).toBe('a'.repeat(64));
    expect(new Set(baseBlobs.keys())).toEqual(new Set(['a'.repeat(64), 'b'.repeat(64)]));
  });

  it('양쪽이 고쳤으면 원본을 두고 회신본 본문을 답글로 남긴다', async () => {
    const { mergeDoc } = await import('./merge');
    const base = mk();
    const inc: MannaDoc = JSON.parse(JSON.stringify(base));
    inc.origin = { by: '수신자', at: '2026-10-02T00:00:00.000Z', baseUpdatedAt: base.meta.updatedAt };
    inc.screens[0].annotations[0].body = '수신자 본문';
    inc.screens[0].annotations[0].updatedAt = new Date(Date.parse(base.meta.updatedAt) + 1000).toISOString();
    base.screens[0].annotations[0].body = '작성자가 다시 고침';
    base.screens[0].annotations[0].updatedAt = '2026-10-03T00:00:00.000Z';
    base.meta.updatedAt = '2026-10-03T00:00:00.000Z';
    const r = mergeDoc(base, inc, new Map(), new Map());
    expect(r.conflicts).toHaveLength(1);
    expect(base.screens[0].annotations[0].body).toBe('작성자가 다시 고침');
    expect(base.screens[0].annotations[0].replies.at(-1)!.body).toContain('수신자 본문');
  });

  it('예전 판의 초안은 고치지 않은 Comment 로 새 판을 덮지 않는다 — 새 Comment · 답글만 더한다', async () => {
    const { mergeDoc } = await import('./merge');
    const base = mk();
    const old: MannaDoc = JSON.parse(JSON.stringify(base));
    old.origin = { by: '수신자', at: base.meta.updatedAt, baseUpdatedAt: base.meta.updatedAt };
    old.screens[0].annotations[0].replies.push({ id: 'r-new', author: '수신자', at: base.meta.updatedAt, body: '확인했습니다' });
    // 작성자가 그 뒤로 본문을 고치고 화면을 하나 더 넣은 새 판
    base.screens[0].annotations[0].body = '작성자의 새 본문';
    base.screens[0].annotations[0].updatedAt = new Date(Date.parse(base.meta.updatedAt) + 5000).toISOString();
    base.screens.push({ id: 'SCR-009', title: '새 화면', notes: '', versions: base.screens[0].versions, annotations: [] });
    const r = mergeDoc(base, old, new Map(), new Map());
    expect(base.screens[0].annotations[0].body).toBe('작성자의 새 본문');
    expect(base.screens.some((s) => s.id === 'SCR-009')).toBe(true);
    expect(r.replies).toBe(1);
    expect(r.conflicts).toHaveLength(0);
  });

  it('회신본에서 완료한 Comment 는 완료로 합친다', async () => {
    const { mergeDoc } = await import('./merge');
    const base = mk();
    const inc: MannaDoc = JSON.parse(JSON.stringify(base));
    inc.origin = { by: '수신자', at: base.meta.updatedAt, baseUpdatedAt: base.meta.updatedAt };
    const t = new Date(Date.parse(base.meta.updatedAt) + 1000).toISOString();
    inc.screens[0].annotations[0].done = { by: '수신자', at: t };
    inc.screens[0].annotations[0].updatedAt = t;
    mergeDoc(base, inc, new Map(), new Map());
    expect(base.screens[0].annotations[0].done?.by).toBe('수신자');
  });

  it('회신본에서 정한 담당을 합친다', async () => {
    const { mergeDoc } = await import('./merge');
    const base = mk();
    const inc: MannaDoc = JSON.parse(JSON.stringify(base));
    inc.origin = { by: '수신자', at: base.meta.updatedAt, baseUpdatedAt: base.meta.updatedAt };
    inc.screens[0].annotations[0].assignee = '한재준';
    inc.screens[0].annotations[0].updatedAt = new Date(Date.parse(base.meta.updatedAt) + 1000).toISOString();
    mergeDoc(base, inc, new Map(), new Map());
    expect(base.screens[0].annotations[0].assignee).toBe('한재준');
  });

  it('회신본에서 이은 연결을 더한다 — 원본에 없는 Comment 를 가리키면 빼고', async () => {
    const { mergeDoc } = await import('./merge');
    const base = mk();
    const inc: MannaDoc = JSON.parse(JSON.stringify(base));
    inc.origin = { by: '수신자', at: base.meta.updatedAt, baseUpdatedAt: base.meta.updatedAt };
    const ann = base.screens[0].annotations[0].id;
    inc.connections = [
      { id: 'c1', a: { kind: 'comment', screen: 'S', ann }, b: { kind: 'area', screen: 'S', version: 1, box: [0, 0, 10, 10] }, author: '수신자', at: '' },
      { id: 'c2', a: { kind: 'comment', screen: 'S', ann: 'gone' }, b: { kind: 'screen', screen: 'S' }, author: '수신자', at: '' },
    ];
    mergeDoc(base, inc, new Map(), new Map());
    expect(base.connections?.map((c) => c.id)).toEqual(['c1']);
    mergeDoc(base, inc, new Map(), new Map());
    expect(base.connections).toHaveLength(1);
  });

  it('다른 문서는 합치지 않는다', async () => {
    const { mergeDoc } = await import('./merge');
    expect(() => mergeDoc(mk(), mk(), new Map(), new Map())).toThrow(/다른 문서/);
  });
});
