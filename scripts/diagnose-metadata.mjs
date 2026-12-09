/** Read-only saved WebDAV diagnostics for one explicitly selected remote path. */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import assert from 'node:assert/strict';
process.loadEnvFile('.env');const env=process.env;
for(const key of ['OPENCLOUD_URL','OPENCLOUD_SPACE_ID','OPENCLOUD_USERNAME','OPENCLOUD_PASSWORD'])assert.ok(env[key],`Missing ${key}`);
const path=process.argv[2]?.replace(/^\//,'');
assert.ok(path&&path.length<=4096&&!/[\\\x00-\x1f\x7f]/.test(path)&&path.split('/').every(part=>part&&part!=='.'&&part!=='..'),'Pass one remote relative file path as the argument.');
const space=env.OPENCLOUD_URL.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(env.OPENCLOUD_SPACE_ID);
const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
const noteUrl=space+'/'+path.split('/').map(encodeURIComponent).join('/');
const parentUrl=space+'/'+parent.split('/').map(encodeURIComponent).join('/');
const collection='postman/collections/opencloud-metadata';
const lint=spawnSync('postman',['collection','lint',collection,'--fail-severity','warning'],{encoding:'utf8'});process.stdout.write(lint.stdout);if(lint.status!==0)process.exit(lint.status??1);
await mkdir('.private',{recursive:true,mode:0o700});const temp=await mkdtemp('.private/metadata-');
try {
 const rows=temp+'/rows.json';await writeFile(rows,JSON.stringify([{space_url:space,parent_url:parentUrl,note_url:noteUrl,auth_user:env.OPENCLOUD_USERNAME,auth_password:env.OPENCLOUD_PASSWORD}]),{mode:0o600});
 const result=spawnSync('postman',['collection','run',collection,'-d',rows,'--no-report-events'],{encoding:'utf8',timeout:120000});
 let output=(result.stdout??'')+(result.stderr??'');
 for(const [value,replacement]of [[noteUrl,'https://cloud.example.com/selected-folder/selected-note.md'],[parentUrl,'https://cloud.example.com/selected-folder'],[space,'https://cloud.example.com/test-space'],[env.OPENCLOUD_URL,'https://cloud.example.com'],[env.OPENCLOUD_PASSWORD,'[REDACTED]']])output=output.replaceAll(value,replacement);
 await mkdir('artifacts',{recursive:true});await writeFile('artifacts/metadata-diagnostic.txt',output);process.stdout.write(output);process.exitCode=result.status??1;
} finally {await rm(temp,{recursive:true,force:true});}
