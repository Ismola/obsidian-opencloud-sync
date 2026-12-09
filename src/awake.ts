export type AwakeStatus='off'|'requesting'|'active'|'unsupported'|'unavailable'|'released';

/** Owns only our screen lock. No timers, network work or global sleep settings. */
export class ScreenAwake {
  status:AwakeStatus='off';
  private wanted=false;private disposed=false;private pending=false;
  private lock:WakeLockSentinel|null=null;
  constructor(private api:Pick<WakeLock,'request'>|undefined,private changed:()=>void=()=>{}){}
  setWanted(wanted:boolean):void {
    if(this.disposed||this.wanted===wanted)return;
    this.wanted=wanted;
    if(wanted)void this.acquire();else {this.release();this.setStatus('off');}
  }
  retry():void {if(this.wanted&&!this.disposed)void this.acquire();}
  dispose():void {this.disposed=true;this.wanted=false;this.release();this.setStatus('off');}
  private setStatus(status:AwakeStatus):void {if(this.status!==status){this.status=status;this.changed();}}
  private release():void {
    const lock=this.lock;this.lock=null;
    if(lock)try{void lock.release().catch(()=>{});}catch{/* The document/OS can already have released it. */}
  }
  private async acquire():Promise<void> {
    if(this.pending||this.lock||!this.wanted||this.disposed)return;
    if(!this.api){this.setStatus('unsupported');return;}
    this.pending=true;this.setStatus('requesting');
    try {
      const lock=await this.api.request('screen');
      // Requests can finish after the user switches tabs or unloads the plugin.
      if(!this.wanted||this.disposed){try{await lock.release();}catch{}return;}
      if(lock.released){this.setStatus('released');return;}
      this.lock=lock;
      lock.addEventListener('release',()=>{
        if(this.lock!==lock)return;
        this.lock=null;this.setStatus(this.wanted?'released':'off');
        // Do not fight an OS battery restriction in an immediate retry loop.
      },{once:true});
      this.setStatus('active');
    } catch {if(this.wanted&&!this.disposed)this.setStatus('unavailable');}
    finally {this.pending=false;}
  }
}
