import { PollingPolicy,systemClock,validateDetection } from './config';
import type { Clock,RemoteDetectionSettings } from './config';
import type { SseConnection,SseStatus } from './sse';

export type SyncTrigger='LOCAL_CHANGE'|'REMOTE_EVENT'|'REMOTE_POLL'|'STARTUP'|'RECONNECT'|'RESUME'|'FOCUS'|'MANUAL'|'RECONCILIATION'|'RETRY';
export interface SyncOutcome {success:boolean;changed:boolean;retry:boolean;complete?:boolean}
export interface DetectionSnapshot {
  mode:RemoteDetectionSettings['mode'];status:SseStatus|'POLLING'|'POLLING_FALLBACK';mechanism:'sse'|'polling'|'none';
  sse:SseStatus;fallbackReason:string;reconnections:number;lastEventAt:number;lastEventType:string;
  lastTrigger:SyncTrigger|'';lastCheckAt:number;lastReconciliationAt:number;nextCheckAt:number;
  acceptedEvents:number;ignoredEvents:number;duplicateEvents:number;invalidEvents:number;suspended:boolean;
}
export const disabledDetection=():DetectionSnapshot=>({mode:'polling',status:'DISABLED',mechanism:'none',sse:'DISABLED',fallbackReason:'',reconnections:0,lastEventAt:0,lastEventType:'',lastTrigger:'',lastCheckAt:0,lastReconciliationAt:0,nextCheckAt:0,acceptedEvents:0,ignoredEvents:0,duplicateEvents:0,invalidEvents:0,suspended:false});
export interface ListenerControl {start():void;stop(status?:SseStatus):void;restart():void}
interface CoordinatorOptions {
  settings:RemoteDetectionSettings;pollSeconds:number;debounceMs:number;
  execute:(trigger:SyncTrigger)=>Promise<SyncOutcome>;changed?:(state:DetectionSnapshot)=>void;
  localWhileBusy?:()=>void;checkpoint?:()=>Promise<void>;clock?:Clock;online?:boolean;
}
const priority:SyncTrigger[]=['MANUAL','RECONNECT','RESUME','STARTUP','LOCAL_CHANGE','REMOTE_EVENT','FOCUS','RECONCILIATION','RETRY','REMOTE_POLL'];

/** Single owner for activation, debounce, follow-up generations and timers.
 * Transfers/conflicts remain entirely in SyncEngine. Never discards an event
 * arriving after a running batch's snapshot has been taken.
 */
export class SyncTriggerManager {
  readonly state:DetectionSnapshot;
  private clock:Clock;private policy:PollingPolicy;private listener:ListenerControl|undefined;
  private started=false;private disposed=false;private online:boolean;private suspended=false;private busy=false;
  private pending=new Set<SyncTrigger>();
  private waiting:{promise:Promise<void>;resolve:()=>void}|undefined;
  private activeCompletion:{promise:Promise<void>;resolve:()=>void}|undefined;
  private batchStarted:number|undefined;private batchDue=Infinity;
  private timer:ReturnType<typeof setTimeout>|undefined;
  private hotTimer:ReturnType<typeof setTimeout>|undefined;private hotStarted:number|undefined;
  private checkpointTimer:ReturnType<typeof setTimeout>|undefined;private checkpointStarted:number|undefined;
  private nextPoll=Infinity;private nextReconciliation=Infinity;private nextRetry=Infinity;private cooldown=0;private failures=0;
  constructor(private options:CoordinatorOptions){
    validateDetection(options.settings);this.clock=options.clock??systemClock;this.online=options.online??true;
    this.policy=new PollingPolicy(options.settings,options.pollSeconds);this.state={...disabledDetection(),mode:options.settings.mode};
  }
  attach(listener:ListenerControl):void {this.listener=listener;}
  start():void {
    if(this.started||this.disposed)return;this.started=true;
    const now=this.clock.now();this.nextPoll=now+this.policy.seconds*1000;this.nextReconciliation=now+this.options.settings.reconciliationSeconds*1000;
    if(!this.online){this.connection({status:'OFFLINE',reason:'',reconnects:0,nextAttemptAt:0});if(this.options.settings.onStartup)this.notify('STARTUP');return;}
    if(this.options.settings.mode!=='polling')this.listener?.start();this.emit();
    if(this.options.settings.onStartup)this.notify('STARTUP');else this.arm();
  }
  get running():boolean{return this.busy;}
  get pendingTriggers():readonly SyncTrigger[]{return [...this.pending];}
  request(trigger:SyncTrigger):Promise<void> {
    if(!this.enqueue(trigger))return Promise.resolve();
    if(!this.waiting){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});this.waiting={promise,resolve};}
    return this.waiting.promise;
  }
  notify(trigger:SyncTrigger):void {this.enqueue(trigger);}
  private enqueue(trigger:SyncTrigger):boolean {
    if(this.disposed||!this.started)return false;
    const now=this.clock.now(),wasEmpty=!this.pending.size;
    this.pending.add(trigger);
    if(!['REMOTE_POLL','RECONCILIATION','RETRY'].includes(trigger))this.policy.activity();
    if(wasEmpty){this.batchStarted=now;this.batchDue=Infinity;}
    const debounce=trigger==='LOCAL_CHANGE'?this.options.debounceMs:trigger==='REMOTE_EVENT'?250:0;
    const due=Math.min(now+debounce,(this.batchStarted??now)+2000);
    if(['LOCAL_CHANGE','REMOTE_EVENT'].includes(trigger)&&this.pending.size===1)this.batchDue=due;
    else this.batchDue=Math.min(this.batchDue,due);
    if(trigger==='MANUAL')this.cooldown=0;
    if(this.busy&&trigger==='LOCAL_CHANGE'&&this.online&&!this.suspended){
      this.hotStarted??=now;
      if(this.hotTimer!==undefined)this.clock.clearTimeout(this.hotTimer);
      this.hotTimer=this.clock.setTimeout(()=>{this.hotTimer=undefined;this.hotStarted=undefined;if(this.busy&&!this.disposed&&this.online&&!this.suspended)this.options.localWhileBusy?.();},Math.max(0,Math.min(now+this.options.debounceMs,this.hotStarted+2000)-now));
    }
    // Offline/suspended work remains queued, but callers are not held until an
    // unknown future connectivity event. The vault/engine owns its checkpoint.
    if(!this.online||this.suspended){
      if(trigger==='LOCAL_CHANGE'&&this.options.checkpoint){
        this.checkpointStarted??=now;if(this.checkpointTimer!==undefined)this.clock.clearTimeout(this.checkpointTimer);
        this.checkpointTimer=this.clock.setTimeout(()=>{
          this.checkpointTimer=undefined;this.checkpointStarted=undefined;
          if(!this.disposed)void this.options.checkpoint?.().catch(()=>{});
        },Math.max(0,Math.min(now+this.options.debounceMs,this.checkpointStarted+2000)-now));
      }
      this.emit();return false;
    }
    this.arm();return true;
  }
  connection(connection:SseConnection):void {
    if(this.disposed)return;
    const wasConnected=this.state.sse==='CONNECTED';
    this.state.sse=connection.status;this.state.reconnections=connection.reconnects;this.state.fallbackReason=connection.reason;
    if(connection.status==='CONNECTED'){
      this.policy.activity();this.nextPoll=Infinity;
      // OpenCloud has no guaranteed replay, so every connection reconciles.
      if(!wasConnected&&this.started&&!this.suspended&&this.online)this.notify('RECONCILIATION');
    } else if(wasConnected||!Number.isFinite(this.nextPoll))this.nextPoll=this.clock.now()+this.minimumPoll()*1000;
    this.emit();this.arm();
  }
  event(type:string,decision:'reconcile'|'ignore'|'duplicate'|'invalid'):void {
    if(this.disposed||!this.started||!this.online||this.suspended)return;
    if(decision==='reconcile'){this.state.lastEventAt=this.clock.now();this.state.lastEventType=type;this.state.acceptedEvents++;this.notify('REMOTE_EVENT');}
    else if(decision==='ignore')this.state.ignoredEvents++;
    else if(decision==='duplicate')this.state.duplicateEvents++;
    else this.state.invalidEvents++;
    // Keepalives never reach here. Counters are in memory only.
    this.emit();
  }
  setOnline(online:boolean):void {
    if(this.disposed||this.online===online)return;this.online=online;
    if(!online){this.listener?.stop('OFFLINE');this.releaseWaiters();this.cancelTimer();this.cancelHot();this.emit();return;}
    this.resetActivity();if(!this.suspended&&this.options.settings.mode!=='polling')this.listener?.restart();
    if(this.options.settings.onReconnect)this.notify('RECONNECT');else this.arm();this.emit();
  }
  suspend():void {
    if(this.disposed||this.suspended)return;this.suspended=true;this.state.suspended=true;
    this.listener?.stop();this.cancelTimer();this.cancelHot();this.releaseWaiters();this.emit();
  }
  resume():void {
    if(this.disposed)return;const wasSuspended=this.suspended;this.suspended=false;this.state.suspended=false;this.resetActivity();
    if(wasSuspended&&this.online&&this.options.settings.mode!=='polling')this.listener?.restart();
    if(this.options.settings.onResume)this.notify('RESUME');else this.arm();this.emit();
  }
  focus():void {if(this.options.settings.onFocus)this.notify('FOCUS');}
  retryConnection():void {if(this.online&&!this.suspended&&this.options.settings.mode!=='polling'){this.listener?.restart();this.emit();}}
  stop():void {
    if(this.disposed)return;this.disposed=true;this.cancelTimer();this.cancelHot();this.listener?.stop();this.pending.clear();this.releaseWaiters();
    if(this.checkpointTimer!==undefined)this.clock.clearTimeout(this.checkpointTimer);this.checkpointTimer=undefined;
    this.state.status='DISABLED';this.state.sse='DISABLED';this.state.mechanism='none';this.state.nextCheckAt=0;this.options.changed?.({...this.state});
  }
  private minimumPoll():number {return this.options.settings.pollingStrategy==='fixed'?this.options.pollSeconds:this.options.settings.minPollSeconds;}
  private polling():boolean {return this.options.settings.mode==='polling'||(this.options.settings.mode==='hybrid'&&this.state.sse!=='CONNECTED');}
  private resetActivity():void {this.policy.activity();this.failures=0;this.cooldown=0;this.nextPoll=this.clock.now()+this.minimumPoll()*1000;}
  private cancelTimer():void {if(this.timer!==undefined)this.clock.clearTimeout(this.timer);this.timer=undefined;}
  private cancelHot():void {if(this.hotTimer!==undefined)this.clock.clearTimeout(this.hotTimer);this.hotTimer=undefined;this.hotStarted=undefined;}
  private emit():void {
    this.state.mechanism=!this.online||this.suspended?'none':this.polling()?'polling':this.state.sse==='CONNECTED'?'sse':'none';
    this.state.status=!this.started||this.disposed?'DISABLED':!this.online?'OFFLINE':this.suspended?'DISABLED':this.options.settings.mode==='polling'?'POLLING':this.polling()?'POLLING_FALLBACK':this.state.sse;
    this.options.changed?.({...this.state});
  }
  private arm():void {
    this.cancelTimer();if(this.disposed||!this.started||!this.online||this.suspended||this.busy){this.state.nextCheckAt=0;return;}
    const now=this.clock.now();
    const due=Math.max(this.cooldown,Math.min(this.pending.size?this.batchDue:Infinity,this.polling()?this.nextPoll:Infinity,this.nextReconciliation,this.nextRetry));
    const scheduled=Math.max(now,due);this.state.nextCheckAt=Number.isFinite(due)?scheduled:0;
    if(!Number.isFinite(due)){this.emit();return;}
    this.timer=this.clock.setTimeout(()=>{
      this.timer=undefined;if(this.disposed||!this.online||this.suspended)return;
      if(this.clock.now()-scheduled>30000){
        // Sleep can delay a timer without a visibility event. Discard a possibly
        // half-open SSE connection and reconcile, regardless of focus options.
        if(this.options.settings.mode!=='polling')this.listener?.restart();
        this.pending.add('RECONCILIATION');
      }
      void this.drain();
    },Math.max(0,scheduled-now));this.emit();
  }
  private releaseWaiters():void {this.waiting?.resolve();this.activeCompletion?.resolve();this.waiting=undefined;this.activeCompletion=undefined;}
  private async drain():Promise<void> {
    if(this.busy||this.disposed||!this.online||this.suspended)return;
    const now=this.clock.now();
    if(now>=this.nextReconciliation)this.pending.add('RECONCILIATION');
    if(now>=this.nextRetry)this.pending.add('RETRY');
    if(this.polling()&&now>=this.nextPoll)this.pending.add('REMOTE_POLL');
    if(!this.pending.size){this.arm();return;}
    const snapshot=new Set(this.pending),completion=this.waiting;this.waiting=undefined;this.activeCompletion=completion;
    const trigger=priority.find(reason=>snapshot.has(reason))!;
    this.pending.clear();this.batchStarted=undefined;this.batchDue=Infinity;this.busy=true;
    this.state.nextCheckAt=0;this.state.lastTrigger=trigger;this.emit();
    let result:SyncOutcome={success:false,changed:false,retry:true};
    try{result=await this.options.execute(trigger);}catch{/* Host reports sanitized engine errors; never log arbitrary transport exceptions. */}
    finally {
      this.busy=false;this.cancelHot();completion?.resolve();if(this.activeCompletion===completion)this.activeCompletion=undefined;
      if(!this.disposed){
        const finished=this.clock.now();
        if(result.success){
          this.failures=0;this.cooldown=0;if(result.complete!==false)this.state.lastCheckAt=finished;
          if(result.complete!==false&&(!this.state.lastReconciliationAt||snapshot.has('RECONCILIATION')||snapshot.has('STARTUP')||snapshot.has('RECONNECT')||snapshot.has('RESUME')||finished>=this.nextReconciliation)){this.state.lastReconciliationAt=finished;this.nextReconciliation=finished+this.options.settings.reconciliationSeconds*1000;}
          else if(result.complete===false&&finished>=this.nextReconciliation)this.nextReconciliation=finished+this.minimumPoll()*1000;
          this.policy.completed(result.changed);this.nextRetry=result.retry?finished+this.minimumPoll()*1000:Infinity;
        } else {
          this.failures=Math.min(6,this.failures+1);this.cooldown=finished+Math.min(60000,10000*2**(this.failures-1))*(.9+this.clock.random()*.2);this.nextRetry=this.cooldown;
          // Avoid an already overdue reconciliation/poll creating a hot loop.
          this.nextReconciliation=Math.max(this.nextReconciliation,this.cooldown);
        }
        this.nextPoll=finished+this.policy.seconds*1000;this.arm();this.emit();
      }
    }
  }
}
