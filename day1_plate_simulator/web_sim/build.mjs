import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve('.');
const outDir = path.join(root, 'dist');
fs.mkdirSync(outDir, { recursive: true });

const result = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main.js')],
  bundle: true,
  format: 'iife',
  minify: true,
  write: false,
  target: ['es2020'],
});

const jsBundle = result.outputFiles[0].text;
const template = fs.readFileSync(path.join(root, 'src', 'template.html'), 'utf8');
const finalHtml = template.replace('<!-- APP_BUNDLE_PLACEHOLDER -->', () => `<script>${jsBundle}</script>`);

const distPath = path.join(outDir, 'taploc_3d_sim.html');
fs.writeFileSync(distPath, finalHtml, 'utf8');

const sizeKb = (Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1);
console.log(`Built ${distPath} (${sizeKb} KB)`);
