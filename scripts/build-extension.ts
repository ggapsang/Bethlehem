/* 테라리움 크롬 확장 빌드 → out/extension (압축해제된 확장으로 바로 로드된다)
 *
 *   npm run build:ext
 *
 * 진입점마다 단독 IIFE 하나 — content script 는 모듈을 쓸 수 없고, 나머지도 그대로 둔다(같은 모양이 다루기 쉽다).
 * 버전은 테라리움(package.json)과 같다. */
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'vite';

const ROOT = resolve('.');
const SRC = join(ROOT, 'apps/extension');
const OUT = join(ROOT, 'out/extension');
const alias = [
  { find: '@core', replacement: join(ROOT, 'packages/core/src') },
  { find: '@manna', replacement: join(ROOT, 'packages/manna/src') },
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

for (const name of ['background', 'content', 'offscreen', 'panel']) {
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
console.log(`확장 → ${OUT} (v${pkg.version})`);
