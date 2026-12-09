import test from 'node:test';
import assert from 'node:assert/strict';
import { FailureAlerts } from '../src/alerts';
import { idleProgress, DEFAULTS } from '../src/types';
import type { Progress } from '../src/types';
import { targetKey } from '../src/engine';
import { settings } from './helpers';
const context={enabled:true,visible:true,dashboardOpen:false};
const error=():Progress=>({...idleProgress(),phase:'error',error:'OpenCloud returned HTTP 500. GET /note.md'});
const retry=():Progress=>({...idleProgress(),phase:'retrying',error:'OpenCloud returned HTTP 412. GET /note.md'});
test('errors outside the dashboard produce one notice and remind at most every five minutes',()=>{
  let now=0;const alerts=new FailureAlerts(()=>now);
  assert.equal(alerts.update(error(),1,context)?.kind,'error');now=1000;assert.equal(alerts.update(error(),1,context),undefined);
  now=299999;assert.equal(alerts.update({...error(),error:'HTTP 500. GET /different.md'},1,context),undefined);
  now=300000;assert.equal(alerts.update(error(),1,context)?.kind,'error');
});
test('a recovered incident can alert again but rapid connection flaps cannot spam notices',()=>{
  let now=0;const alerts=new FailureAlerts(()=>now);assert.ok(alerts.update(error(),0,context));
  now=1000;alerts.update(idleProgress(),0,context);now=2000;assert.equal(alerts.update(error(),0,context),undefined);
  now=60000;assert.ok(alerts.update(error(),0,context));
});
test('repeated 412 jobs alert after a minute without transfer progress across polling cycles',()=>{
  let now=0;const alerts=new FailureAlerts(()=>now);assert.equal(alerts.update(retry(),1,context),undefined);
  now=30000;alerts.update({...idleProgress(),phase:'checking'},1,context);
  now=59999;assert.equal(alerts.update(retry(),1,context),undefined);now=60000;
  assert.equal(alerts.update(retry(),1,context)?.kind,'stalled');
});
test('real transfers and a shrinking pending queue restart the stalled timer',()=>{
  let now=0;const alerts=new FailureAlerts(()=>now);alerts.update(retry(),3,context);
  now=50000;alerts.update({...retry(),downloads:1},2,context);now=60000;alerts.update({...idleProgress(),phase:'checking'},2,context);
  now=109999;assert.equal(alerts.update(retry(),2,context),undefined);now=110000;assert.equal(alerts.update(retry(),2,context)?.kind,'stalled');
});
test('dashboard, background and disabled notifications are quiet without consuming the next notice',()=>{
  const alerts=new FailureAlerts(()=>0);
  assert.equal(alerts.update(error(),1,{...context,dashboardOpen:true}),undefined);
  assert.equal(alerts.update(error(),1,{...context,visible:false}),undefined);
  assert.equal(alerts.update(error(),1,{...context,enabled:false}),undefined);
  assert.ok(alerts.update(error(),1,context));
});
test('explicit pause and healthy idle do not warn about old pending work',()=>{
  let now=0;const alerts=new FailureAlerts(()=>now);alerts.update(retry(),1,context);now=120000;
  assert.equal(alerts.update({...idleProgress(),phase:'paused'},1,context),undefined);
  assert.equal(alerts.update(retry(),1,context),undefined);assert.equal(alerts.update(idleProgress(),0,context),undefined);
});
test('long discovery and short conditional retries do not raise stuck notices',()=>{
  let now=0;const alerts=new FailureAlerts(()=>now);alerts.update({...idleProgress(),phase:'discovering',scanComplete:false},20,context);
  now=120000;assert.equal(alerts.update({...idleProgress(),phase:'discovering',scanComplete:false},20,context),undefined);
  assert.equal(new FailureAlerts(()=>0).update(retry(),1,context),undefined);
});
test('isolated server failures notify while another note can continue syncing',()=>{
  const alerts=new FailureAlerts(()=>0);assert.equal(alerts.update({...retry(),failed:1,error:'HTTP 500. GET /broken.md'},1,context)?.kind,'error');
});
test('notifications default on without changing the synchronization target',()=>{
  assert.equal(DEFAULTS.notifySyncFailures,true);const config=settings();const key=targetKey(config);config.notifySyncFailures=false;assert.equal(targetKey(config),key);
});
