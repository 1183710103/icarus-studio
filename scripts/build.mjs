import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { monacoChinese } from './monaco-zh-cn.mjs';

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
await Promise.all([
  build({
    entryPoints: { main: 'src/app/main.ts', preload: 'src/app/preload.ts' },
    bundle: true, platform: 'node', target: 'node22', format: 'cjs',
    outExtension: { '.js': '.cjs' }, external: ['electron'], outdir: 'dist',
  }),
  build({
    entryPoints: {
      renderer: 'src/app/renderer.ts',
      'editor-worker': 'node_modules/monaco-editor/esm/vs/editor/editor.worker.js',
      'sim-worker': 'src/sim-worker.ts',
      'layout-worker': 'src/layout-worker.ts',
      'index-worker': 'src/app/index-worker.ts',
      'vcd-worker': 'src/app/vcd-worker.ts',
    },
    bundle: true, platform: 'browser', target: 'chrome130', format: 'iife', outdir: 'dist',
    loader: { '.ttf': 'file', '.png': 'file' }, legalComments: 'linked',
    plugins: [monacoChinese()],
  }),
  cp('src/app/index.html', 'dist/index.html'),
  cp('node_modules/elkjs/lib/elk-worker.min.js', 'dist/elk-worker.js'),
  cp('build/icon.svg', 'dist/icon.svg'),
  cp('build/icon.png', 'dist/icon.png'),
  cp('build/icon.ico', 'dist/icon.ico'),
]);
