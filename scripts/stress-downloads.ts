/** Cold root import over real loopback HTTP, including a recompressing proxy. */
import assert from 'node:assert/strict';
import { mkdir,writeFile } from 'node:fs/promises';
import { SyncEngine } from '../src/engine';
import type { State } from '../src/types';
import { settings } from '../tests/helpers';
import { IndexedMemoryVault } from './indexed-dav';
import { link,NetworkFixture } from './network-fixture';
import { vaultPaths,vaultBody } from './vault-fixture';
const count=Number(process.env.DOWNLOAD_NOTES??50000);assert.ok(count>=96&&count<=100000);
const output=process.env.DOWNLOAD_REPORT??'artifacts/stress-downloads.json';assert.match(output,/^artifacts\/[a-z0-9.-]+\.json$/);
const lab=new NetworkFixture(),paths=vaultPaths(count);
const config={...settings(),remotePath:'/',syncDeletions:true};lab.remote.root='https://test.example.com/remote.php/dav/spaces/storage%24space/';
for(let i=0;i<count;i++)lab.remote.set(paths[i]!,vaultBody(i,paths));
for(let i=0;i<10000;i++)lab.remote.set(`90 Adjuntos/Área ${i%50}/imagen-${i}.png`,'ignored image');
const profiles=[link('direct'),link('compressing-proxy'),link('interrupted-import')];
for(const p of profiles){p.prime=false;p.transformDownloads=p.name!=='direct';}
const clients=profiles.map(p=>({local:new IndexedMemoryVault(),engine:null! as SyncEngine,transport:lab.add(p),saved:undefined as State|undefined,stopOnce:p.name==='interrupted-import'}));
const make=(c:typeof clients[number])=>new SyncEngine(config,'fake',c.local,c.transport,c.saved,async state=>{c.saved=structuredClone(state);});
for(const c of clients){c.engine=make(c);const write=c.local.write.bind(c.local);c.local.write=async(...args)=>{await write(...args);if(c.stopOnce&&c.local.files.size>=Math.min(120,count/2)){c.stopOnce=false;c.engine.stop();}};}
const started=performance.now();let peakRss=0;
const beat=setInterval(()=>{peakRss=Math.max(peakRss,process.memoryUsage().rss);console.log(JSON.stringify({stage:'cold_root_http_import',elapsedSeconds:Math.round((performance.now()-started)/1000),clients:clients.map(c=>({phase:c.engine.progress.phase,files:c.local.files.size,pending:c.engine.pending}))}));},15000);beat.unref();
await lab.start();
try {
  // Exercise the modeled failure once: a legacy compressed GET must actually
  // receive weak metadata and transparently decompressed, correct bytes.
  const probe=await clients[1]!.transport({url:lab.remote.root+paths[0]!.split('/').map(encodeURIComponent).join('/'),method:'GET',headers:{'If-Match':lab.remote.tags.get(paths[0]!)!,'Accept-Encoding':'gzip, br'}});
  assert.equal(probe.status,200);assert.ok(probe.headers.etag?.startsWith('W/'));assert.deepEqual(new Uint8Array(probe.data),lab.remote.files.get(paths[0]!));
  await Promise.all(clients.map(c=>c.engine.sync()));
  const paused=clients[2]!;assert.equal(paused.engine.progress.phase,'paused');assert.ok(paused.local.files.size<count);
  const resumedAt=paused.local.files.size;paused.engine=make(paused);await paused.engine.sync();
  for(const c of clients){
    assert.equal(c.engine.progress.phase,'idle',c.engine.progress.error);assert.equal(c.engine.pending,0);assert.equal(c.local.files.size,count);assert.deepEqual(c.engine.state.conflicts,{});
    for(const path of paths)assert.deepEqual(c.local.files.get(path)?.data,lab.remote.files.get(path));
  }
  const measurements=clients.map((c,i)=>({client:profiles[i]!.name,requests:profiles[i]!.calls,downloads:c.engine.progress.downloads,files:c.local.files.size,conflicts:Object.keys(c.engine.state.conflicts).length}));
  for(const [i,c]of clients.entries()){
    const before=profiles[i]!.calls;c.local.reads=0;await c.engine.sync();assert.equal(profiles[i]!.calls-before,1);assert.equal(c.local.reads,0);
  }
  const report={date:new Date().toISOString(),platform:'Node 24, real loopback HTTP with synthetic WebDAV and Brotli-transforming proxy model; no mobile hardware',notes:count,ignoredImages:10000,folders:lab.remote.dirs.size,elapsedMs:Math.round(performance.now()-started),peakRssMiB:Math.round(Math.max(peakRss,process.memoryUsage().rss)/1024**2),resumedAt,legacyTransformedGets:profiles[1]!.faults.transformed_download,measurements,unchangedRequestsPerClient:1,unchangedLocalReads:0,passed:true};
  assert.equal(report.legacyTransformedGets,1);await mkdir('artifacts',{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
} finally {clearInterval(beat);for(const c of clients)c.engine.stop();await lab.close();}
