import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../src/engine';
import { IndexedDav } from '../scripts/indexed-dav';
import { MemoryVault, settings, decode, encode } from './helpers';
import type { State, Transport } from '../src/types';

function fixture(wrap?:(remote:IndexedDav)=>Transport){
  const remote=new IndexedDav(),local=new MemoryVault(),config=settings();config.syncDeletions=true;let saved:State|undefined;
  const make=(state?:State)=>new SyncEngine(config,'fake',local,wrap?wrap(remote):remote.transport,state,async s=>{saved=structuredClone(s);});
  const engine=make();return {remote,local,config,engine,make,get saved(){return saved;}};
}
const ok=async(engine:SyncEngine)=>{await engine.sync();assert.equal(engine.progress.phase,'idle',engine.progress.error);};

test('a 412 refresh updates persistent validators and never repeats after a restart',async()=>{
  let stale=false;const f=fixture(remote=>async request=>{
    const response=await remote.transport(request);
    if(stale&&request.method==='PROPFIND'&&request.headers.Depth==='1'&&request.url.endsWith('/folder')){
      stale=false;const before=remote.tags.get('folder/note.md')!;remote.set('folder/note.md','new version');
      const text=decode(new Uint8Array(response.data)).replace(before.replace(/"/g,'&quot;'),remote.tags.get('')!.replace(/"/g,'&quot;'));
      return {...response,data:encode(text).buffer as ArrayBuffer};
    }return response;
  });
  f.remote.set('folder/note.md','before');stale=true;await ok(f.engine);
  assert.equal(f.local.text('folder/note.md'),'new version');
  const cached=f.engine.state.directories['folder']!.children.find(e=>e.path==='folder/note.md')!;
  assert.equal(cached.etag,f.remote.tags.get('folder/note.md'));f.remote.reset();
  await ok(f.make(f.saved));assert.equal(f.remote.calls.filter(c=>c.method==='GET').length,0);
});

test('a file moved after listing produces a bounded 404 retry rather than aborting healthy downloads',async()=>{
  let move=true;const f=fixture(remote=>async request=>{
    if(move&&request.method==='GET'&&request.url.endsWith('/source/one.md')){move=false;remote.moveFolder('source','target');}
    return remote.transport(request);
  });
  f.remote.set('source/one.md','one');f.remote.set('source/two.txt','two');f.remote.set('healthy.md','healthy');
  await f.engine.sync();assert.notEqual(f.engine.progress.phase,'error',f.engine.progress.error);await ok(f.engine);
  assert.equal(f.local.text('target/one.md'),'one');assert.equal(f.local.text('target/two.txt'),'two');assert.equal(f.local.text('healthy.md'),'healthy');
  assert.equal(f.local.files.has('source/one.md'),false);assert.equal(f.engine.pending,0);
});

test('a large intact NAS folder move reuses local notes with zero downloads and one missing-parent probe',async()=>{
  const f=fixture();for(let i=0;i<1200;i++)f.remote.set(`source/deep/level-${i%12}/note-${i}.md`,`note ${i}`);
  await ok(f.engine);f.remote.reset();f.remote.moveFolder('source','target');await ok(f.engine);
  assert.equal(f.engine.progress.moves,1200);assert.equal(f.local.moves,1200);assert.equal(f.engine.progress.downloads,0);
  assert.equal(f.remote.calls.filter(c=>c.method==='GET').length,0);
  assert.equal(f.remote.calls.filter(c=>c.method==='PROPFIND'&&c.path.startsWith('source/')).length,0);
  assert.equal(f.remote.calls.filter(c=>c.method==='PROPFIND'&&c.path==='source').length,1);
  assert.equal(f.local.dirs.has('source'),false);assert.equal(f.local.text('target/deep/level-11/note-1199.md'),'note 1199');
});

test('an offline local edit follows its NAS move and uploads at the new path without recreating the old tree',async()=>{
  const f=fixture();f.remote.set('source/deep/note.md','before');await ok(f.engine);
  f.local.set('source/deep/note.md','offline edit');f.engine.mark('source/deep/note.md');f.remote.moveFolder('source','target');await ok(f.engine);
  assert.equal(f.local.text('target/deep/note.md'),'offline edit');assert.equal(decode(f.remote.files.get('target/deep/note.md')!),'offline edit');
  assert.equal(f.local.files.has('source/deep/note.md'),false);assert.equal(f.remote.dirs.has('source'),false);assert.deepEqual(f.engine.state.conflicts,{});
});

test('a remote edit and offline local edit during a move become a conflict at the new path',async()=>{
  const f=fixture();f.remote.set('source/note.md','before');await ok(f.engine);
  f.local.set('source/note.md','offline edit');f.engine.mark('source/note.md');f.remote.moveFolder('source','target');f.remote.set('target/note.md','remote edit');await ok(f.engine);
  assert.equal(f.local.text('target/note.md'),'offline edit');const conflict=f.engine.state.conflicts['target/note.md'];assert.ok(conflict);
  assert.equal(f.local.text(conflict.copyPath),'remote edit');assert.equal(f.remote.dirs.has('source'),false);
});

test('restart preserves identities and an unchanged check after a move needs no transfers',async()=>{
  const f=fixture();f.remote.set('source/note.md','before');await ok(f.engine);f.remote.moveFolder('source','target');await ok(f.engine);f.remote.reset();
  await ok(f.make(f.saved));assert.equal(f.remote.calls.filter(c=>c.method==='GET').length,0);assert.ok(f.saved?.baselines['target/note.md']?.id);
});

test('same ETag on unrelated resources never authorizes a local rename',async()=>{
  const f=fixture();f.remote.set('source/note.md','old content');await ok(f.engine);const tag=f.remote.tags.get('source/note.md')!;
  f.remote.moveFolder('source','discarded');f.remote.set('target/note.md','new content');f.remote.tags.set('target/note.md',tag);
  // Remove the original resource altogether; the new resource has a distinct ID.
  f.remote.remove('discarded/note.md');f.remote.dirs.delete('discarded');f.remote.tags.delete('discarded');f.remote.touch('');await ok(f.engine);
  assert.equal(f.local.moves,0);assert.equal(f.local.text('target/note.md'),'new content');assert.equal(f.local.files.has('source/note.md'),false);
});

test('an existing local move destination is preserved and receives a conflict',async()=>{
  const f=fixture();f.remote.set('source/note.md','remote');await ok(f.engine);f.local.set('target/note.md','local destination');f.engine.mark('target/note.md');
  f.remote.moveFolder('source','target');await ok(f.engine);assert.equal(f.local.text('target/note.md'),'local destination');assert.ok(f.engine.state.conflicts['target/note.md']);
});

test('disabling deletion propagation preserves the old note instead of renaming it',async()=>{
  const f=fixture();f.config.syncDeletions=false;f.remote.set('source/note.md','note');await ok(f.engine);f.remote.moveFolder('source','target');await ok(f.engine);
  assert.equal(f.local.moves,0);assert.equal(f.local.text('source/note.md'),'note');assert.equal(f.local.text('target/note.md'),'note');
});

test('offline edits survive a multi-batch move whose directory ETags all changed',async()=>{
  const f=fixture();for(let i=0;i<110;i++)f.remote.set(`source/folder-${i}/note.md`,'before');await ok(f.engine);
  f.local.set('source/folder-0/note.md','offline edit');f.engine.mark('source/folder-0/note.md');f.remote.moveFolder('source','target');
  for(const dir of f.remote.dirs)if(dir.startsWith('target'))f.remote.tags.set(dir,'"changed-'+dir+'"');f.remote.touch('');
  await ok(f.engine);assert.equal(f.local.text('target/folder-0/note.md'),'offline edit');
  assert.equal(f.remote.dirs.has('source'),false);assert.equal(f.engine.progress.downloads,0);
  assert.equal(decode(f.remote.files.get('target/folder-0/note.md')!),'offline edit');
});

test('continually changing root ETags yield a bounded retry and never authorize local deletions',async()=>{
  const f=fixture();f.remote.set('old.md','keep until stable');await ok(f.engine);f.remote.remove('old.md');f.remote.set('new.md','new');
  const stat=f.engine.client.stat.bind(f.engine.client);let n=0;
  f.engine.client.stat=async path=>{if(path===''&&f.engine.state.discovery?.pending.length===0)f.remote.set('changing.md','change '+(++n));return stat(path);};
  await f.engine.sync();assert.equal(f.engine.progress.phase,'retrying');assert.equal(f.local.text('old.md'),'keep until stable');assert.equal(n,2);assert.ok(f.engine.state.discovery);
  f.engine.client.stat=stat;await ok(f.engine);assert.equal(f.local.files.has('old.md'),false);assert.equal(f.local.text('new.md'),'new');
});

test('a failed final root validation resumes all newly discovered download jobs',async()=>{
  const f=fixture();f.remote.set('old.md','old');await ok(f.engine);f.remote.set('new.md','new');
  const stat=f.engine.client.stat.bind(f.engine.client);let once=true;
  f.engine.client.stat=async path=>{if(path===''&&f.engine.state.discovery?.pending.length===0&&once){once=false;throw Error('Final validation failed');}return stat(path);};
  await f.engine.sync();assert.equal(f.engine.progress.phase,'error');assert.equal(f.local.files.has('new.md'),false);
  await ok(f.engine);assert.equal(f.local.text('new.md'),'new');assert.equal(f.engine.pending,0);
});

test('a failed missing-parent probe retains its descendants and retries that parent once per cycle',async()=>{
  const f=fixture();for(let i=0;i<60;i++)f.remote.set(`source/deep/note-${i}.md`,'note');await ok(f.engine);f.remote.moveFolder('source','target');
  const stat=f.engine.client.stat.bind(f.engine.client);let failures=0;
  const {DavError}=await import('../src/dav');
  f.engine.client.stat=async path=>{if(path==='source'){failures++;throw new DavError(500,'PROPFIND',path);}return stat(path);};
  await f.engine.sync();assert.equal(f.engine.progress.phase,'retrying');assert.equal(failures,1);assert.equal(f.local.text('source/deep/note-0.md'),'note');
  f.engine.client.stat=stat;await ok(f.engine);assert.equal(f.local.files.has('source/deep/note-0.md'),false);assert.equal(f.local.text('target/deep/note-0.md'),'note');
});

test('unchanged subtree identities reuse directory metadata as well as local note bytes',async()=>{
  const f=fixture();for(let i=0;i<600;i++)f.remote.set(`source/area-${i%60}/deep/note-${i}.md`,'note');await ok(f.engine);
  f.remote.moveFolder('source','target');f.remote.reset();await ok(f.engine);
  assert.deepEqual(f.remote.calls.filter(c=>c.depth==='1').map(c=>c.path),['']);assert.equal(f.engine.progress.moves,600);assert.equal(f.remote.calls.length,4);
});

test('a destination exclusion is preserved when directory metadata is relocated',async()=>{
  const f=fixture();f.config.rules.unshift({name:'private',kind:'regex',pattern:'^target/private/',mode:'ignore'});
  f.remote.set('source/private/note.md','private');f.remote.set('source/public/note.md','public');const engine=f.make();await ok(engine);
  f.remote.moveFolder('source','target');await ok(engine);assert.equal(f.local.files.has('target/private/note.md'),false);assert.equal(f.local.text('target/public/note.md'),'public');
});

test('a changed resource identity forces a download even if a server reuses the same ETag',async()=>{
  const f=fixture();f.remote.set('note.md','old bytes');await ok(f.engine);const tag=f.remote.tags.get('note.md')!;
  f.remote.remove('note.md');f.remote.set('note.md','new bytes');f.remote.tags.set('note.md',tag);await ok(f.engine);
  assert.equal(f.local.text('note.md'),'new bytes');assert.equal(f.engine.progress.downloads,1);
});

test('an existing conflict follows its NAS identity and stays resolvable at the new path',async()=>{
  const f=fixture();f.remote.set('source/note.md','before');await ok(f.engine);
  f.local.set('source/note.md','local version');f.engine.mark('source/note.md');f.remote.set('source/note.md','remote version');await ok(f.engine);
  const copy=f.engine.state.conflicts['source/note.md']!.copyPath;f.remote.moveFolder('source','target');await ok(f.engine);
  assert.equal(f.engine.state.conflicts['source/note.md'],undefined);assert.equal(f.engine.state.conflicts['target/note.md']?.copyPath,copy);
  assert.equal(f.local.text('target/note.md'),'local version');assert.equal(f.local.text(copy),'remote version');
  await f.engine.resolve('target/note.md','remote');assert.equal(f.local.text('target/note.md'),'remote version');assert.deepEqual(f.engine.state.conflicts,{});
});

test('an imported conflict without a common baseline can follow a NAS move without losing either version',async()=>{
  const f=fixture();f.remote.set('source/note.md','NAS version');f.local.set('source/note.md','local import');await ok(f.engine);
  assert.equal(f.engine.state.baselines['source/note.md'],undefined);f.remote.moveFolder('source','target');await ok(f.engine);
  assert.equal(f.local.text('target/note.md'),'local import');const conflict=f.engine.state.conflicts['target/note.md'];assert.ok(conflict);assert.equal(f.local.text(conflict.copyPath),'NAS version');
  await f.engine.resolve('target/note.md','local');assert.equal(decode(f.remote.files.get('target/note.md')!),'local import');
});

test('restart defers offline uploads from stale cached paths until a large edited move is fully discovered',async()=>{
  const f=fixture();for(let i=0;i<240;i++)f.remote.set(`source/area-${i}/deep/note.md`,'before');await ok(f.engine);
  for(let i=0;i<8;i++){const path=`source/area-${i}/deep/note.md`;f.local.set(path,'offline '+i);f.engine.mark(path);}
  await f.engine.checkpoint();f.engine.stop();
  for(let i=0;i<2;i++)f.remote.set(`source/area-${i}/deep/note.md`,'NAS '+i);
  f.remote.moveFolder('source','target');f.remote.reset();
  const stat=f.local.stat.bind(f.local);let oldStats=0;f.local.stat=async path=>{if(path.startsWith('source/'))oldStats++;return stat(path);};
  const restarted=f.make(f.saved);await ok(restarted);assert.ok(oldStats<=480,'Partial batches must not stat every deferred old path');
  assert.equal(f.remote.dirs.has('source'),false);
  assert.equal(f.remote.calls.filter(c=>['MKCOL','PUT','MOVE'].includes(c.method)&&c.path.startsWith('source')).length,0);
  assert.equal(f.remote.calls.filter(c=>c.method==='PROPFIND'&&c.path.startsWith('source/')).length,0);
  for(let i=2;i<8;i++)assert.equal(decode(f.remote.files.get(`target/area-${i}/deep/note.md`)!),'offline '+i);
  assert.equal(Object.keys(restarted.state.conflicts).length,2);
});

test('a folder moved between completed discovery and conditional upload never recreates its old branch',async()=>{
  let armed=false;const f=fixture(remote=>async request=>{
    if(armed&&request.method==='PUT'&&request.url.endsWith('/source/deep/note.md')){armed=false;remote.moveFolder('source','target');}
    return remote.transport(request);
  });
  f.remote.set('source/deep/note.md','before');await ok(f.engine);f.local.set('source/deep/note.md','local edit');f.engine.mark('source/deep/note.md');
  armed=true;f.remote.reset();await f.engine.sync();assert.equal(f.engine.progress.phase,'retrying');assert.equal(f.remote.dirs.has('source'),false);
  await ok(f.engine);assert.equal(decode(f.remote.files.get('target/deep/note.md')!),'local edit');assert.equal(f.remote.dirs.has('source'),false);
  assert.equal(f.remote.calls.filter(c=>c.method==='MKCOL'&&c.path.startsWith('source')).length,0);
});

test('conditional upload retains resource identity until the next directory refresh',async()=>{
  const f=fixture();f.remote.set('source/note.md','before');await ok(f.engine);const id=f.engine.state.baselines['source/note.md']!.id;
  f.local.set('source/note.md','uploaded edit');f.engine.mark('source/note.md');await ok(f.engine);
  assert.equal(f.engine.state.baselines['source/note.md']!.id,id);f.local.set('source/note.md','later offline edit');f.engine.mark('source/note.md');
  f.remote.moveFolder('source','target');await ok(f.engine);assert.equal(decode(f.remote.files.get('target/note.md')!),'later offline edit');assert.equal(f.remote.dirs.has('source'),false);
});

test('one failed old-path probe during individual renames does not block healthy transfers',async()=>{
  const f=fixture();f.remote.set('folder/old.md','before');await ok(f.engine);
  await f.remote.transport({method:'MOVE',url:f.remote.root+'folder/old.md',headers:{Destination:f.remote.root+'folder/new.md',Overwrite:'F'}});
  f.remote.set('healthy.md','healthy');const stat=f.engine.client.stat.bind(f.engine.client);const {DavError}=await import('../src/dav');
  f.engine.client.stat=async path=>{if(path==='folder/old.md')throw new DavError(500,'PROPFIND',path);return stat(path);};
  await f.engine.sync();assert.equal(f.engine.progress.phase,'retrying');assert.match(f.engine.progress.error,/500/);
  assert.equal(f.local.text('healthy.md'),'healthy');assert.equal(f.local.text('folder/old.md'),'before');assert.equal(f.local.files.has('folder/new.md'),false);
  f.engine.client.stat=stat;await ok(f.engine);assert.equal(f.local.text('folder/new.md'),'before');assert.equal(f.local.files.has('folder/old.md'),false);
});

test('a deleted local note never authorizes deleting a replacement resource with a reused ETag',async()=>{
  const f=fixture();f.remote.set('note.md','before');await ok(f.engine);const tag=f.remote.tags.get('note.md')!;
  f.local.files.delete('note.md');f.engine.mark('note.md');f.remote.remove('note.md');f.remote.set('note.md','replacement');f.remote.tags.set('note.md',tag);
  await ok(f.engine);assert.equal(decode(f.remote.files.get('note.md')!),'replacement');assert.ok(f.engine.state.conflicts['note.md']);
});

test('an offline deletion follows its unchanged resource after a NAS folder move and restart',async()=>{
  const f=fixture();f.remote.set('source/note.md','original');await ok(f.engine);
  f.local.files.delete('source/note.md');f.engine.mark('source/note.md');await f.engine.checkpoint();f.engine.stop();
  f.remote.moveFolder('source','target');const restarted=f.make(f.saved);await ok(restarted);
  assert.equal(f.remote.files.has('target/note.md'),false);assert.equal(f.local.files.has('target/note.md'),false);assert.deepEqual(restarted.state.conflicts,{});
});

test('an offline deletion colliding with a moved remote content edit preserves a conflict at the new location',async()=>{
  const f=fixture();f.remote.set('source/note.md','original');await ok(f.engine);
  f.local.files.delete('source/note.md');f.engine.mark('source/note.md');f.remote.moveFolder('source','target');f.remote.set('target/note.md','remote edit');await ok(f.engine);
  const conflict=f.engine.state.conflicts['target/note.md'];assert.ok(conflict);assert.equal(f.local.text(conflict.copyPath),'remote edit');assert.equal(decode(f.remote.files.get('target/note.md')!),'remote edit');
  await f.engine.resolve('target/note.md','local');assert.equal(f.remote.files.has('target/note.md'),false);
});
