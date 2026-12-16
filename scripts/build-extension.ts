/* 테라리움 크롬 확장 빌드 → out/extension (압축해제된 확장으로 바로 로드된다)
 *
 *   npm run build:ext
 *
 * 진입점마다 단독 IIFE 하나 — content script 는 모듈을 쓸 수 없고, 나머지도 그대로 둔다(같은 모양이 다루기 쉽다).
 * 버전은 테라리움(package.json)과 같다.
 * 내보내기용 문서 런타임은 프로그램과 같은 out/manna 를 넣는다(없으면 먼저 굽는다).
 * manifest 의 key 는 확장 id 를 고정한다(bhaadoofojbmjcmiakniofbdlmofhbgp) — 어느 폴더에 풀어 올려도 같은 확장이라 새 zip 으로 바꿔도 저장한 Comment 가 그대로다. 개인키는 두지 않는다(웹스토어는 자기 키를 쓴다).
 * 끝에 out/terrarium-extension-<버전>.zip 도 만든다 — 다른 사람에게 보내는 것. 받은 사람은 풀어서 그 폴더를 로드한다. */
import { execSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { makeZip } from '../packages/core/src/zip';

const ROOT = resolve('.');
const SRC = join(ROOT, 'apps/extension');
const OUT = join(ROOT, 'out/extension');
const alias = [
  { find: '@core', replacement: join(ROOT, 'packages/core/src') },
  { find: '@manna', replacement: join(ROOT, 'packages/manna/src') },
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

for (const name of ['background', 'content', 'trace', 'offscreen', 'panel']) {
  await build({
    configFile: false,
    logLevel: 'warn',
    resolve: { alias },
    build: {
      outDir: OUT,
      emptyOutDir: false,
      target: 'es2022',
      minify: true,
      reportCompressedSize: false,
      lib: { entry: join(SRC, 'src', `${name}.ts`), formats: ['iife'], name: `terr_${name}`, fileName: () => `${name}.js` },
    },
  });
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
const manifest = JSON.parse(readFileSync(join(SRC, 'manifest.json'), 'utf8'));
manifest.version = pkg.version;
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
for (const f of ['panel.html', 'panel.css', 'offscreen.html']) copyFileSync(join(SRC, 'src', f), join(OUT, f));
for (const f of ['icon-64.png', 'icon-256.png']) copyFileSync(join(ROOT, 'apps/bethlehem/resources', f), join(OUT, f));
const RT = join(ROOT, 'out/manna');
if (!existsSync(join(RT, 'manna-runtime.js'))) execSync('npm run build:manna --silent', { stdio: 'inherit', cwd: ROOT });
for (const f of ['manna-runtime.js', 'manna-runtime.css']) copyFileSync(join(RT, f), join(OUT, f));

const ZIP = join(ROOT, 'out', `terrarium-extension-${pkg.version}.zip`);
const files = readdirSync(OUT).sort().map((f) => ({ path: f, bytes: new Uint8Array(readFileSync(join(OUT, f))) }));
writeFileSync(ZIP, makeZip(files));
console.log(`확장 → ${OUT} (v${pkg.version}) · 보낼 zip → ${ZIP}`);
