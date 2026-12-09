import test from 'node:test';
import assert from 'node:assert/strict';
import { ScreenAwake } from '../src/awake';
import { DEFAULTS } from '../src/types';
import { targetKey } from '../src/engine';
import { settings } from './helpers';
const settle=()=>new Promise<void>(resolve=>setImmediate(resolve));
class Lock extends EventTarget implements WakeLockSentinel {
  released=false;readonly type='screen' as const;onrelease:((this:WakeLockSentinel,ev:Event)=>unknown)|null=null;
  releases=0;
  async release():Promise<void>{this.releases++;this.systemRelease();}
  systemRelease():void{this.released=true;this.dispatchEvent(new Event('release'));}
}
function fixture(){
  const locks:Lock[]=[];
  const api={request:async(type:WakeLockType)=>{assert.equal(type,'screen');const lock=new Lock();locks.push(lock);return lock;}};
  return {locks,awake:new ScreenAwake(api)};
}
test('screen wake lock is acquired only on demand, released when leaving, and reacquired on return',async()=>{
  const {awake,locks}=fixture();assert.equal(locks.length,0);assert.equal(awake.status,'off');
  awake.setWanted(true);await settle();assert.equal(awake.status,'active');assert.equal(locks.length,1);
  awake.setWanted(true);await settle();assert.equal(locks.length,1);
  awake.setWanted(false);assert.equal(locks[0]!.released,true);assert.equal(awake.status,'off');
  awake.setWanted(true);await settle();assert.equal(locks.length,2);assert.equal(awake.status,'active');awake.dispose();
});
test('switching away during a pending request immediately releases the late lock',async()=>{
  let resolve!:(lock:WakeLockSentinel)=>void;const awake=new ScreenAwake({request:()=>new Promise(r=>{resolve=r;})});
  awake.setWanted(true);assert.equal(awake.status,'requesting');awake.setWanted(false);
  const lock=new Lock();resolve(lock);await settle();assert.equal(lock.released,true);assert.equal(awake.status,'off');
});
test('unloading during a pending request cannot leave the screen awake',async()=>{
  let resolve!:(lock:WakeLockSentinel)=>void;const awake=new ScreenAwake({request:()=>new Promise(r=>{resolve=r;})});
  awake.setWanted(true);awake.dispose();const lock=new Lock();resolve(lock);await settle();
  assert.equal(lock.released,true);awake.setWanted(true);await settle();assert.equal(awake.status,'off');
});
test('rapid tab switches share a pending acquisition and use its lock only if still wanted',async()=>{
  let resolve!:(lock:WakeLockSentinel)=>void;let requests=0;
  const awake=new ScreenAwake({request:()=>{requests++;return new Promise(r=>{resolve=r;});}});
  awake.setWanted(true);awake.setWanted(false);awake.setWanted(true);awake.retry();assert.equal(requests,1);
  const lock=new Lock();resolve(lock);await settle();assert.equal(lock.released,false);assert.equal(awake.status,'active');awake.dispose();
});
test('unsupported devices report the limitation without throwing',()=>{
  const awake=new ScreenAwake(undefined);awake.setWanted(true);assert.equal(awake.status,'unsupported');awake.retry();assert.equal(awake.status,'unsupported');awake.dispose();
});
test('a rejected wake lock remains unavailable until a user retry or renewed demand',async()=>{
  let requests=0;const lock=new Lock();const awake=new ScreenAwake({request:async()=>{if(++requests===1)throw new Error('Low battery');return lock;}});
  awake.setWanted(true);await settle();assert.equal(awake.status,'unavailable');awake.setWanted(true);await settle();assert.equal(requests,1);
  awake.retry();await settle();assert.equal(requests,2);assert.equal(awake.status,'active');awake.dispose();
});
test('an OS release does not cause a retry loop and can be retried explicitly',async()=>{
  const {awake,locks}=fixture();awake.setWanted(true);await settle();locks[0]!.systemRelease();
  assert.equal(awake.status,'released');awake.setWanted(true);await settle();assert.equal(locks.length,1);
  awake.retry();await settle();assert.equal(locks.length,2);assert.equal(awake.status,'active');awake.dispose();
});
test('an old sentinel release cannot clear the current screen lock',async()=>{
  const {awake,locks}=fixture();awake.setWanted(true);await settle();awake.setWanted(false);awake.setWanted(true);await settle();
  locks[0]!.systemRelease();assert.equal(awake.status,'active');assert.equal(locks[1]!.released,false);awake.dispose();assert.equal(locks[1]!.released,true);
});
test('an already-released sentinel is never shown as active',async()=>{
  const lock=new Lock();lock.systemRelease();const awake=new ScreenAwake({request:async()=>lock});awake.setWanted(true);await settle();assert.equal(awake.status,'released');awake.dispose();
});
test('screen awake defaults on and changing it preserves the synchronization target',()=>{
  assert.equal(DEFAULTS.keepScreenAwake,true);const config=settings();assert.equal(targetKey(config),targetKey({...config,keepScreenAwake:false}));
});
