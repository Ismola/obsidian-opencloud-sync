import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import type {App} from 'obsidian';
import type {ObsidianVault as VaultType} from '../src/local';
// Bundle the real adapter with only Obsidian's runtime object identities stubbed.
// Filesystem contents and the visible index are deliberately independent.
const compiled=await build({stdin:{contents:"export {ObsidianVault} from './src/local';export {TFile,TFolder} from 'obsidian';",resolveDir:process.cwd()},bundle:true,format:'esm',write:false,plugins:[{name:'obsidian-identities',setup(api){api.onResolve({filter:/^obsidian$/},()=>({path:'obsidian',namespace:'stub'}));api.onLoad({filter:/.*/,namespace:'stub'},()=>({contents:"export class TFile{constructor(path){this.path=path}};export class TFolder{constructor(path){this.path=path;this.children=[]}};export const normalizePath=x=>x;"}));}}]});
const runtime=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0]!.text).toString('base64'));
interface Item{path:string;children?:Item[]}
function fixture(config='.obsidian'){
  const files=new Set<string>(),folders=new Set<string>(),index=new Map<string,Item>();let deletes=0;
  const addFolder=(path:string)=>{let current='';for(const part of path.split('/')){current=current?current+'/'+part:part;folders.add(current);if(!index.has(current))index.set(current,new runtime.TFolder(current));}};
  const add=(path:string)=>{if(path.includes('/'))addFolder(path.slice(0,path.lastIndexOf('/')));files.add(path);index.set(path,new runtime.TFile(path));};
  const remove=(path:string)=>{for(const p of [...files,...folders])if(p===path||p.startsWith(path+'/')){files.delete(p);folders.delete(p);index.delete(p);}for(const item of index.values())if(item.children)item.children=item.children.filter(child=>child.path!==path);};
  const adapter={exists:async(path:string)=>files.has(path)||folders.has(path),list:async(path:string)=>{const parent=(p:string)=>p.includes('/')?p.slice(0,p.lastIndexOf('/')):'';return {files:[...files].filter(p=>parent(p)===path),folders:[...folders].filter(p=>parent(p)===path)};},remove:async(path:string)=>remove(path),rmdir:async(path:string)=>remove(path)};
  const vault={configDir:config,adapter,getAbstractFileByPath:(path:string)=>index.get(path)??null,delete:async(item:Item)=>{assert.ok(item.path!==config&&!item.path.startsWith(config+'/'));deletes++;remove(item.path);},trash:async(item:Item)=>remove(item.path)};
  const local=new runtime.ObsidianVault({vault} as unknown as App,()=>{}) as VaultType;
  return {local,files,folders,index,vault,add,addFolder,get deletes(){return deletes;}};
}
test('physical emptiness plus stale mobile children is retryable, while hidden contents are retained',async()=>{
  const f=fixture();f.addFolder('old');f.index.get('old')!.children!.push(new runtime.TFile('old/moved.md'));
  assert.equal(await f.local.removeEmptyFolder('old'),'retry');assert.ok(f.folders.has('old'));
  f.index.get('old')!.children=[];f.add('old/.hidden');assert.equal(await f.local.removeEmptyFolder('old'),false);
  f.files.delete('old/.hidden');f.index.delete('old/.hidden');assert.equal(await f.local.removeEmptyFolder('old'),true);
});
test('an unindexed physical empty folder and delayed trash completion retain their cleanup job',async()=>{
  const f=fixture();f.addFolder('old');const item=f.index.get('old')!;f.index.delete('old');assert.equal(await f.local.removeEmptyFolder('old'),'retry');
  f.index.set('old',item);f.vault.trash=async()=>{};assert.equal(await f.local.removeEmptyFolder('old'),'retry');
});
test('fresh physical cleanup preserves nested configuration only, including hidden configuration files',async()=>{
  const f=fixture('Settings/Obsidian');f.add('Settings/Obsidian/plugins/plugin/data.json');f.add('Settings/Obsidian/.secret');f.add('Settings/discard.bin');f.add('.hidden/old');f.index.delete('.hidden');f.index.delete('.hidden/old');f.addFolder('old/deep');
  await f.local.resetContent(()=>false,()=>{});assert.deepEqual([...f.files].sort(),['Settings/Obsidian/.secret','Settings/Obsidian/plugins/plugin/data.json']);
  assert.ok(f.folders.has('Settings'));assert.equal(f.folders.has('old'),false);assert.equal(f.folders.has('.hidden'),false);
});
test('completion cleanup keeps restored files and removes offline arrivals without touching their parents',async()=>{
  const f=fixture();f.add('.obsidian/config');f.add('Notes/keep.md');f.add('Notes/offline.bin');f.addFolder('unused');
  await f.local.resetContent(()=>false,()=>{},new Set(['Notes/keep.md']));assert.deepEqual([...f.files].sort(),['.obsidian/config','Notes/keep.md']);assert.ok(f.folders.has('Notes'));assert.equal(f.folders.has('unused'),false);
});
test('fresh cleanup cancellation stops before any file is deleted',async()=>{
  const f=fixture();f.add('keep.md');await assert.rejects(f.local.resetContent(()=>true,()=>{}),/paused/);assert.equal(f.deletes,0);assert.ok(f.files.has('keep.md'));
});
