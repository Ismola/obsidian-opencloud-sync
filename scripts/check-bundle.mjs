import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const bundle=readFileSync('main.js','utf8');
const imports=[...bundle.matchAll(/require\(["']([^"']+)["']\)/g)].map(match=>match[1]);
assert.deepEqual([...new Set(imports)],['obsidian'],'Runtime imports must be limited to Obsidian.');
assert.ok(!bundle.includes('process.env.'),'No environment variables in runtime bundle.');
console.log('PASS: browser bundle has only the Obsidian runtime dependency.');
