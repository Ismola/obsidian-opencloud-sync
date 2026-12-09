/** Reproduce large-Space discovery against the NAS in an isolated test folder. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { SyncEngine } from '../src/engine';
import { DavClient } from '../src/dav';
import { DEFAULTS } from '../src/types';
import type { State, Transport } from '../src/types';
import { parallel } from '../src/util';
import { MemoryVault } from '../tests/helpers';

process.loadEnvFile('.env');
const env=(name:string):string=>{const value=process.env[name];assert.ok(value,`Missing ${name}`);return value;};
const prefix=env('OPENCLOUD_TEST_PATH');assert.ok(prefix.startsWith('/OpenCloud-Sync-Development-Test'));
const path=prefix+'/.discovery-'+Date.now();
const config={...structuredClone(DEFAULTS),enabled:true,url:env('OPENCLOUD_URL'),spaceId:env('OPENCLOUD_SPACE_ID'),username:env('OPENCLOUD_USERNAME'),remotePath:path};
const password=env('OPENCLOUD_PASSWORD');
const space=config.url.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(config.spaceId);
const authorization='Basic '+Buffer.from(config.username+':'+password).toString('base64');
for(const folder of [prefix,path]) {
  const r=await fetch(space+folder,{method:'MKCOL',headers:{Authorization:authorization},redirect:'error'});assert.ok([201,405].includes(r.status));await r.arrayBuffer();
}
const calls:{method:string;path:string;depth?:string}[]=[];
const transport:Transport=async request=>{
  assert.ok(request.url.startsWith(space+path+'/'));
  calls.push({method:request.method,path:decodeURIComponent(new URL(request.url).pathname).split(path+'/')[1]??'',depth:request.headers.Depth});
  const r=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:'error',signal:AbortSignal.timeout(30000)});
  return {status:r.status,headers:Object.fromEntries(r.headers.entries()),data:await r.arrayBuffer()};
};
const admin=new DavClient(config,password,transport);
console.log('Seeding 96 folders, 2 notes, and 20 ignored image fixtures in an isolated NAS folder.');
await admin.ensureRoot();
await parallel(Array.from({length:96},(_,i)=>`folder-${i}`),4,p=>admin.ensureDirectory(p));
for(const [file,body]of [['first.md','# First note\n'],['folder-95/last.txt','Last note\n']] as const) {
  const r=await admin.request('PUT',file,{},body);assert.ok([201,204].includes(r.status));
}
await parallel(Array.from({length:20},(_,i)=>`image-${i}.png`),4,async p=>{const r=await admin.request('PUT',p,{},'ignored image fixture');assert.ok([201,204].includes(r.status));});
calls.length=0;const local=new MemoryVault();let saved:State|undefined;let stopped=false;const start=performance.now();let firstDownloadMs=0;
const first=new SyncEngine(config,password,local,transport,undefined,async state=>{saved=structuredClone(state);},progress=>{
  if(progress.downloads&&!stopped){stopped=true;firstDownloadMs=Math.round(performance.now()-start);first.stop();}
});
await first.sync();assert.equal(first.progress.phase,'paused');assert.equal(local.text('first.md'),'# First note\n');assert.ok(saved?.discovery);
const firstListings=calls.filter(c=>c.method==='PROPFIND'&&c.depth==='1').length;
assert.equal(firstListings,1);assert.equal(saved!.discovery!.pending.length,96);
console.log(JSON.stringify({firstDownloadMs,foldersListedBeforePause:firstListings,foldersPending:saved!.discovery!.pending.length,paused:true}));
calls.length=0;const resumeStart=performance.now();
const resumed=new SyncEngine(config,password,local,transport,saved,async state=>{saved=structuredClone(state);});
await resumed.sync();assert.equal(resumed.progress.phase,'idle',resumed.progress.error);assert.equal(local.text('folder-95/last.txt'),'Last note\n');
assert.equal(calls.filter(c=>c.path===''&&c.depth==='1').length,0);
assert.equal(calls.some(c=>c.method==='GET'&&c.path.endsWith('.png')),false);
assert.equal(resumed.tree.files.size,2);
const resumeMs=Math.round(performance.now()-resumeStart);
calls.length=0;await resumed.sync();assert.equal(calls.length,1);
const report={version:'0.1.2',date:new Date().toISOString(),target:'Real OpenCloud NAS, isolated development folder; in-memory local vault',folders:96,notes:2,ignoredImages:20,firstDownloadMs,foldersListedBeforePause:firstListings,resumeMs,resumedWithoutRootRelisting:true,remoteImagesDownloaded:0,warmIdleRequests:1,passed:true,limitations:['15,000-folder Space-root regression is synthetic, not a production NAS benchmark.','Physical mobile hardware is not exercised.']};
await mkdir('artifacts',{recursive:true});await writeFile('artifacts/live-discovery.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));
