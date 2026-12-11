import type { Clock } from '../src/sync/config';
export class FakeClock implements Clock {
  time=1000000;private sequence=0;
  timers=new Map<ReturnType<typeof setTimeout>,{at:number;callback:()=>void}>();
  now=()=>this.time;random=()=>.5;
  setTimeout=(callback:()=>void,ms:number):ReturnType<typeof setTimeout>=>{const id=++this.sequence as unknown as ReturnType<typeof setTimeout>;this.timers.set(id,{at:this.time+ms,callback});return id;};
  clearTimeout=(id:ReturnType<typeof setTimeout>)=>{this.timers.delete(id);};
  async advance(ms:number):Promise<void>{
    const end=this.time+ms;let count=0;
    for(;;){const next=[...this.timers].filter(([,value])=>value.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;
      if(++count>10000)throw Error('Timer loop');this.time=Math.max(this.time,next[1].at);this.timers.delete(next[0]);next[1].callback();await flush();
    }
    this.time=end;await flush();
  }
}
export async function flush():Promise<void>{for(let i=0;i<12;i++)await Promise.resolve();}
export function gate(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};}
