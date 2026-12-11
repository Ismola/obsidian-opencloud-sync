import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine, targetKey } from '../src/engine';
import { emptyState } from '../src/types';
import type { State } from '../src/types';
import { MemoryDav, MemoryVault, settings } from './helpers';

const body=(remote:MemoryDav,path:string)=>new TextDecoder().decode(remote.files.get(path));

test('Space root with 15000 folders downloads a note before walking the folder tree',async()=>{
  const config=settings();config.remotePath='/';
  const remote=new MemoryDav();remote.root='https://test.example.com/remote.php/dav/spaces/storage%24space/';
  const local=new MemoryVault();remote.set('first.md','Download immediately');
  for(let i=0;i<15000;i++)remote.mkdir('media-'+i);
  let saved:State|undefined;let firstGetListings=0;let stopped=false;
  const original=remote.transport;
  const engine=new SyncEngine(config,'fake',local,async request=>{
    if(request.method==='GET')firstGetListings=remote.calls.filter(c=>c.depth==='1').length;
    return original(request);
  },undefined,async state=>{saved=structuredClone(state);},progress=>{
    if(progress.downloads&&!stopped){stopped=true;engine.stop();}
  });
  await engine.sync();
  assert.equal(local.text('first.md'),'Download immediately');
  assert.equal(firstGetListings,1);
  assert.equal(engine.progress.phase,'paused');
  assert.equal(saved?.discovery?.pending.length,15000);
  assert.equal(saved?.lastSuccess,0);
  assert.equal(engine.progress.foldersScanned,1);
  assert.equal(engine.progress.scanComplete,false);
});

test('paused discovery resumes its queue after restart without relisting completed folders',async()=>{
  const config=settings();const remote=new MemoryDav();const local=new MemoryVault();
  remote.set('first.md','first');for(let i=0;i<80;i++)remote.set(`folder-${i}/note.md`,'nested');
  let saved:State|undefined;let stopped=false;
  const first=new SyncEngine(config,'fake',local,remote.transport,undefined,async s=>{saved=structuredClone(s);},p=>{
    if(p.downloads&&!stopped){stopped=true;first.stop();}
  });
  await first.sync();assert.ok(saved?.discovery);remote.reset();
  const second=new SyncEngine(config,'fake',local,remote.transport,saved,async()=>{});
  await second.sync();assert.equal(second.progress.phase,'idle',second.progress.error);
  assert.equal(local.list().length,81);assert.equal(second.state.discovery,undefined);
  assert.equal(remote.calls.filter(c=>c.path===''&&c.depth==='1').length,0);
});

test('partial discovery never authorizes deletion, including across restart',async()=>{
  const config=settings();config.syncDeletions=true;const remote=new MemoryDav();const local=new MemoryVault();
  remote.set('removed.md','keep until scan completes');
  const warm=new SyncEngine(config,'fake',local,remote.transport,undefined,async()=>{});await warm.sync();
  remote.remove('removed.md');remote.set('new.md','new');for(let i=0;i<70;i++)remote.mkdir(`folder-${i}`);
  let saved:State|undefined;let stopped=false;
  const first=new SyncEngine(config,'fake',local,remote.transport,structuredClone(warm.state),async s=>{saved=structuredClone(s);},p=>{
    if(p.downloads&&!stopped){stopped=true;first.stop();}
  });
  await first.sync();assert.ok(saved?.discovery);assert.equal(local.text('removed.md'),'keep until scan completes');
  const resumed=new SyncEngine(config,'fake',local,remote.transport,saved,async()=>{});await resumed.sync();
  assert.equal(resumed.progress.phase,'idle',resumed.progress.error);assert.equal(local.files.has('removed.md'),false);
});

test('a failed later discovery batch retains downloaded notes and resumes its checkpoint',async()=>{
  const config=settings();const remote=new MemoryDav();const local=new MemoryVault();
  remote.set('first.txt','already downloaded');for(let i=0;i<90;i++)remote.set(`folder-${i}/note.md`,'note');
  remote.failPath='folder-75';let saved:State|undefined;
  const first=new SyncEngine(config,'fake',local,remote.transport,undefined,async s=>{saved=structuredClone(s);});
  await first.sync();assert.equal(first.progress.phase,'error');assert.equal(local.text('first.txt'),'already downloaded');
  assert.ok(saved?.discovery);assert.equal(Object.keys(saved!.directories).length,0);
  remote.failPath=null;remote.reset();
  const second=new SyncEngine(config,'fake',local,remote.transport,saved,async()=>{});await second.sync();
  assert.equal(second.progress.phase,'idle',second.progress.error);assert.equal(local.list().length,91);
  assert.equal(remote.calls.filter(c=>c.path===''&&c.depth==='1').length,0);
});

test('upload-only and excluded NAS files are absent from the persisted global file index',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();remote.set('note.md','note');
  for(let i=0;i<1000;i++){remote.set(`images/${i}.png`,'remote image');remote.set(`other/${i}.pdf`,'unrelated');}
  const config=settings();config.rules[1]!.mode='upload';const engine=new SyncEngine(config,'fake',local,remote.transport,undefined,async()=>{});await engine.sync();
  assert.equal(engine.progress.phase,'idle',engine.progress.error);assert.equal(engine.tree.files.size,1);
  assert.equal(Object.values(engine.state.directories).flatMap(c=>c.children).filter(e=>!e.directory).length,1);
  local.set('images/10.png','local image',true);engine.mark('images/10.png');remote.reset();await engine.sync();
  assert.ok(engine.state.conflicts['images/10.png']);assert.equal(remote.calls.some(c=>c.method==='GET'&&c.path.endsWith('.png')),false);
});

test('a local note can synchronize before discovering its remote parent without overwriting a collision',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();
  for(let i=0;i<70;i++)remote.mkdir(`media-${i}`);
  remote.set('last/note.md','remote version');local.set('last/note.md','local version');
  let stopped=false;
  const engine=new SyncEngine(settings(),'fake',local,remote.transport,undefined,async()=>{},p=>{
    if(p.conflicts&&!stopped){stopped=true;engine.stop();}
  });
  await engine.sync();assert.equal(local.text('last/note.md'),'local version');assert.equal(body(remote,'last/note.md'),'remote version');
  assert.ok(engine.state.conflicts['last/note.md']);assert.ok(engine.state.discovery);
});

test('Pause releases a hung network request and starts no further requests',async()=>{
  const config=settings();const saved=emptyState(targetKey(config));saved.capabilities=true;
  const local=new MemoryVault();const remote=new MemoryDav();let requests=0;let waiting:()=>void=()=>{};
  const started=new Promise<void>(resolve=>{waiting=resolve;});
  const engine=new SyncEngine(config,'fake',local,async()=>{
    requests++;waiting();return new Promise(()=>{});
  },saved,async()=>{});
  const running=engine.sync();await started;engine.stop();await running;
  assert.equal(engine.progress.phase,'paused');assert.equal(requests,1);await engine.sync();assert.equal(requests,1);
});

test('unreferenced local images cause no reads or individual remote probes',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();
  for(let i=0;i<1000;i++)local.set(`photo-${i}.png`,'not embedded in a note',false);
  const engine=new SyncEngine(settings(),'fake',local,remote.transport,undefined,async()=>{});
  await engine.sync();assert.equal(engine.progress.phase,'idle',engine.progress.error);
  assert.equal(local.reads,0);assert.equal(remote.calls.some(c=>c.path.endsWith('.png')),false);
});

test('an uploaded note absent from an older discovery snapshot survives a paused restart',async()=>{
  const config=settings();config.syncDeletions=true;const remote=new MemoryDav();const local=new MemoryVault();
  remote.mkdir('old-folder');local.set('new-folder/note.md','new local note');
  let saved:State|undefined;let stopped=false;
  const first=new SyncEngine(config,'fake',local,remote.transport,undefined,async s=>{saved=structuredClone(s);},p=>{
    if(p.uploads&&!stopped){stopped=true;first.stop();}
  });
  await first.sync();assert.ok(saved?.discovery);
  const second=new SyncEngine(config,'fake',local,remote.transport,saved,async()=>{});await second.sync();
  assert.equal(second.progress.phase,'idle',second.progress.error);assert.equal(local.text('new-folder/note.md'),'new local note');
});
