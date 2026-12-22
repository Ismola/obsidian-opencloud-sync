import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../src/engine';
import { CONFLICT_DIR } from '../src/rules';
import { MemoryDav, MemoryVault, settings, decode, encode } from './helpers';
import type { State, Transport } from '../src/types';

function fixture(transport?: (remote:MemoryDav)=>Transport) {
  const remote=new MemoryDav(),local=new MemoryVault();let saved:State|undefined;let saves=0;
  const config=settings();
  const persist=async(state:State)=>{saved=structuredClone(state);saves++;};
  const make=(state?:State)=>new SyncEngine(config,'fake',local,transport?transport(remote):remote.transport,state,persist);
  const engine=make();
  return {remote,local,config,engine,make,get saved(){return saved;},get saves(){return saves;}};
}
const readOnly=(remote:MemoryDav)=>assert.ok(remote.calls.every(call=>['PROPFIND','GET'].includes(call.method)),JSON.stringify(remote.calls));

test('reset replaces divergent files, downloads missing notes and permanently removes local-only notes without backups or NAS writes',async()=>{
  const f=fixture();const {local,remote,engine}=f;
  local.set('Projects/one.md','local');remote.set('Projects/one.md','NAS');
  local.set('old/nested/local.txt','only local');remote.set('Journal/2026/new.txt','new NAS');
  local.set('Images/picture.png','image',true);remote.set('Images/picture.png','NAS image');
  local.set('manual.pdf','PDF');remote.set('remote-photo.jpg','NAS only image');local.set('.obsidian/keep.md','config');
  local.trash=async()=>{throw Error('Recovery must not use local trash');};
  await engine.beginRecovery();assert.ok(f.saved?.recovery);assert.equal(remote.calls.length,0);
  await engine.sync();assert.equal(engine.progress.phase,'idle',engine.progress.error);assert.equal(engine.state.recovery,undefined);
  assert.equal(local.text('Projects/one.md'),'NAS');assert.equal(local.text('Journal/2026/new.txt'),'new NAS');
  assert.equal(local.files.has('old/nested/local.txt'),false);assert.equal(local.dirs.has('old'),false);
  assert.equal(local.text('Images/picture.png'),'NAS image');assert.equal(local.text('manual.pdf'),'PDF');assert.equal(local.text('.obsidian/keep.md'),'config');
  assert.equal(local.files.has('remote-photo.jpg'),false);assert.equal(local.files.size,5);assert.ok(engine.state.lastRecovery);
  readOnly(remote);assert.equal(decode(remote.files.get('Projects/one.md')!),'NAS');
});

test('reset handles existing conflicts and clears generated conflict copies after committing success',async()=>{
  const f=fixture();f.local.set('note.md','local');f.remote.set('note.md','NAS');
  await f.engine.sync();assert.equal(Object.keys(f.engine.state.conflicts).length,1);f.remote.reset();
  await f.engine.beginRecovery();await f.engine.sync();
  assert.equal(f.local.text('note.md'),'NAS');assert.deepEqual(f.engine.state.conflicts,{});
  assert.equal([...f.local.files.keys()].some(path=>path.startsWith(CONFLICT_DIR+'/')),false);readOnly(f.remote);
});

test('recovery respects download, upload and excluded rules and disables binary backup creation',async()=>{
  const f=fixture();f.config.rules.unshift({name:'Ignore',kind:'regex',pattern:'^Private/',mode:'ignore'});
  f.config.rules.find(rule=>rule.referencedOnly)!.mode='upload';
  f.config.rules.unshift({name:'PDF',kind:'extensions',pattern:'pdf',mode:'download'});
  const engine=f.make();f.local.set('Private/keep.md','private');f.remote.set('Private/keep.md','NAS private');
  f.local.set('paper.pdf','local PDF');f.remote.set('paper.pdf','NAS PDF');f.local.set('image.png','upload-only',true);
  const write=f.local.write.bind(f.local);const flags:boolean[]=[];
  f.local.write=async(path,data,expected,preserveBinary=true)=>{flags.push(preserveBinary);await write(path,data,expected);};
  await engine.beginRecovery();await engine.sync();assert.equal(engine.progress.phase,'idle',engine.progress.error);
  assert.equal(f.local.text('Private/keep.md'),'private');assert.equal(f.local.text('paper.pdf'),'NAS PDF');assert.deepEqual(flags,[false]);readOnly(f.remote);
});

test('incomplete or malformed discovery cannot replace or remove any local file',async()=>{
  const f=fixture();f.local.set('only.md','local');f.remote.set('folder/remote.md','NAS');f.remote.failPath='folder';
  await f.engine.beginRecovery();await f.engine.sync();assert.equal(f.engine.progress.phase,'error');
  assert.equal(f.local.text('only.md'),'local');assert.equal(f.local.writes,0);assert.equal(f.engine.state.recovery?.stage,'discovering');
  f.remote.failPath=null;f.remote.malformed=true;await f.engine.sync();assert.equal(f.local.text('only.md'),'local');readOnly(f.remote);
});

test('an omitted remote note is probed directly and is never interpreted as missing',async()=>{
  const f=fixture(remote=>async request=>{
    const response=await remote.transport(request);
    if(request.method==='PROPFIND'&&request.headers.Depth==='1'){
      const text=decode(new Uint8Array(response.data)).replace(/<d:response><d:href>[^<]*hidden\.md<\/d:href>[\s\S]*?<\/d:response>/g,'');
      return {...response,data:encode(text).buffer as ArrayBuffer};
    }
    return response;
  });
  f.local.set('hidden.md','local');f.remote.set('hidden.md','NAS');
  await f.engine.beginRecovery();await f.engine.sync();assert.equal(f.local.text('hidden.md'),'NAS');
  assert.ok(f.remote.calls.some(c=>c.method==='PROPFIND'&&c.path==='hidden.md'&&c.depth==='0'));readOnly(f.remote);
});

test('a failed direct metadata probe retains local files and the recovery barrier',async()=>{
  const f=fixture();f.local.set('omitted.md','local');f.remote.failPath='omitted.md';
  await f.engine.beginRecovery();await f.engine.sync();assert.equal(f.local.text('omitted.md'),'local');assert.ok(f.saved?.recovery);
  assert.equal(f.engine.progress.phase,'retrying');assert.equal(f.engine.pending,1);readOnly(f.remote);
});

test('interrupted recovery survives restart and never uploads offline edits',async()=>{
  const f=fixture();f.local.set('note.md','local');f.remote.set('note.md','NAS');f.remote.failPath='note.md';
  await f.engine.beginRecovery();await f.engine.sync();assert.ok(f.saved?.recovery);f.engine.stop();
  f.local.set('note.md','offline edit');f.local.set('offline.txt','offline new note');f.remote.failPath=null;
  const engine=f.make(f.saved);engine.mark('offline.txt');await engine.sync();
  assert.equal(f.local.text('note.md'),'NAS');assert.equal(f.local.files.has('offline.txt'),false);assert.equal(engine.state.recovery,undefined);readOnly(f.remote);
});

test('local edits during downloads remain queued and are replaced safely on the next recovery check',async()=>{
  const f=fixture();f.local.set('note.md','local');f.remote.set('note.md','NAS');
  f.remote.afterGet=path=>{if(path==='note.md'){f.local.set(path,'editing');f.engine.mark(path);}};
  await f.engine.beginRecovery();await f.engine.sync();assert.ok(f.saved?.recovery);assert.equal(f.local.text('note.md'),'editing');
  f.remote.afterGet=null;await f.engine.sync();assert.equal(f.local.text('note.md'),'NAS');assert.equal(f.engine.state.recovery,undefined);readOnly(f.remote);
});

test('changed remote ETags are refreshed on the next recovery check',async()=>{
  const f=fixture();f.remote.set('note.md','old NAS');f.local.set('note.md','local');
  const download=f.engine.client.download.bind(f.engine.client);let once=true;
  f.engine.client.download=async(...args)=>{if(once){once=false;f.remote.set('note.md','new NAS');}return download(...args);};
  await f.engine.beginRecovery();await f.engine.sync();assert.ok(f.saved?.recovery);assert.equal(f.local.text('note.md'),'local');
  await f.engine.sync();assert.equal(f.local.text('note.md'),'new NAS');assert.equal(f.engine.state.recovery,undefined);readOnly(f.remote);
});

test('pause retains recovery and unprocessed files, then a new engine continues',async()=>{
  const f=fixture();for(let i=0;i<90;i++){f.remote.set(`deep/note-${i}.md`,'NAS');f.local.set(`deep/note-${i}.md`,'local');}
  const download=f.engine.client.download.bind(f.engine.client);let count=0;
  f.engine.client.download=async(...args)=>{const data=await download(...args);if(++count===4)f.engine.stop();return data;};
  await f.engine.beginRecovery();await f.engine.sync();assert.equal(f.engine.progress.phase,'paused');assert.ok(f.saved?.recovery);
  const engine=f.make(f.saved);await engine.sync();assert.equal(engine.state.recovery,undefined);assert.equal(f.local.text('deep/note-89.md'),'NAS');readOnly(f.remote);
});

test('recovery uses bounded concurrency and time-based checkpoints rather than a whole-cache write per file',async()=>{
  const f=fixture();for(let i=0;i<1200;i++)f.remote.set(`Projects/area-${i%30}/deep/note-${i}.md`,'NAS');
  let active=0,maximum=0;const download=f.engine.client.download.bind(f.engine.client);
  f.engine.client.download=async(...args)=>{active++;maximum=Math.max(maximum,active);try{await new Promise(resolve=>setTimeout(resolve,1));return await download(...args);}finally{active--;}};
  await f.engine.beginRecovery();await f.engine.sync();assert.equal(f.engine.state.recovery,undefined);assert.equal(f.local.files.size,1200);
  assert.ok(maximum<=f.config.concurrency);assert.ok(f.saves<=8,`${f.saves} cache writes`);readOnly(f.remote);
});

test('a widespread failure has bounded requests and leaves all unfinished notes queued',async()=>{
  const f=fixture(remote=>async request=>request.method==='GET'?{status:403,headers:{},data:new ArrayBuffer(0)}:remote.transport(request));
  for(let i=0;i<1000;i++)f.remote.set(`note-${i}.md`,'NAS');
  let gets=0;const download=f.engine.client.download.bind(f.engine.client);f.engine.client.download=async(...args)=>{gets++;return download(...args);};
  await f.engine.beginRecovery();await f.engine.sync();assert.ok(gets<=f.config.concurrency*2);assert.equal(f.engine.pending,1000);assert.ok(f.saved?.recovery);readOnly(f.remote);
});

test('recovery barrier blocks single and bulk conflict operations even between polls',async()=>{
  const f=fixture();await f.engine.beginRecovery();
  await assert.rejects(f.engine.resolve('note.md','local'),/Finish the local reset/);
  await assert.rejects(f.engine.resolveAll('local'),/Finish the local reset/);
  await assert.rejects(f.engine.refreshConflict('note.md'),/Finish the local reset/);readOnly(f.remote);
});

test('reset restores a locally deleted tracked note even when normal deletion propagation is enabled',async()=>{
  const f=fixture();f.config.syncDeletions=true;f.remote.set('tracked.md','NAS');
  await f.engine.sync();f.local.files.delete('tracked.md');f.engine.mark('tracked.md');f.remote.reset();
  await f.engine.beginRecovery();await f.engine.sync();assert.equal(f.local.text('tracked.md'),'NAS');readOnly(f.remote);
});

test('failure committing recovery completion retains its mode and safely replays after restart',async()=>{
  const f=fixture();f.local.set('note.md','local');f.remote.set('note.md','NAS');let saved:State|undefined;
  const engine=new SyncEngine(f.config,'fake',f.local,f.remote.transport,undefined,async state=>{
    if(!state.recovery&&state.lastRecovery)throw Error('Completion storage unavailable');saved=structuredClone(state);
  });
  await engine.beginRecovery();await engine.sync();assert.ok(engine.state.recovery);assert.ok(saved?.recovery);assert.equal(engine.progress.phase,'error');
  const restarted=f.make(saved);await restarted.sync();assert.equal(restarted.state.recovery,undefined);assert.equal(f.local.text('note.md'),'NAS');readOnly(f.remote);
});

test('reset preserves files inside a directory excluded by a folder-only regex',async()=>{
  const f=fixture();f.config.rules.unshift({name:'Private folder',kind:'regex',pattern:'^Private/$',mode:'ignore'});
  f.local.set('Private/keep.md','private local note');f.local.set('Private/Nested/keep.txt','private nested note');
  const engine=f.make();await engine.beginRecovery();await engine.sync();
  assert.equal(f.local.text('Private/keep.md'),'private local note');assert.equal(f.local.text('Private/Nested/keep.txt'),'private nested note');
  assert.equal(f.remote.calls.some(c=>c.path.startsWith('Private/')),false);
});

test('polls during recovery preparation wait for its persistent barrier before making NAS requests',async()=>{
  const f=fixture();f.remote.set('note.md','NAS');let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});let block=true;
  const engine=new SyncEngine(f.config,'fake',f.local,f.remote.transport,undefined,async()=>{if(block)await gate;});
  const preparing=engine.beginRecovery();assert.equal(engine.running,true);
  const poll=engine.sync();engine.mark('note.md');await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(f.remote.calls.length,0);assert.equal(f.local.files.size,0);
  block=false;release();await preparing;await poll;assert.equal(engine.running,false);
  await engine.sync();assert.equal(f.local.text('note.md'),'NAS');readOnly(f.remote);
});

test('a failed initial recovery checkpoint disables the engine before any NAS or local mutation',async()=>{
  const f=fixture();f.local.set('only.md','keep until checkpoint commits');f.remote.set('note.md','NAS');
  const engine=new SyncEngine(f.config,'fake',f.local,f.remote.transport,undefined,async()=>{throw Error('Storage unavailable');});
  await assert.rejects(engine.beginRecovery(),/Storage unavailable/);await engine.sync();
  assert.equal(f.remote.calls.length,0);assert.equal(f.local.text('only.md'),'keep until checkpoint commits');
  assert.equal(f.local.files.has('note.md'),false);
});

test('fresh reset empties all local content including excluded/hidden files and unknown empty folders, preserving configuration only',async()=>{
  const f=fixture();f.config.rules.unshift({name:'Private',kind:'regex',pattern:'^Private/',mode:'ignore'});
  f.local.set('same.md','NAS');f.remote.set('same.md','NAS');f.local.set('Private/secret.txt','discard');
  f.local.set('upload.png','discard',true);f.local.set('.hidden/data','discard');f.local.set('.obsidian/settings.json','keep');
  f.local.dirs.add('unknown-empty');f.local.dirs.add('unknown-empty/deep');
  const e=f.make();await e.sync();f.remote.reset();
  const download=e.client.download.bind(e.client);let checked=false;
  e.client.download=async(...args)=>{if(args[0]==='same.md'){assert.equal(f.local.files.has('same.md'),false);assert.equal(f.local.dirs.has('unknown-empty'),false);checked=true;}return download(...args);};
  await e.beginRecovery(true);await e.sync();
  assert.equal(e.progress.phase,'idle',e.progress.error);assert.ok(checked);assert.deepEqual([...f.local.files.keys()].sort(),['.obsidian/settings.json','same.md']);
  assert.equal(f.local.text('.obsidian/settings.json'),'keep');assert.equal(f.local.text('same.md'),'NAS');assert.equal(e.state.recovery,undefined);readOnly(f.remote);
});

test('fresh reset does not clear anything until remote discovery completes',async()=>{
  const f=fixture();f.local.set('private.bin','keep until discovery');f.remote.set('nested/note.md','NAS');f.remote.failPath='nested';
  await f.engine.beginRecovery(true);await f.engine.sync();assert.equal(f.local.text('private.bin'),'keep until discovery');assert.equal(f.engine.state.recovery?.stage,'discovering');
  f.remote.failPath=null;await f.engine.sync();assert.equal(f.local.files.has('private.bin'),false);assert.equal(f.local.text('nested/note.md'),'NAS');readOnly(f.remote);
});

test('fresh reset resumes interrupted clearing with its configuration intact',async()=>{
  const f=fixture();f.local.set('a.md','discard');f.local.set('b.md','discard');f.local.set('.obsidian/config','keep');f.remote.set('remote.md','NAS');
  const clear=f.local.resetContent.bind(f.local);let interrupted=false;
  f.local.resetContent=async(stopped,progress,keep)=>{if(!interrupted){interrupted=true;f.local.files.delete('a.md');f.engine.stop();}await clear(stopped,progress,keep);};
  await f.engine.beginRecovery(true);await f.engine.sync();assert.equal(f.saved?.recovery?.stage,'clearing');assert.ok(f.saved?.recovery?.fresh);
  f.local.resetContent=clear;const next=f.make(f.saved);await next.sync();
  assert.equal(next.progress.phase,'idle',next.progress.error);assert.equal(f.local.files.has('b.md'),false);assert.equal(f.local.text('.obsidian/config'),'keep');assert.equal(f.local.text('remote.md'),'NAS');readOnly(f.remote);
});

test('fresh recovery prunes files created offline without downloading completed files again',async()=>{
  const f=fixture();f.remote.set('done.md','done');f.remote.set('blocked.md','blocked');f.remote.failPath='blocked.md';
  await f.engine.beginRecovery(true);await f.engine.sync();assert.equal(f.local.text('done.md'),'done');assert.ok(f.saved?.recovery?.fresh);
  f.local.set('offline-excluded.bin','discard');f.local.dirs.add('offline-empty');f.remote.failPath=null;f.remote.reset();
  const next=f.make(f.saved);await next.sync();assert.equal(next.progress.phase,'idle',next.progress.error);
  assert.equal(f.local.files.has('offline-excluded.bin'),false);assert.equal(f.local.dirs.has('offline-empty'),false);
  assert.equal(f.remote.calls.some(c=>c.method==='GET'&&c.path==='done.md'),false);readOnly(f.remote);
});
