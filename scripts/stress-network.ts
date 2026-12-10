/** Complex sync over real loopback HTTP; synthetic NAS data, controlled links. */
import assert from 'node:assert/strict';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { SyncEngine } from '../src/engine';
import type { State,Transport } from '../src/types';
import { settings,decode } from '../tests/helpers';
import { IndexedMemoryVault } from './indexed-dav';
import { NetworkFixture,link } from './network-fixture';
import { vaultPaths,vaultBody } from './vault-fixture';
const count=Number(process.env.NETWORK_NOTES??50000),scale=Number(process.env.NETWORK_TIME_SCALE??1);
assert.ok(count>=4000&&count<=100000);assert.ok(scale>0&&scale<=1);
const output=process.env.NETWORK_REPORT??'artifacts/stress-network.json';assert.match(output,/^artifacts\/[a-z0-9.-]+\.json$/);
const lab=new NetworkFixture(),remote=lab.remote,paths=vaultPaths(count).map(path=>'Vault/'+path);
for(let i=0;i<count;i++)remote.set(paths[i]!,vaultBody(i,paths));
for(let i=0;i<20000;i++)remote.set(`Vault/90 Adjuntos/Área ${i%50}/imagen-${i}.png`,'ignored remote image');
const profiles=[link('fiber',1),link('wifi',15,2*1024**2),link('slow-mobile',80,256*1024),link('unstable-mobile',35,512*1024),link('lost-acknowledgements',4,1024**2),link('offline-long',20,1024**2),link('flapping',25,512*1024),link('observer',2)];
for(const p of profiles){p.rttMs*=scale;if(p.bytesPerSecond)p.bytesPerSecond/=scale;}
interface Client {local:IndexedMemoryVault;engine:SyncEngine;transport:Transport;saved?:State;persists:number;calls:number}
const clients:Client[]=profiles.map(p=>({local:new IndexedMemoryVault(),engine:null!,transport:lab.add(p),persists:0,calls:0}));
const make=(c:Client)=>new SyncEngine({...settings(),syncDeletions:true},'fake',c.local,c.transport,c.saved,async state=>{c.saved=structuredClone(state);c.persists++;});
for(const c of clients)c.engine=make(c);
const rounds:Record<string,unknown>[]=[];let stage='start';const start=performance.now();
const beat=setInterval(()=>console.log(JSON.stringify({stage,elapsedSeconds:Math.round((performance.now()-start)/1000),clients:clients.map(c=>({phase:c.engine.progress.phase,pending:c.engine.pending,files:c.local.files.size}))})),15000);beat.unref();
async function round(name:string,active=clients){
  stage=name;const before=clients.map((c,i)=>({calls:profiles[i]!.calls,reads:c.local.reads,moves:c.local.moves,persists:c.persists}));const began=performance.now();
  await Promise.all(active.map(c=>c.engine.sync()));
  const row={name,elapsedMs:Math.round(performance.now()-began),requests:profiles.map((p,i)=>p.calls-before[i]!.calls),localReads:clients.map((c,i)=>c.local.reads-before[i]!.reads),moves:clients.map((c,i)=>c.local.moves-before[i]!.moves),persists:clients.map((c,i)=>c.persists-before[i]!.persists),phases:clients.map(c=>c.engine.progress.phase),pending:clients.map(c=>c.engine.pending)};rounds.push(row);console.log(JSON.stringify(row));
}
async function settle(name:string,active=clients){
  for(let attempt=0;attempt<12;attempt++){await round(name+'_'+attempt,active);if(active.every(c=>c.engine.progress.phase==='idle'))return;}
  assert.fail('Did not converge: '+name+' '+JSON.stringify(active.map(c=>({phase:c.engine.progress.phase,error:c.engine.progress.error,pending:c.engine.pendingDetails}))));
}
function edit(c:Client,path:string,body:string){c.local.set(path,body);c.engine.mark(path);}
function remove(c:Client,path:string){c.local.files.delete(path);c.engine.mark(path);}
async function restart(c:Client){await c.engine.checkpoint();c.engine.stop();await c.engine.flush();c.engine=make(c);}
const named=(prefix:string,n:number)=>Array.from({length:n},(_,i)=>`${prefix}/Área ${i%12}/Proyecto/2026/Nivel 1/Nivel 2/Nota ${i}.${i%5?'md':'txt'}`);
async function equalAll(){
  const expected=[...remote.files].filter(([path])=>clients[0]!.engine.rules.download(path));
  for(const [i,c]of clients.entries()){
    assert.equal(Object.keys(c.engine.state.conflicts).length,0,'Unexpected unresolved conflict client '+i);
    for(const [path,bytes]of expected)assert.equal(c.local.text(path),decode(bytes),'Client '+i+' contents at '+path);
    for(const path of c.local.files.keys())if(c.engine.rules.download(path))assert.ok(remote.files.has(path),'Orphan client '+i+': '+path);
  }
}
await lab.start();
try {
  await settle('prime_large_complex_vault');for(const c of clients)assert.equal(c.local.files.size,count);
  for(const p of profiles)p.prime=false;
  clients[0]!.local.set('Vault/90 Adjuntos/local-only.png','preserve local attachment');
  await round('warm_http');const warm=rounds[rounds.length-1]!;assert.deepEqual(warm.requests,clients.map(()=>1));assert.deepEqual(warm.localReads,clients.map(()=>0));assert.deepEqual(warm.persists,clients.map(()=>0));
  // Clustered working files allow slow links to run against a large warm tree.
  const work=named('Working',360);for(let i=0;i<work.length;i++)remote.set(work[i]!,'original working '+i);
  await settle('import_working_project');
  // Keep one client offline through several server mutations and a restart.
  profiles[5]!.online=false;
  for(let i=0;i<12;i++)edit(clients[5]!,work[i]!,'offline edit '+i);
  for(let i=12;i<20;i++)remove(clients[5]!,work[i]!);
  for(let i=0;i<4;i++)remote.set(work[i]!,'NAS conflicting edit '+i);
  for(let i=0;i<18;i++)edit(clients[6]!,`Local new/Offline/Área ${i%3}/Nota ${i}.md`,'new flapping '+i);
  for(let c=0;c<5;c++)for(let i=0;i<24;i++)edit(clients[c]!,`Local new/Client ${c}/Área ${i%6}/Nota ${i}.md`,'new client '+c+' '+i);
  profiles[3]!.before=8;profiles[3]!.truncated=5;profiles[4]!.after=12;profiles[6]!.before=8;profiles[1]!.overload=4;
  remote.moveFolder('Working','Working moved');
  await round('move_edit_create_with_bad_links',clients.filter((_,i)=>i!==5));
  profiles[6]!.online=false;await round('flapping_client_disconnects',clients.filter((_,i)=>i!==5));
  // Rename/delete/create on the server while the connected clients discover.
  const churn=named('Live churn',600);for(let i=0;i<churn.length;i++)remote.set(churn[i]!,'churn '+i);
  const running=Promise.all(clients.filter((_,i)=>i!==5&&i!==6).map(c=>c.engine.sync()));
  let current='Live churn';for(let i=0;i<6;i++){await delay(30*scale);const next=current==='Live churn'?'Live churn moved':'Live churn';remote.moveFolder(current,next);current=next;}
  for(let i=0;i<120;i++){const path=churn[i]!.replace('Live churn/',current+'/');if(i%3===0)remote.remove(path);else if(i%3===1)remote.set(path,'NAS churn edit '+i);else await remote.transport({method:'MOVE',url:remote.root+path.split('/').map(encodeURIComponent).join('/'),headers:{Destination:remote.root+(path.replace(/\.(md|txt)$/,' — renamed.$1')).split('/').map(encodeURIComponent).join('/'),Overwrite:'F'}});}
  await running;
  // Stabilize the network before checking exact state, leaving both offline.
  for(const p of profiles){p.before=0;p.after=0;p.overload=0;p.truncated=0;}
  await settle('settle_connected',clients.filter((_,i)=>i!==5&&i!==6));
  await restart(clients[5]!);await restart(clients[6]!);profiles[5]!.online=true;profiles[6]!.online=true;
  await settle('restart_and_reconnect_everyone');
  for(let i=4;i<12;i++)assert.equal(decode(remote.files.get(work[i]!.replace('Working/','Working moved/'))!),'offline edit '+i);
  for(let i=12;i<20;i++)assert.equal(remote.files.has(work[i]!.replace('Working/','Working moved/')),false,'Offline deletion must follow its unchanged moved resource');
  const conflicts=Object.values(clients[5]!.engine.state.conflicts);assert.equal(conflicts.length,4);
  for(const conflict of conflicts){assert.ok(conflict.path.startsWith('Working moved/'));assert.ok(clients[5]!.local.text(conflict.copyPath).startsWith('NAS conflicting edit '));}
  await clients[5]!.engine.resolveAll('remote');
  await settle('converge_resolved_conflicts');
  // Local moves/deletes and server deletes are mixed under unequal links.
  for(let i=0;i<40;i++){const from=paths[200+i]!,to='Local renamed/Proyecto/Área '+i%8+'/Nota '+i+'.md';await clients[0]!.local.move(from,to,await clients[0]!.local.read(from));clients[0]!.engine.mark(from);clients[0]!.engine.mark(to);}
  for(let i=300;i<340;i++)remove(clients[1]!,paths[i]!);
  for(let i=400;i<440;i++)remote.remove(paths[i]!);
  await settle('mix_local_moves_and_both_sided_deletes');await settle('propagate_final_deletions');
  for(let i=0;i<64;i++)remote.set('Interrupted bodies/Note '+i+'.md','complete body '+i+' '.repeat(64));
  profiles[3]!.truncated=6;
  for(let attempt=0;attempt<6&&profiles[3]!.truncated;attempt++)await round('truncated_body_batch_'+attempt);
  assert.equal(profiles[3]!.truncated,0,'Truncated response injection was not exercised');
  assert.ok((profiles[3]!.faults.truncated_body??0)>=6);await settle('finish_interrupted_bodies');
  const bulkCount=Number(process.env.NETWORK_MUTATIONS??2000);assert.ok(bulkCount>=240&&bulkCount<=5000);
  const bulk=Array.from({length:bulkCount},(_,i)=>`Bulk batch/Área ${i%80}/Proyecto ${Math.floor(i/80)%10}/Año 2026/Nivel 1/Nivel 2/Nota ${i}.md`);
  for(let i=0;i<bulk.length;i++)remote.set(bulk[i]!,'bulk note '+i);
  await settle('import_large_nested_batch');profiles[5]!.online=false;
  edit(clients[5]!,'Bulk batch/Área 0/New offline.md','new note survives a deleted ancestor');
  clients[0]!.local.set('Bulk batch/Área 0/keep.png','preserve ignored local image');
  remote.moveFolder('Bulk batch','Bulk batch moved');let bulkDeleted=0;
  for(let i=0;i<40;i++)bulkDeleted+=remote.removeFolder('Bulk batch moved/Área '+i).length;
  await settle('mass_folder_move_and_delete_half_the_subtrees',clients.filter((_,i)=>i!==5));
  await restart(clients[5]!);profiles[5]!.online=true;await settle('restart_offline_client_after_mass_deletion');await settle('converge_new_note_from_deleted_ancestor');
  assert.equal(decode(remote.files.get('Bulk batch/Área 0/New offline.md')!),'new note survives a deleted ancestor');
  assert.equal(clients[0]!.local.text('Bulk batch/Área 0/keep.png'),'preserve ignored local image');
  await equalAll();
  const staged=[...remote.files.keys()].filter(path=>path.startsWith('.opencloud-sync/staging/'));
  assert.equal(staged.length,0,'Lost staging PUT acknowledgements must not leak hidden remote files');
  // A stalled response must be pausable; its eventual delivery cannot mutate
  // the abandoned engine. Restart from saved state must converge normally.
  const slow=clients[7]!,hung=paths[450]!;remote.set(hung,'changed while response held');lab.hangClient=7;lab.hangPath=hung;
  const pending=slow.engine.sync();while(!lab.heldCount)await delay(5);const stop=performance.now();slow.engine.stop();await pending;assert.ok(performance.now()-stop<500,'Pause blocked behind a hung response');
  const calls=profiles[7]!.calls;lab.release();await delay(30);assert.equal(profiles[7]!.calls,calls);slow.engine=make(slow);
  await settle('recover_after_hung_response_and_restart');await equalAll();
  await round('final_warm_http');const final=rounds[rounds.length-1]!;assert.deepEqual(final.requests,clients.map(()=>1));assert.deepEqual(final.localReads,clients.map(()=>0));assert.deepEqual(final.persists,clients.map(()=>0));
  assert.equal(clients[0]!.local.text('Vault/90 Adjuntos/local-only.png'),'preserve local attachment');
  assert.equal(remote.calls.some(c=>c.method==='GET'&&c.path.endsWith('.png')),false,'Remote images were downloaded');
  const report={version:JSON.parse(await readFile('manifest.json','utf8')).version,notes:count,clients:clients.length,initialIgnoredFiles:20000,bulkCreated:bulkCount,bulkDeleted,folders:remote.dirs.size-1,maxNoteFolderDepth:Math.max(...paths.map(p=>p.split('/').length-1)),timeScale:scale,profiles:profiles.map(p=>({name:p.name,rttMs:p.rttMs,bytesPerSecond:p.bytesPerSecond,injected:p.faults,maximumConcurrentRequests:p.maximum})),rounds,elapsedMs:Math.round(performance.now()-start),peakRssMiB:Math.round(process.memoryUsage().rss/1024**2),passed:true,limitations:['Synthetic WebDAV model behind real loopback HTTP, not NAS capacity or OS packet loss.','Initial large import is primed without network delays; recorded profile phases use HTTP.','Latency and byte-rate are injected in the server; mobile hardware is not tested.','All names and contents are synthetic.']};
  await mkdir('artifacts',{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log('PASS: complex network, offline deletion, ambiguous commits and eventual convergence.');
} finally {clearInterval(beat);for(const c of clients)c.engine.stop();await lab.close();}
