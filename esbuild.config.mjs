import esbuild from 'esbuild';
import {readFileSync} from 'node:fs';
const options = {
  entryPoints: ['src/main.ts'], bundle: true, external: ['obsidian'],
  format: 'cjs', target: 'es2020', platform: 'browser', outfile: 'main.js',
  sourcemap: false, minify: false, treeShaking: true,
  banner: { js: '/* OpenCloud Sync — Copyright (c) 2026 Ismola. MIT license.\nSource: https://github.com/ismola/obsidian-opencloud-sync\n\n'+readFileSync('THIRD_PARTY_NOTICES','utf8')+'\n*/' }
};
if (process.argv.includes('--watch')) await (await esbuild.context(options)).watch();
else await esbuild.build(options);
