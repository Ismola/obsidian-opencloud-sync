export interface RemoteDetectionSettings {
  mode:'hybrid'|'realtime'|'polling';
  pollingStrategy:'fixed'|'adaptive';
  minPollSeconds:number;maxPollSeconds:number;reconciliationSeconds:number;
  autoReconnect:boolean;onStartup:boolean;onReconnect:boolean;onResume:boolean;onFocus:boolean;
}
export const DEFAULT_DETECTION:RemoteDetectionSettings={
  mode:'hybrid',pollingStrategy:'adaptive',minPollSeconds:2,maxPollSeconds:60,reconciliationSeconds:300,
  autoReconnect:true,onStartup:true,onReconnect:true,onResume:true,onFocus:true
};
export function detectionSettings(saved:Partial<RemoteDetectionSettings>|undefined,existing=false,pollSeconds=2):RemoteDetectionSettings {
  const legacyInterval=Math.max(1,Math.min(300,Number(pollSeconds)||2));
  return {...DEFAULT_DETECTION,...(existing?{mode:'polling' as const,pollingStrategy:'fixed' as const,minPollSeconds:legacyInterval,maxPollSeconds:Math.max(60,legacyInterval),onFocus:false}:{}),...saved};
}
export function validateDetection(value:RemoteDetectionSettings):void {
  if(!value||!['hybrid','realtime','polling'].includes(value.mode)||!['fixed','adaptive'].includes(value.pollingStrategy))throw new Error('Choose a valid remote detection mode and polling strategy.');
  for(const key of ['minPollSeconds','maxPollSeconds'] as const)if(!Number.isFinite(value[key])||value[key]<1||value[key]>3600)throw new Error('Polling bounds must be between 1 and 3600 seconds.');
  if(value.maxPollSeconds<value.minPollSeconds)throw new Error('Maximum polling interval must be at least the minimum.');
  if(!Number.isFinite(value.reconciliationSeconds)||value.reconciliationSeconds<30||value.reconciliationSeconds>86400)throw new Error('Reconciliation interval must be between 30 and 86400 seconds.');
  for(const key of ['autoReconnect','onStartup','onReconnect','onResume','onFocus'] as const)if(typeof value[key]!=='boolean')throw new Error('Invalid remote detection switch.');
}

export interface Clock {
  now():number;random():number;
  setTimeout(callback:()=>void,ms:number):ReturnType<typeof setTimeout>;
  clearTimeout(timer:ReturnType<typeof setTimeout>):void;
}
export const systemClock:Clock={now:()=>Date.now(),random:()=>Math.random(),setTimeout:(fn,ms)=>globalThis.setTimeout(fn,ms),clearTimeout:timer=>globalThis.clearTimeout(timer)};

/** Activity and error backoff are deliberately separate policies. */
export class PollingPolicy {
  private idle=0;
  constructor(private settings:RemoteDetectionSettings,private fixedSeconds:number){}
  activity():void {this.idle=0;}
  completed(changed:boolean):void {this.idle=changed?0:Math.min(16,this.idle+1);}
  get seconds():number {
    if(this.settings.pollingStrategy==='fixed')return this.fixedSeconds;
    const factor=[1,2.5,5,10,15,30][Math.min(this.idle,5)]!;
    return Math.min(this.settings.maxPollSeconds,this.settings.minPollSeconds*factor);
  }
}
