/** Existing HTTP model: full local reset, interrupted download and nested NAS moves. */
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {SyncEngine} from '../src/engine';
import type {State} from '../src/types';
import {reserved} from '../src/rules';
import {NetworkFixture,link} from './network-fixture';
import {IndexedMemoryVault} from './indexed-dav';
import {vaultPaths} from './vault-fixture';
import {settings} from '../tests/helpers';
const count=Number(process.env.RESET_NOTES??50000),output=process.env.RESET_REPORT??'artifacts/stress-folder-reset-0.1.19.json';assert.ok(count>=500&&count<=100000);assert.match(output,/^artifacts\/[a-z0-9.-]+\.json$/);
const lab=new NetworkFixture(),paths=vaultPaths(count),config=settings();config.syncDeletions=true;
for(const [i,path]of paths.entries())lab.remote.set(path,'# Reset note '+i+'\n');
await lab.start();const started=Date.now();let peak=0;
const beat=setInterval(()=>{peak=Math.max(peak,process.memoryUsage().rss);},100);beat.unref();
const profiles=[link('fast',0),link('interrupted',1)];
const clients=profiles.map(profile=>{const local=new IndexedMemoryVault();let saved:State|undefined,persists=0;const transport=lab.add(profile);const make=()=>new SyncEngine(config,'fake',local,transport,saved,async state=>{saved=structuredClone(state);persists++;});return {profile,local,make,engine:make(),get persists(){return persists;}};});
async function settle(c:typeof clients[number]){for(let i=0;i<15;i++){await c.engine.sync();if(c.engine.progress.phase==='idle')return;assert.notEqual(c.engine.progress.phase,'error',c.engine.progress.error);}assert.fail('Did not settle: '+c.engine.progress.error);}
function verify(c:typeof clients[number]){for(const [path,data]of lab.remote.files)if(!reserved(path))assert.deepEqual(c.local.files.get(path)?.data,data,path);assert.equal(c.engine.pending,0);assert.equal(c.engine.pendingFolders,0);assert.deepEqual(c.engine.state.conflicts,{});}
try{
  // Prepare existing synced clients without network delays; fresh rebuilds use HTTP.
  for(const c of clients){c.profile.prime=true;await settle(c);c.profile.prime=false;for(let i=0;i<2500;i++){c.local.dirs.add('Orphan '+i);c.local.dirs.add('Orphan '+i+'/Deep');}c.local.set('ignored.bin','discard');c.local.set('.obsidian/test-config','keep');await c.engine.beginRecovery(true);}
  const interrupted=clients[1]!,download=interrupted.engine.client.download.bind(interrupted.engine.client);let gets=0;
  interrupted.engine.client.download=async(...args)=>{const body=await download(...args);if(++gets===100)interrupted.engine.stop();return body;};
  await Promise.all(clients.map(c=>c.engine.sync()));assert.equal(interrupted.engine.progress.phase,'paused');
  interrupted.local.set('offline.bin','discard');interrupted.local.dirs.add('Offline orphan');interrupted.engine=interrupted.make();
  await Promise.all(clients.map(settle));for(const c of clients){verify(c);assert.equal(c.local.files.has('ignored.bin'),false);assert.equal(c.local.files.has('offline.bin'),false);assert.equal(c.local.text('.obsidian/test-config'),'keep');assert.ok(![...c.local.dirs].some(path=>path.startsWith('Orphan ')||path==='Offline orphan'));}
  const restoredMs=Date.now()-started;
  const roots=[...new Set(paths.filter(path=>path.includes('/')).map(path=>path.split('/')[0]!))].slice(0,12);
  for(const root of roots)lab.remote.moveFolder(root,'Relocated/'+root);
  let injected=0;
  for(const c of clients){const remove=c.local.removeEmptyFolder.bind(c.local),lagged=new Set<string>();c.local.removeEmptyFolder=async path=>{if(roots.some(root=>path===root||path.startsWith(root+'/'))&&!lagged.has(path)){lagged.add(path);injected++;return 'retry';}return remove(path);};}
  await Promise.all(clients.map(c=>c.engine.sync()));assert.ok(clients.every(c=>c.engine.pendingFolders>0));
  for(const c of clients){c.engine.stop();await c.engine.flush();c.engine=c.make();}
  await Promise.all(clients.map(settle));for(const c of clients){verify(c);for(const root of roots)assert.ok(![...c.local.dirs].some(path=>path===root||path.startsWith(root+'/')));}
  const warm=[];for(const c of clients){c.local.reads=0;const calls=c.profile.calls,persists=c.persists;await settle(c);const result={requests:c.profile.calls-calls,reads:c.local.reads,persists:c.persists-persists};assert.deepEqual(result,{requests:1,reads:0,persists:0});warm.push(result);}
  const report={date:new Date().toISOString(),notes:count,clients:2,orphanFoldersPerClient:5000,interruptedAfterDownloads:gets,movedRoots:roots.length,injectedFolderIndexRetries:injected,restoredMs,elapsedMs:Date.now()-started,peakRssMiB:Math.round(Math.max(peak,process.memoryUsage().rss)/1024**2),warm,passed:true,limitations:['Initial fixture priming bypasses HTTP; full reset downloads and moves use loopback HTTP.','In-memory vault adapters with injected index lag, not physical iPhone hardware.']};
  await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}finally{clearInterval(beat);for(const c of clients){c.engine.stop();await c.engine.flush();}await lab.close();}
