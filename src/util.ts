export const sleep = (ms: number): Promise<void> => new Promise(resolve=>setTimeout(resolve,ms));
export class SyncStoppedError extends Error { constructor(){super('Synchronization paused.');} }
export function arrayBuffer(bytes: Uint8Array): ArrayBuffer { return bytes.slice().buffer as ArrayBuffer; }
export function basicAuthorization(username:string,password:string):string {
  return 'Basic '+btoa(Array.from(new TextEncoder().encode(username+':'+password),byte=>String.fromCharCode(byte)).join(''));
}
export async function hash(bytes: Uint8Array): Promise<string> {
  const digest=await crypto.subtle.digest('SHA-256',arrayBuffer(bytes));
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
export async function parallel<T>(items: T[], limit: number, fn: (item:T)=>Promise<void>): Promise<void> {
  let index=0; let failure: unknown;
  await Promise.all(Array.from({length:Math.min(Math.max(1,limit),items.length)},async()=>{
    while(index<items.length && !failure) { const item=items[index++]!;try {await fn(item);} catch(error){failure=error;} }
  }));
  if(failure)throw failure;
}
export function bytesEqual(a: Uint8Array,b: Uint8Array): boolean {
  if(a.length!==b.length)return false;
  for(let i=0;i<a.length;i++)if(a[i]!==b[i])return false;
  return true;
}
