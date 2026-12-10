/** Read-only inventory. Original paths stay in an ignored, mode-600 file. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { DavClient } from '../src/dav';
import { DEFAULTS } from '../src/types';
import { parallel } from '../src/util';
process.loadEnvFile('.env');
const required=(key:string)=>{const value=process.env[key];assert.ok(value,`Missing ${key}`);return value;};
const config={...structuredClone(DEFAULTS),url:required('OPENCLOUD_URL'),spaceId:required('OPENCLOUD_SPACE_ID'),username:required('OPENCLOUD_USERNAME'),remotePath:'/'};
let requests=0;const started=performance.now();
const client=new DavClient(config,required('OPENCLOUD_PASSWORD'),async request=>{
  assert.equal(request.method,'PROPFIND','Inventory is read-only');requests++;
  try{const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:'error',signal:AbortSignal.timeout(30000)});return {status:response.status,headers:Object.fromEntries(response.headers.entries()),data:await response.arrayBuffer()};}
  catch{throw Error('Read-only NAS inventory connection failed.');}
});
const folders=[''];let head=0;const notes:{path:string;size:number}[]=[];const seen=new Set(['']);let others=0;
const limit=Number(process.env.NAS_LAYOUT_FOLDERS??1500);
try {
  while(head<folders.length&&head<limit){
    const batch=folders.slice(head,Math.min(head+32,limit));head+=batch.length;
    await parallel(batch,4,async path=>{for(const entry of await client.list(path)){
      if(entry.path===path||entry.path.split('/').some(part=>part.startsWith('.')))continue;
      if(entry.directory){if(!seen.has(entry.path)){seen.add(entry.path);folders.push(entry.path);}}
      else if(/\.(md|txt)$/i.test(entry.path))notes.push({path:entry.path,size:entry.size});else others++;
    }});
    if(head%128===0)console.log(JSON.stringify({stage:'read_only_inventory',foldersChecked:head,notesFound:notes.length,foldersWaiting:folders.length-head}));
  }
  await mkdir('.private',{recursive:true,mode:0o700});
  await writeFile('.private/nas-layout.json',JSON.stringify({folders:folders.slice(0,head),notes}),{mode:0o600});
  const depthCounts:Record<number,number>={};for(const note of notes){const depth=note.path.split('/').length-1;depthCounts[depth]=(depthCounts[depth]??0)+1;}
  const report={readOnly:true,foldersChecked:head,foldersDiscovered:folders.length,complete:head===folders.length,notes:notes.length,otherFiles:others,requests,elapsedMs:Math.round(performance.now()-started),noteFolderDepthCounts:depthCounts,originalPathsPublished:false};
  await mkdir('artifacts',{recursive:true});await writeFile('artifacts/nas-layout.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
} finally {client.stop();}
