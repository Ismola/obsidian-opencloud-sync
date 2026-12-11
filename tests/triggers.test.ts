import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncTriggerManager } from '../src/sync/triggers';
import type { SyncTrigger,SyncOutcome } from '../src/sync/triggers';
import { DEFAULT_DETECTION,PollingPolicy,validateDetection } from '../src/sync/config';
import { upgradedSettings } from '../src/settings-data';
import { FakeClock,flush,gate } from './sync-fixture';
const good:SyncOutcome={success:true,changed:false,retry:false};
function fixture(overrides:Partial<typeof DEFAULT_DETECTION>={}){
  const clock=new FakeClock(),calls:SyncTrigger[]=[];let execute=async(_reason:SyncTrigger):Promise<SyncOutcome>=>good;
  let active=0,maxActive=0,hot=0;
  const manager=new SyncTriggerManager({settings:{...DEFAULT_DETECTION,...overrides},pollSeconds:2,debounceMs:600,clock,localWhileBusy:()=>{hot++;},execute:async reason=>{calls.push(reason);active++;maxActive=Math.max(active,maxActive);try{return await execute(reason);}finally{active--;}}});
  const listener={starts:0,stops:0,restarts:0,start(){this.starts++;},stop(){this.stops++;},restart(){this.restarts++;}};manager.attach(listener);
  return {manager,listener,clock,calls,set execute(value:typeof execute){execute=value;},get maxActive(){return maxActive;},get hot(){return hot;}};
}
test('existing settings retain their fixed polling; fresh installs use hybrid without changing remote target settings',()=>{
  const old=upgradedSettings({pollSeconds:7});assert.equal(old.remoteDetection.mode,'polling');assert.equal(old.remoteDetection.pollingStrategy,'fixed');assert.equal(old.pollSeconds,7);
  const fresh=upgradedSettings(null);assert.equal(fresh.remoteDetection.mode,'hybrid');assert.equal(fresh.remoteDetection.reconciliationSeconds,300);
  const custom=upgradedSettings({remoteDetection:{...DEFAULT_DETECTION,mode:'realtime',onFocus:false}});assert.equal(custom.remoteDetection.mode,'realtime');assert.equal(custom.remoteDetection.onFocus,false);
  for(const bad of [{...DEFAULT_DETECTION,minPollSeconds:NaN},{...DEFAULT_DETECTION,maxPollSeconds:1},{...DEFAULT_DETECTION,reconciliationSeconds:0}])assert.throws(()=>validateDetection(bad));
});
test('polling-only never opens SSE and preserves a fixed two-second interval',async()=>{
  const f=fixture({mode:'polling',pollingStrategy:'fixed'});f.manager.start();await f.clock.advance(0);assert.deepEqual(f.calls,['STARTUP']);assert.equal(f.listener.starts,0);
  await f.clock.advance(6000);assert.deepEqual(f.calls,['STARTUP','REMOTE_POLL','REMOTE_POLL','REMOTE_POLL']);f.manager.stop();assert.equal(f.clock.timers.size,0);
});
test('hybrid does no frequent polling while connected and reconciles every five minutes',async()=>{
  const f=fixture();f.manager.start();f.manager.connection({status:'CONNECTED',reason:'',reconnects:0,nextAttemptAt:0});await f.clock.advance(0);
  assert.equal(f.calls.length,1);assert.equal(f.manager.state.mechanism,'sse');await f.clock.advance(299999);assert.equal(f.calls.length,1);
  await f.clock.advance(1);assert.equal(f.calls.length,2);assert.equal(f.calls[1],'RECONCILIATION');assert.ok(f.manager.state.lastReconciliationAt);f.manager.stop();
});
test('hybrid falls back after disconnect and returns to SSE with a new consistency check',async()=>{
  const f=fixture();f.manager.start();f.manager.connection({status:'CONNECTED',reason:'',reconnects:0,nextAttemptAt:0});await f.clock.advance(0);
  f.manager.connection({status:'RECONNECTING',reason:'Connection interrupted',reconnects:1,nextAttemptAt:f.clock.now()+1000});assert.equal(f.manager.state.status,'POLLING_FALLBACK');
  await f.clock.advance(2000);assert.equal(f.calls[f.calls.length-1],'REMOTE_POLL');
  f.manager.connection({status:'CONNECTED',reason:'',reconnects:1,nextAttemptAt:0});await f.clock.advance(0);assert.equal(f.calls[f.calls.length-1],'RECONCILIATION');const count=f.calls.length;await f.clock.advance(60000);assert.equal(f.calls.length,count);f.manager.stop();
});
test('realtime reports unavailable SSE without frequent polling, but keeps safety checks and local edits',async()=>{
  const f=fixture({mode:'realtime'});f.manager.start();f.manager.connection({status:'UNSUPPORTED',reason:'No endpoint',reconnects:1,nextAttemptAt:0});await f.clock.advance(0);
  assert.equal(f.manager.state.status,'UNSUPPORTED');await f.clock.advance(60000);assert.equal(f.calls.length,1);
  const local=f.manager.request('LOCAL_CHANGE');await f.clock.advance(600);await local;assert.equal(f.calls[f.calls.length-1],'LOCAL_CHANGE');
  await f.clock.advance(239400);assert.equal(f.calls[f.calls.length-1],'RECONCILIATION');f.manager.stop();
});
test('events received after the running snapshot cause exactly one follow-up, including a late event during that follow-up',async()=>{
  const f=fixture();const first=gate(),second=gate();let round=0;f.execute=async()=>{if(++round===1)await first.promise;else if(round===2)await second.promise;return good;};
  f.manager.start();await f.clock.advance(0);assert.equal(f.manager.running,true);
  for(let i=0;i<10000;i++)f.manager.event('file-touched','reconcile');void f.manager.request('LOCAL_CHANGE');await f.clock.advance(2500);assert.equal(f.hot,1);
  first.resolve();await flush();await f.clock.advance(0);assert.equal(f.calls.length,2);
  const manual=f.manager.request('MANUAL');second.resolve();await flush();await f.clock.advance(0);await manual;
  assert.equal(f.calls.length,3);assert.equal(f.maxActive,1);assert.equal(f.manager.pendingTriggers.length,0);f.manager.stop();assert.equal(f.clock.timers.size,0);
});
test('debounce has a two-second maximum even under continuous edits',async()=>{
  const f=fixture();f.manager.start();await f.clock.advance(0);f.manager.connection({status:'CONNECTED',reason:'',reconnects:0,nextAttemptAt:0});await f.clock.advance(0);const count=f.calls.length;
  for(let i=0;i<10;i++){void f.manager.request('LOCAL_CHANGE');await f.clock.advance(199);}
  assert.equal(f.calls.length,count);await f.clock.advance(10);assert.equal(f.calls.length,count+1);f.manager.stop();
});
test('adaptive activity intervals obey min/max, while errors use independent backoff',async()=>{
  const config={...DEFAULT_DETECTION,minPollSeconds:2,maxPollSeconds:60},p=new PollingPolicy(config,7);const intervals=[p.seconds];for(let i=0;i<5;i++){p.completed(false);intervals.push(p.seconds);}assert.deepEqual(intervals,[2,5,10,20,30,60]);p.activity();assert.equal(p.seconds,2);
  const f=fixture({mode:'polling'});let fail=true;f.execute=async()=>fail?{success:false,changed:false,retry:true}:good;f.manager.start();await f.clock.advance(0);assert.equal(f.calls.length,1);
  void f.manager.request('REMOTE_EVENT');await f.clock.advance(9999);assert.equal(f.calls.length,1);await f.clock.advance(1);assert.equal(f.calls.length,2);
  fail=false;f.manager.setOnline(false);f.manager.setOnline(true);await f.clock.advance(0);assert.equal(f.calls.length,3);assert.equal(f.manager.state.lastTrigger,'RECONNECT');f.manager.stop();
});
test('offline, background, configuration teardown and wake after a delayed timer release timers without losing queued changes',async()=>{
  const f=fixture();f.manager.start();await f.clock.advance(0);f.manager.setOnline(false);assert.equal(f.clock.timers.size,0);await f.manager.request('LOCAL_CHANGE');assert.equal(f.manager.pendingTriggers.length,1);
  await f.clock.advance(60000);assert.equal(f.calls.length,1);f.manager.setOnline(true);await f.clock.advance(0);assert.equal(f.calls.length,2);
  f.manager.suspend();assert.equal(f.clock.timers.size,0);f.manager.resume();await f.clock.advance(0);assert.equal(f.calls.length,3);assert.equal(f.listener.restarts,2);
  // Model a suspended OS resuming a timer without a visibility event.
  f.clock.time+=3600000;await f.clock.advance(0);assert.equal(f.calls[f.calls.length-1],'RECONCILIATION');assert.equal(f.listener.restarts,3);
  f.manager.stop();await f.manager.request('MANUAL');assert.equal(f.clock.timers.size,0);assert.equal(f.manager.state.status,'DISABLED');
});
test('ignored events, duplicates and malformed payloads never start transfers, and every stream connection still reconciles',async()=>{
  const f=fixture();f.manager.start();await f.clock.advance(0);for(let i=0;i<100;i++){f.manager.event('favorite','ignore');f.manager.event('file-touched','duplicate');f.manager.event('bad','invalid');}
  assert.equal(f.calls.length,1);assert.equal(f.manager.state.ignoredEvents,100);assert.equal(f.manager.state.duplicateEvents,100);assert.equal(f.manager.state.invalidEvents,100);
  f.manager.connection({status:'CONNECTED',reason:'',reconnects:0,nextAttemptAt:0});await f.clock.advance(0);assert.equal(f.calls.length,2);f.manager.stop();
});

test('manual requests share one bounded batch completion promise during an active check',async()=>{
  const f=fixture(),held=gate();f.execute=async()=>{await held.promise;return good;};f.manager.start();await f.clock.advance(0);
  const requests=Array.from({length:2000},()=>f.manager.request('MANUAL'));assert.ok(requests.every(promise=>promise===requests[0]));
  held.resolve();await flush();await f.clock.advance(0);await Promise.all(requests);assert.equal(f.calls.length,2);assert.equal(f.maxActive,1);f.manager.stop();
});
test('older long fixed intervals migrate safely; incomplete discovery retries without an outage cooldown',async()=>{
  const old=upgradedSettings({pollSeconds:300});assert.equal(old.pollSeconds,300);assert.doesNotThrow(()=>validateDetection(old.remoteDetection));
  const f=fixture({mode:'polling',pollingStrategy:'fixed'});let initial=true;f.execute=async()=>{if(initial){initial=false;return {success:true,changed:true,retry:true,complete:false};}return good;};
  f.manager.start();await f.clock.advance(0);assert.equal(f.manager.state.lastReconciliationAt,0);await f.clock.advance(2000);assert.equal(f.calls.length,2);assert.ok(f.manager.state.lastReconciliationAt);f.manager.stop();
});
test('starting offline queues startup even if optional reconnect activation is disabled',async()=>{
  const clock=new FakeClock();let calls=0;const manager=new SyncTriggerManager({settings:{...DEFAULT_DETECTION,onReconnect:false},pollSeconds:2,debounceMs:600,online:false,clock,execute:async()=>{calls++;return good;}});
  manager.start();assert.equal(calls,0);assert.ok(manager.pendingTriggers.includes('STARTUP'));manager.setOnline(true);await clock.advance(0);assert.equal(calls,1);manager.stop();
});

test('desktop foreground checks retain a healthy stream and legacy migration adds no focus activation',async()=>{
  const legacy=upgradedSettings({pollSeconds:2});assert.equal(legacy.remoteDetection.onFocus,false);
  const f=fixture();f.manager.start();f.manager.connection({status:'CONNECTED',reason:'',reconnects:0,nextAttemptAt:0});await f.clock.advance(0);f.manager.resume();await f.clock.advance(0);assert.equal(f.calls[f.calls.length-1],'RESUME');assert.equal(f.listener.restarts,0);f.manager.stop();
});

test('offline local changes debounce small checkpoints without starting HTTP work, and teardown cancels pending callbacks',async()=>{
  const clock=new FakeClock();let checks=0,saves=0;
  const manager=new SyncTriggerManager({settings:DEFAULT_DETECTION,pollSeconds:2,debounceMs:600,online:false,clock,execute:async()=>{checks++;return good;},checkpoint:async()=>{saves++;}});
  manager.start();for(let i=0;i<1000;i++)manager.notify('LOCAL_CHANGE');await clock.advance(599);assert.equal(saves,0);await clock.advance(1);assert.equal(saves,1);assert.equal(checks,0);
  manager.notify('LOCAL_CHANGE');manager.stop();await clock.advance(3000);assert.equal(saves,1);assert.equal(clock.timers.size,0);
});
