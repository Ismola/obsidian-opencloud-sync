/** Finite live auth checks. Streams are tested separately in native Obsidian. */
import {spawnSync} from 'node:child_process';
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import assert from 'node:assert/strict';
process.loadEnvFile('.env');
const server=process.env.OPENCLOUD_URL;assert.ok(server);
const endpoint=server.replace(/\/+$/,'')+'/ocs/v2.php/apps/notifications/api/v1/notifications/sse';
await mkdir('.private',{recursive:true,mode:0o700});const temp=await mkdtemp('.private/sse-auth-');
try{
 const file=temp+'/rows.json';await writeFile(file,JSON.stringify([{test_url:endpoint}]),{mode:0o600});
 const collection='postman/collections/opencloud-sse';
 const lint=spawnSync('postman',['collection','lint',collection,'--fail-severity','warning'],{encoding:'utf8'});assert.equal(lint.status,0,'Saved SSE auth lint failed');
 const result=spawnSync('postman',['collection','run',collection,'-d',file,'--no-report-events'],{encoding:'utf8',timeout:60000});
 let output=(result.stdout??'')+(result.stderr??'');
 for(const key of ['OPENCLOUD_URL','OPENCLOUD_TUNNEL_URL','OPENCLOUD_SPACE_ID','OPENCLOUD_PASSWORD'])if(process.env[key])output=output.replaceAll(process.env[key],key==='OPENCLOUD_URL'?'https://cloud.example.com':'[REDACTED]');
 await writeFile('artifacts/postman-sse-auth.txt',output);console.log('Saved SSE auth assertions exit:',result.status);assert.equal(result.status,0,'SSE auth assertions failed; see sanitized artifact.');
}finally{await rm(temp,{recursive:true,force:true});}
