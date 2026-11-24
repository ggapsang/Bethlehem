/* 문서 하나의 무게 — 되돌리기 스냅샷(JSON) · 자동 저장(HTML 직렬화)에 드는 시간 */
import { readFileSync } from 'node:fs';
import { parseManna, serializeManna } from '../../packages/core/src';
const html = readFileSync(process.argv[2], 'utf8');
let t = performance.now();
const { doc, blobs } = parseManna(html);
const parse = performance.now() - t;
t = performance.now();
const json = JSON.stringify(doc);
const stringify = performance.now() - t;
t = performance.now();
for (let i = 0; i < 5; i++) serializeManna(doc, blobs, { js: 'x', css: 'y' });
const ser = (performance.now() - t) / 5;
const anns = doc.screens.reduce((n, s) => n + s.annotations.length, 0);
const vers = doc.screens.reduce((n, s) => n + s.versions.length, 0);
console.log({ htmlMB: +(html.length / 1e6).toFixed(1), docJsonKB: Math.round(json.length / 1e3), screens: doc.screens.length, versions: vers, comments: anns, blobs: blobs.size, parseMs: Math.round(parse), stringifyMs: +stringify.toFixed(1), serializeMs: Math.round(ser) });
