import type { Progress } from './types';

export interface SyncAlert {kind:'error'|'stalled';message:string}
/** Notice policy only: no timers, requests, vault reads or system notifications. */
export class FailureAlerts {
  private pending=0;private uploads=0;private downloads=0;private lastSuccess=0;private moves=0;
  private waitingSince:number|undefined;private notified=false;private lastNotice=-Infinity;
  constructor(private now:()=>number=()=>Date.now()){}
  update(progress:Progress,pending:number,context:{enabled:boolean;visible:boolean;dashboardOpen:boolean}):SyncAlert|undefined {
    const now=this.now();
    const advanced=progress.uploads>this.uploads||progress.downloads>this.downloads||progress.moves>this.moves||pending<this.pending||progress.lastSuccess>this.lastSuccess;
    if(pending>0&&(this.waitingSince===undefined||advanced))this.waitingSince=now;
    if(!pending)this.waitingSince=undefined;
    this.moves=progress.moves;this.pending=pending;this.uploads=progress.uploads;this.downloads=progress.downloads;this.lastSuccess=progress.lastSuccess;
    if(progress.phase==='paused'||(progress.phase==='idle'&&!pending&&!progress.error)){this.notified=false;this.waitingSince=undefined;return;}
    let alert:SyncAlert|undefined;
    if((progress.phase==='error'||progress.failed>0)&&progress.error) {
      alert={kind:'error',message:progress.error.replace(/\s+/g,' ').slice(0,160)};
    } else if(progress.phase==='retrying'&&pending>0&&this.waitingSince!==undefined&&now-this.waitingSince>=60000) {
      alert={kind:'stalled',message:`${pending} files or folders have been waiting to sync for over a minute.`};
    }
    if(!alert||!context.enabled||!context.visible||context.dashboardOpen)return;
    // Changing error paths or flapping connections cannot flood the user.
    if(now-this.lastNotice<60000||(this.notified&&now-this.lastNotice<300000))return;
    this.lastNotice=now;this.notified=true;return alert;
  }
}
