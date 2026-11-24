/* 화면 부트 — 폴더 화면 iframe(srcdoc)의 첫 문서에 문자열로 들어가는 단독 IIFE (stage/boot.ts) */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: { alias: { '@core': r('../core/src') } },
  build: {
    outDir: r('../../out/agent'),
    emptyOutDir: false,
    target: 'es2020',
    reportCompressedSize: false,
    lib: { entry: r('./src/stage/boot.ts'), formats: ['iife'], name: 'TerrariumBoot', fileName: () => 'boot.js' },
  },
});
