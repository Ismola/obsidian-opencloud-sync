/** Large selective-reference sync, with real HTTP, binary sizes and three clients. */
import assert from 'node:assert/strict';
import { mkdir,writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { SyncEngine } from '../src/engine';
import type { State } from '../src/types';
import { settings } from '../tests/helpers';
import { ReferenceVault } from './reference-fixture';
import { NetworkFixture,link } from './network-fixture';
import { vaultPaths } from './vault-fixture';
const count=Number(process.env.ATTACHMENT_NOTES??50000),assets=Number(process.env.ATTACHMENT_FILES??4000);
assert.ok(count>=200&&count<=100000&&assets>=100&&assets<=10000);
const output=process.env.ATTACHMENT_REPORT??'artifacts/stress-attachments.json';assert.match(output,/^artifacts\/[a-z0-9.-]+\.json$/);
const lab=new NetworkFixture(),remote=lab.remote,notes=vaultPaths(count);
const extensions='png,jpg,jpeg,gif,webp,avif,svg,bmp,heic,heif,pdf,flac,m4a,mp3,ogg,wav,webm,3gp,mkv,mov,mp4,ogv,zip,exe,csv,docx,unknown'.split(',');
const rows:{path:string;size:number;allowed:boolean;referenced:boolean;source:string;link:string;syntax:string}[]=[];
const declarations=new Map<string,(string|{link:string;resolved?:string})[]>();
const paragraphs=new Map<string,string[]>();
const declare=(source:string,link:string,syntax:string)=>{const list=declarations.get(source)??[];list.push(link);declarations.set(source,list);const text=paragraphs.get(source)??[];text.push(syntax);paragraphs.set(source,text);};
const sizes=[0,1,37,1024,8192,65536,262144];
for(let i=0;i<assets;i++){
  const ext=extensions[i%extensions.length]!,path=`90 Adjuntos/Área ${i%20}/Proyecto ${i%31}/Archivo á ${i}.${ext}`;
  const size=sizes[i%sizes.length]!,source=notes[i%notes.length]!,referenced=i%4!==0;
  const style=i%6,encoded=path.split('/').map(encodeURIComponent).join('/');
  let ref=path,syntax=`![[${path}]]`;
  if(style===1){ref=path+'#page=2|alias';syntax=`[[${ref}]]`;}
  if(style===2){ref='/'+encoded;syntax=`[document](<${ref}>)`;}
  if(style===3){ref=path.slice(path.lastIndexOf('/')+1);syntax=`![[${ref}|400]]`;}
  if(style===4){ref='../'.repeat(source.split('/').length-1)+encoded;syntax=`![attachment](${ref})`;}
  if(style===5){ref=encoded+'#section';syntax=`[attachment](${ref})`;}
  remote.set(path,new Uint8Array(size).fill(i%251));
  if(referenced)declare(source,ref,syntax);
  rows.push({path,size,allowed:true,referenced,source,link:ref,syntax});
}
for(const size of [10*1024**2-1,10*1024**2,10*1024**2+1]){
  const path=`90 Adjuntos/Límites/boundary-${size}.pdf`,source=notes[0]!;remote.set(path,new Uint8Array(size).fill(77));declare(source,path,`[[${path}]]`);
  rows.push({path,size,allowed:true,referenced:true,source,link:path,syntax:`[[${path}]]`});
}
for(let i=0;i<6000;i++)remote.set(`90 Adjuntos/No referenciados/Área ${i%30}/foto-${i}.png`,new Uint8Array(137));
for(const path of ['A/ambiguous.pdf','B/ambiguous.pdf'])remote.set(path,'ambiguous');
declare(notes[0]!,'../../../../../../../../../../outside.pdf','[[../../../../../../../../../../outside.pdf]]');
declare(notes[0]!,'https://external.invalid/photo.png','![](https://external.invalid/photo.png)');
declare('root-reference.md','ambiguous.pdf','[[ambiguous.pdf]]');remote.set('root-reference.md','[[ambiguous.pdf]]');
for(let i=0;i<count;i++)remote.set(notes[i]!,'# Synthetic note '+i+'\n'+(paragraphs.get(notes[i]!)??[]).join('\n'));
const canvas='Core/Board.canvas',base='Core/Table.base';
remote.set(canvas,JSON.stringify({nodes:[{id:'one',type:'file',file:rows[1]!.path}],edges:[]}));remote.set(base,'views:\n  - type: table\n');
declare(canvas,rows[1]!.path,'Canvas file card');
const profiles=[link('fast',0),link('proxy-unstable',1),link('mobile-offline',2)];
for(const p of profiles){p.prime=false;p.transformDownloads=true;}
const config={...settings(),syncDeletions:true};
const clients=profiles.map(profile=>({local:new ReferenceVault(),engine:null! as SyncEngine,transport:lab.add(profile),saved:undefined as State|undefined,persists:0}));
const make=(c:typeof clients[number])=>new SyncEngine(config,'fake',c.local,c.transport,c.saved,async state=>{c.saved=structuredClone(state);c.persists++;});
for(const c of clients){for(const [source,links]of declarations)c.local.declare(source,links);c.engine=make(c);}
const start=performance.now(),rounds:Record<string,unknown>[]=[];let stage='initial';let peakRss=0;
const beat=setInterval(()=>{peakRss=Math.max(peakRss,process.memoryUsage().rss);console.log(JSON.stringify({stage,seconds:Math.round((performance.now()-start)/1000),clients:clients.map(c=>({phase:c.engine.progress.phase,files:c.local.files.size,pending:c.engine.pending}))}));},15000);beat.unref();
async function settle(name:string,active=clients){
  stage=name;const began=performance.now();
  for(let i=0;i<12;i++){await Promise.all(active.map(c=>c.engine.sync()));if(active.every(c=>c.engine.progress.phase==='idle'&&c.engine.pending===0)){rounds.push({name,elapsedMs:Math.round(performance.now()-began),files:active.map(c=>c.local.files.size)});return;}}
  assert.fail(name+' '+JSON.stringify(active.map(c=>({phase:c.engine.progress.phase,error:c.engine.progress.error,pending:c.engine.pendingDetails}))));
}
function expected(row:typeof rows[number]){return row.allowed&&row.referenced&&row.size<=10*1024**2;}
function compare(){
  for(const c of clients){
    for(const row of rows){if(expected(row))assert.deepEqual(c.local.files.get(row.path)?.data,remote.files.get(row.path),row.path);else assert.equal(c.local.files.has(row.path),false,row.path);}
    assert.equal(c.local.files.has('A/ambiguous.pdf'),false);assert.equal(c.local.files.has('B/ambiguous.pdf'),false);
    for(const [path,bytes]of remote.files)if(/\.(md|txt|canvas|base)$/.test(path))assert.deepEqual(c.local.files.get(path)?.data,bytes,path);
    assert.deepEqual(c.engine.state.conflicts,{});
  }
}
await lab.start();
try {
  profiles[1]!.before=3;profiles[1]!.truncated=3;
  await settle('cold_import_varied_binary_sizes');compare();
  // Force all lost-body injections on a referenced attachment workload, then
  // prove they were consumed rather than merely requested in the generator.
  const small=rows.filter(row=>expected(row)&&row.size>=1024&&row.size<1024**2);
  for(let i=0;i<Math.min(90,small.length);i++){const row=small[i]!;remote.set(row.path,new Uint8Array(row.size).fill(123));}
  await settle('updated_attachments_and_truncated_bodies');compare();
  assert.ok((profiles[1]!.faults.truncated_body??0)>0);assert.ok((profiles[1]!.faults.disconnect_before_server??0)>0);
  profiles[2]!.online=false;const offline=clients[2]!,source=notes[0]!;
  const localAsset='Offline/recording.webm';offline.local.set(localAsset,new Uint8Array(65536).fill(91));
  const offlineLinks=[...(declarations.get(source)??[]),{link:localAsset,resolved:localAsset}];offline.local.declare(source,offlineLinks);offline.local.set(source,offline.local.text(source)+'\n![[Offline/recording.webm]]');offline.engine.mark(source);offline.engine.mark(localAsset);
  await offline.engine.checkpoint();offline.engine.stop();offline.engine=make(offline);
  await offline.engine.sync();assert.equal(offline.engine.progress.phase,'error');assert.ok((profiles[2]!.faults.offline??0)>0);
  for(const c of clients.slice(0,2))c.local.declare(source,[...(declarations.get(source)??[]),localAsset]);
  const movedFolder=notes.find(path=>path.includes('/'))!.split('/')[0]!,newFolder='Moved project';
  remote.moveFolder(movedFolder,newFolder);
  await settle('nas_folder_move_while_mobile_offline',clients.slice(0,2));
  // Simultaneous references and a new attachment, then metadata-loss recovery.
  profiles[2]!.online=true;
  await settle('mobile_reconnect_with_local_recording');await settle('propagate_recording_after_note');
  for(const c of clients)assert.deepEqual(c.local.files.get(localAsset)?.data,remote.files.get(localAsset));
  for(let i=0;i<100;i++)remote.set(`Concurrent source/note-${i}.md`,'before move '+i);
  await settle('seed_concurrent_move');
  const heldAsset=small[0]!;remote.set(heldAsset.path,new Uint8Array(heldAsset.size).fill(173));lab.hangClient=0;lab.hangPath=heldAsset.path;
  const heldSync=clients[0]!.engine.sync();
  try {
    const start=performance.now();while(!lab.heldCount&&performance.now()-start<10000)await delay(5);assert.ok(lab.heldCount);
    remote.moveFolder('Concurrent source','Concurrent moved');for(let i=0;i<50;i++)remote.remove(`Concurrent moved/note-${i}.md`);
    for(let i=0;i<32;i++)remote.set(`Concurrent new/Area ${i%4}/note-${i}.md`,'new during attachment '+i);
    await settle('peers_follow_create_move_delete',clients.slice(1));
    const began=performance.now();while(!clients[0]!.local.files.has('Concurrent new/Area 3/note-31.md')&&performance.now()-began<10000)await delay(10);
    for(let i=0;i<32;i++)assert.equal(clients[0]!.local.text(`Concurrent new/Area ${i%4}/note-${i}.md`),'new during attachment '+i);
    assert.equal(clients[0]!.engine.running,true);assert.equal(clients[0]!.local.files.has('Concurrent source/note-0.md'),true);assert.equal(clients[0]!.local.files.has('Concurrent moved/note-50.md'),false);
  }finally{lab.release();await heldSync;}
  await settle('complete_deferred_moves_and_deletes');
  // A rule limit change preserves every note baseline and never redownloads
  // Markdown merely to apply a different attachment policy.
  const snapshots=clients.map(c=>Object.keys(c.engine.state.baselines).filter(path=>path.endsWith('.md')).length);
  const beforeGets=remote.calls.filter(call=>call.method==='GET'&&call.path.endsWith('.md')).length;
  config.rules[1]!.maxDownloadMB=1;
  for(const c of clients){c.engine.stop();c.engine=make(c);}
  await settle('lower_limit_without_resetting_notes');
  assert.equal(remote.calls.filter(call=>call.method==='GET'&&call.path.endsWith('.md')).length,beforeGets);
  for(const [i,c]of clients.entries())assert.equal(Object.keys(c.engine.state.baselines).filter(path=>path.endsWith('.md')).length,snapshots[i]);
  config.rules[1]!.maxDownloadMB=10;for(const c of clients){c.engine.stop();c.engine=make(c);}
  await settle('restore_limit');await settle('refresh_selected_membership');
  compare();for(const c of clients)for(const path of c.local.files.keys())if(/\.(md|txt|canvas|base)$/.test(path))assert.ok(remote.files.has(path),'Orphan core file: '+path);
  const warm=[];
  for(const [i,c]of clients.entries()){
    const before={requests:profiles[i]!.calls,refs:c.local.referenceReads,persists:c.persists};c.local.reads=0;await c.engine.sync();
    const result={requests:profiles[i]!.calls-before.requests,localReads:c.local.reads,referenceReads:c.local.referenceReads-before.refs,persists:c.persists-before.persists};
    assert.deepEqual(result,{requests:1,localReads:0,referenceReads:0,persists:0});warm.push(result);
    assert.equal(c.engine.pending,0);assert.deepEqual(c.engine.state.conflicts,{});
  }
  const report={date:new Date().toISOString(),platform:'Node 24, three independent in-memory metadata adapters; actual loopback HTTP, proxy and controlled network failures; no mobile hardware',notes:count,attachmentFiles:rows.length,unreferencedImages:6000,formats:extensions,referencedAllowedFiles:rows.filter(expected).length,defaultLimitBytes:10*1024**2,largestActualBody:10*1024**2+1,concurrentHeldAttachmentRemoteCreateMoveDelete:true,fastRemoteNotesDuringAttachment:32,referenceSyntaxes:['wiki embed','wiki link/alias/fragment','Markdown link with encoded absolute path','short basename embed','relative Markdown image','encoded Markdown fragment','Canvas file card'],folders:remote.dirs.size,elapsedMs:Math.round(performance.now()-start),peakRssMiB:Math.round(Math.max(peakRss,process.memoryUsage().rss)/1024**2),rounds,links:profiles.map(p=>({name:p.name,faults:p.faults})),warm,passed:true};
  await mkdir('artifacts',{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
} finally {clearInterval(beat);for(const c of clients)c.engine.stop();await lab.close();}
