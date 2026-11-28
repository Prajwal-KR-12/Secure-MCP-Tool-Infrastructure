import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';

await mkdir('dist/web', { recursive: true });
await build({
  entryPoints: ['web/main.tsx'], bundle: true, minify: true, sourcemap: false,
  outfile: 'dist/web/app.js', platform: 'browser', target: ['es2022'],
  define: { 'process.env.NODE_ENV': '"production"' }, jsx: 'automatic'
});
await copyFile('web/index.html', 'dist/web/index.html');
await copyFile('web/icon.svg', 'dist/web/icon.svg');
console.log('Website built. Open http://127.0.0.1:3000 after starting the server.');
