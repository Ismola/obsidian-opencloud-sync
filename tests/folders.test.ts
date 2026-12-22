import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../src/engine';
import { DavError } from '../src/dav';
import type { State } from '../src/types';
import { MemoryDav, MemoryVault, settings } from './helpers';

function fixture() {
  const config=settings();config.syncDeletions=true;
  const remote=new MemoryDav(),local=new MemoryVault();let saved:State|undefined;
  const create=()=>new SyncEngine(config,'fake',local,remote.transport,saved,async state=>{saved=structuredClone(state);});
  return {config,remote,local,create,engine:create()};
}
async function sync(engine:SyncEngine) {await engine.sync();assert.equal(engine.progress.phase,'idle',engine.progress.error);}
function removeFolder(remote:MemoryDav,path:string) {
  for(const file of [...remote.files.keys()])if(file.startsWith(path+'/'))remote.remove(file);
  for(const folder of [...remote.dirs])if(folder===path||folder.startsWith(path+'/')){remote.dirs.delete(folder);remote.tags.delete(folder);}
  remote.touch(path);remote.tags.delete(path);
}

test('moving a NAS folder removes its old empty local ancestors and preserves the new note',async()=>{
  const {engine,remote,local}=fixture();remote.set('old/nested/note.md','note');await sync(engine);
  remote.set('new/nested/note.md','note');removeFolder(remote,'old');await sync(engine);
  assert.equal(local.text('new/nested/note.md'),'note');assert.equal(local.files.has('old/nested/note.md'),false);
  assert.equal(local.dirs.has('old/nested'),false);assert.equal(local.dirs.has('old'),false);
  assert.equal(local.dirs.has('new/nested'),true);
  remote.reset();local.reads=0;await sync(engine);
  assert.equal(remote.calls.length,1);assert.equal(remote.calls[0]?.depth,'0');assert.equal(local.reads,0);
});
test('deleting only a NAS note preserves its still-existing empty parent folder',async()=>{
  const {engine,remote,local}=fixture();remote.set('retained/note.txt','note');await sync(engine);
  remote.remove('retained/note.txt');await sync(engine);
  assert.equal(local.files.has('retained/note.txt'),false);assert.equal(local.dirs.has('retained'),true);
  removeFolder(remote,'retained');await sync(engine);assert.equal(local.dirs.has('retained'),false);
});
test('remote moves retain ignored files, hidden files and manually created empty child folders',async()=>{
  for(const child of ['photo.png','.private','manual-empty-folder']) {
    const {engine,remote,local}=fixture();remote.set('old/note.md','note');await sync(engine);
    if(child==='manual-empty-folder')local.dirs.add('old/'+child);else local.set('old/'+child,'keep');
    remote.set('new/note.md','note');removeFolder(remote,'old');await sync(engine);
    assert.equal(local.dirs.has('old'),true);assert.equal(local.files.has('old/note.md'),false);
    if(child!=='manual-empty-folder')assert.equal(local.text('old/'+child),'keep');
  }
});
test('a remote move preserves a concurrently edited local note and its folder',async()=>{
  const {engine,remote,local}=fixture();remote.set('old/note.md','note');await sync(engine);
  local.set('old/note.md','offline edit');engine.mark('old/note.md');
  remote.set('new/note.md','note');removeFolder(remote,'old');await sync(engine);
  assert.equal(local.text('old/note.md'),'offline edit');assert.equal(local.dirs.has('old'),true);
  assert.equal(new TextDecoder().decode(remote.files.get('old/note.md')),'offline edit');
});
test('disabling propagation preserves old local folders and notes',async()=>{
  const f=fixture();f.config.syncDeletions=false;f.remote.set('old/note.md','note');await sync(f.engine);
  removeFolder(f.remote,'old');await sync(f.engine);
  assert.equal(f.local.text('old/note.md'),'note');assert.equal(f.local.dirs.has('old'),true);
});
test('a failed discovery cannot remove empty local folders',async()=>{
  const {engine,remote,local}=fixture();remote.set('old/note.md','note');await sync(engine);
  local.files.delete('old/note.md');removeFolder(remote,'old');remote.malformed=true;
  await engine.sync();assert.equal(engine.progress.phase,'error');assert.equal(local.dirs.has('old'),true);
  remote.malformed=false;await sync(engine);assert.equal(local.dirs.has('old'),false);
});
test('empty folder checks survive an HTTP error and a restart without losing their parents',async()=>{
  const f=fixture();f.remote.set('old/nested/note.md','note');await sync(f.engine);
  removeFolder(f.remote,'old');const stat=f.engine.client.stat.bind(f.engine.client);
  f.engine.client.stat=async path=>{if(path==='old')throw new DavError(500,'PROPFIND',path);return stat(path);};
  await f.engine.sync();assert.equal(f.engine.progress.phase,'retrying');
  assert.equal(f.local.dirs.has('old/nested'),true);assert.equal(f.local.dirs.has('old'),true);
  assert.deepEqual(new Set(f.engine.state.pendingFolders),new Set(['old','old/nested']));
  const next=f.create();await sync(next);assert.equal(f.local.dirs.has('old'),false);assert.equal(f.local.dirs.has('old/nested'),false);
});
test('a folder re-created by another NAS client during the move is retained',async()=>{
  const {engine,remote,local}=fixture();remote.set('old/note.md','note');await sync(engine);
  removeFolder(remote,'old');const stat=engine.client.stat.bind(engine.client);
  engine.client.stat=async path=>{if(path==='old')remote.mkdir('old');return stat(path);};
  await sync(engine);assert.equal(local.files.has('old/note.md'),false);assert.equal(local.dirs.has('old'),true);
});
test('arbitrary empty local folders, even matching a removed NAS media folder, are preserved',async()=>{
  const f=fixture();f.local.dirs.add('manual');f.local.dirs.add('.hidden');
  f.local.dirs.add('NAS images');f.remote.mkdir('NAS images');
  f.remote.set('old/note.md','note');await sync(f.engine);removeFolder(f.remote,'NAS images');
  removeFolder(f.remote,'old');await sync(f.engine);assert.equal(f.local.dirs.has('manual'),true);assert.equal(f.local.dirs.has('.hidden'),true);
  assert.equal(f.local.dirs.has('NAS images'),true);
});
test('an optional bulk deletion guard runs before removing folders',async()=>{
  const f=fixture();f.config.remoteDeletionLimit=1;
  f.remote.set('old/a.md','a');f.remote.set('old/b.md','b');await sync(f.engine);removeFolder(f.remote,'old');
  await f.engine.sync();assert.equal(f.engine.progress.phase,'error');assert.equal(f.local.dirs.has('old'),true);
  assert.equal(f.local.files.has('old/a.md'),true);f.config.remoteDeletionLimit=0;
  await sync(f.engine);assert.equal(f.local.dirs.has('old'),false);
});

test('mobile index lag retains empty folder jobs and parents across a restart',async()=>{
  const f=fixture();f.remote.set('old/deep/note.md','NAS');await sync(f.engine);
  removeFolder(f.remote,'old');
  const remove=f.local.removeEmptyFolder.bind(f.local);
  f.local.removeEmptyFolder=async path=>path==='old/deep'?'retry':remove(path);
  await f.engine.sync();assert.equal(f.engine.progress.phase,'retrying');
  assert.deepEqual(new Set(f.engine.state.pendingFolders),new Set(['old/deep','old']));
  f.local.removeEmptyFolder=remove;
  const restarted=f.create();await sync(restarted);
  assert.equal(f.local.dirs.has('old/deep'),false);assert.equal(f.local.dirs.has('old'),false);
  assert.equal(restarted.pendingFolders,0);assert.equal(f.local.files.has('old/deep/note.md'),false);
});

test('an upgrade repairs managed orphan folders even when remote ETags are unchanged',async()=>{
  const f=fixture();f.remote.set('current/note.md','NAS');await sync(f.engine);
  const state=structuredClone(f.engine.state);delete state.folderCleanupVersion;
  state.managedFolders=[...state.managedFolders??[],'legacy','legacy/deep'];
  f.local.dirs.add('legacy');f.local.dirs.add('legacy/deep');
  const engine=new SyncEngine(f.config,'fake',f.local,f.remote.transport,state,async()=>{});
  await sync(engine);assert.equal(f.local.dirs.has('legacy'),false);assert.equal(f.local.dirs.has('legacy/deep'),false);
  f.remote.reset();f.local.reads=0;await sync(engine);
  assert.equal(f.remote.calls.length,1);assert.equal(f.local.reads,0);
});
