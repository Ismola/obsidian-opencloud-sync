import { Plugin, Platform,TFile, TFolder, Notice, normalizePath, requestUrl } from 'obsidian';
import type { Settings, State, Progress } from './types';
import { DEFAULTS, emptyState, idleProgress } from './types';
import { SyncEngine, targetKey } from './engine';
import { ObsidianVault } from './local';
import { SyncSettingsTab } from './settings';
import { SyncStatusView, VIEW_TYPE } from './view';
import { Rules } from './rules';
import { ExplorerStatus } from './explorer';
import { FailureAlerts } from './alerts';
import { basicAuthorization,SyncStoppedError } from './util';
import { sameRemoteTarget,upgradedSettings } from './settings-data';
import { validateDetection } from './sync/config';
import { RemoteEventFilter } from './sync/events';
import { SseListener,sseEndpoint } from './sync/sse';
import { SyncTriggerManager,disabledDetection } from './sync/triggers';
import type { DetectionSnapshot,SyncTrigger } from './sync/triggers';

export default class OpenCloudSync extends Plugin {
  settings:Settings=structuredClone(DEFAULTS);engine:SyncEngine|null=null;
  progress:Progress=idleProgress();local!:ObsidianVault;
  private explorer:ExplorerStatus|undefined;
  history:{at:number;phase:string;path:string}[]=[];
  private status!:HTMLElement;
  private triggers:SyncTriggerManager|undefined;
  remoteDetection:DetectionSnapshot=disabledDetection();
  private renderTimer:number|undefined;private lastEvent='';private stopping=false;
  private saved:State|undefined;private writeQueue:Promise<void>=Promise.resolve();
  private configuration:Promise<void>=Promise.resolve();private generation=0;
  private failureAlerts=new FailureAlerts();
  private failureNotice:Notice|undefined;
  resetting=false;
  private recoveryBarrier:string|undefined;
  private get statePath():string{return normalizePath((this.manifest.dir??this.app.vault.configDir+'/plugins/'+this.manifest.id)+'/state-v1.json');}
  private get pendingPath():string{return this.statePath.replace(/\.json$/,'.pending.json');}
  private get recoveryPath():string{return this.statePath.replace(/\.json$/,'.recovery.json');}
  async onload():Promise<void> {
    const savedSettings=await this.loadData() as Partial<Settings>|null;
    this.settings=upgradedSettings(savedSettings);
    this.status=this.addStatusBarItem();this.status.addClass('opencloud-sync-status');
    this.status.setText('OpenCloud: paused');this.registerDomEvent(this.status,'click',()=>void this.openStatus());
    this.registerView(VIEW_TYPE,leaf=>new SyncStatusView(leaf,this));
    this.addRibbonIcon('cloud-upload','OpenCloud sync status',()=>void this.openStatus());
    this.addCommand({id:'sync-now',name:'Sync now',callback:()=>void this.syncNow()});
    this.addCommand({id:'show-status',name:'Show sync status',callback:()=>void this.openStatus()});
    this.addCommand({id:'toggle-sync',name:'Pause or resume sync',callback:()=>void this.toggle()});
    this.addSettingTab(new SyncSettingsTab(this.app,this));
    this.local=new ObsidianVault(this.app,path=>this.changed(path));
    this.explorer=this.addChild(new ExplorerStatus(this));
    this.registerEvent(this.app.vault.on('create',file=>{if(file instanceof TFile){this.changed(file.path);if(file.extension==='canvas')void this.local.refreshCanvas(file);}}));
    this.registerEvent(this.app.vault.on('modify',file=>{if(file instanceof TFile){this.changed(file.path);if(file.extension==='canvas')void this.local.refreshCanvas(file);}}));
    this.registerEvent(this.app.vault.on('delete',file=>{
      this.local.forgetNote(file.path);
      if(file instanceof TFile)this.changed(file.path);
      else if(file instanceof TFolder&&file.children.length)for(const path of Object.keys(this.engine?.state.baselines??{}))if(path.startsWith(file.path+'/'))this.changed(path);
    }));
    this.registerEvent(this.app.vault.on('rename',(file,oldPath)=>{
      this.local.forgetNote(oldPath);this.changed(oldPath);
      if(file instanceof TFile){this.changed(file.path);if(file.extension==='md')this.local.refreshEmbeds(file);if(file.extension==='canvas')void this.local.refreshCanvas(file);}
      else if(file instanceof TFolder){for(const child of this.app.vault.getFiles())if(child.path.startsWith(file.path+'/')){this.local.forgetNote(oldPath+child.path.slice(file.path.length));this.changed(child.path);if(child.extension==='md')this.local.refreshEmbeds(child);if(child.extension==='canvas')void this.local.refreshCanvas(child);}for(const path of Object.keys(this.engine?.state.baselines??{}))if(path.startsWith(oldPath+'/'))this.changed(path);}
    }));
    this.registerEvent(this.app.metadataCache.on('changed',file=>{if(file.extension==='md')this.local.refreshEmbeds(file);}));
    this.registerEvent(this.app.metadataCache.on('resolve',file=>{if(file.extension==='md')this.local.refreshEmbeds(file);}));
    this.app.workspace.onLayoutReady(()=>{
      void this.local.initializeEmbeds().then(()=>this.start()).catch(error=>this.showError(error));
    });
    this.registerDomEvent(document,'visibilitychange',()=>{
      if(document.hidden){if(Platform.isMobile&&this.settings.remoteDetection.mode!=='polling')this.triggers?.suspend();}
      else {this.triggers?.setOnline(navigator.onLine!==false);this.triggers?.resume();}
    });
    this.registerDomEvent(window,'focus',()=>{if(!document.hidden){this.triggers?.setOnline(navigator.onLine!==false);this.triggers?.focus();}});
    this.registerDomEvent(window,'online',()=>this.triggers?.setOnline(true));
    this.registerDomEvent(window,'offline',()=>{
      this.triggers?.setOnline(false);void this.syncNow('RECONNECT');
    });
  }
  private showError(error:unknown):void {
    this.progress={...this.progress,phase:'error',error:error instanceof Error?error.message:'Synchronization failed.'};this.update(this.progress);
  }
  private async readState():Promise<State|undefined> {
    const state=await this.readCache();
    // A separate, small barrier survives a partially written/corrupt large
    // cache. It is removed only after committing successful recovery.
    if(await this.app.vault.adapter.exists(this.recoveryPath)) {
      const marker=JSON.parse(await this.app.vault.adapter.read(this.recoveryPath)) as {target:string;startedAt:number;fresh?:boolean};
      if(typeof marker.target!=='string'||!Number.isFinite(marker.startedAt))throw new Error('Invalid recovery marker. Use Reset local from NAS to restart recovery.');
      this.recoveryBarrier=marker.target;
      if(sameRemoteTarget(marker.target,targetKey(this.settings))) {
        const restored=state?.target===marker.target?state:emptyState(marker.target);
        // If the cache says completed but the commit was interrupted, replay
        // recovery safely rather than starting ordinary uploads.
        restored.recovery??={stage:'discovering',startedAt:marker.startedAt,...(marker.fresh?{fresh:true as const}:{})};
        return restored;
      }
    }
    return state;
  }
  private async readCache(quiet=false):Promise<State|undefined> {
    try {
      if(!await this.app.vault.adapter.exists(this.statePath))return undefined;
      const state=JSON.parse(await this.app.vault.adapter.read(this.statePath)) as State;
      if(state.version!==1||typeof state.target!=='string'||!state.baselines||!state.directories||!state.conflicts)throw new Error('Invalid state cache.');
      try {
        if(await this.app.vault.adapter.exists(this.pendingPath)){
          const pending=JSON.parse(await this.app.vault.adapter.read(this.pendingPath)) as {target:string;paths:string[]};
          if(pending.target===state.target&&Array.isArray(pending.paths)&&pending.paths.every(path=>typeof path==='string'))state.pendingPaths=[...new Set([...(state.pendingPaths??[]),...pending.paths])];
        }
      }catch{new Notice('OpenCloud Sync will recover pending work from local file changes.');}
      return state;
    } catch {
      if(!quiet)new Notice('OpenCloud Sync will rebuild its synchronization cache.');return undefined;
    }
  }
  private persist(state:State):Promise<void> {
    const snapshot=JSON.stringify(state);
    const pending=JSON.stringify({target:state.target,paths:state.pendingPaths??[]});
    const recovery=state.recovery?JSON.stringify({target:state.target,startedAt:state.recovery.startedAt,...(state.recovery.fresh?{fresh:true}:{})}):undefined;
    const task=this.writeQueue.catch(()=>undefined).then(async()=>{
      if(recovery&&this.recoveryBarrier!==state.target){await this.app.vault.adapter.write(this.recoveryPath,recovery);this.recoveryBarrier=state.target;}
      await this.app.vault.adapter.write(this.statePath,snapshot);
      await this.app.vault.adapter.write(this.pendingPath,pending);
      if(!recovery&&this.recoveryBarrier===state.target){await this.app.vault.adapter.remove(this.recoveryPath);this.recoveryBarrier=undefined;}
    });
    this.writeQueue=task;return task;
  }
  private persistQueue(target:string,paths:string[]):Promise<void>{
    const pending=JSON.stringify({target,paths});
    const task=this.writeQueue.catch(()=>undefined).then(()=>this.app.vault.adapter.write(this.pendingPath,pending));
    this.writeQueue=task;return task;
  }
  private async start(resetLocal=false):Promise<void> {
    const generation=++this.generation;
    this.stopping=false;
    if(!this.settings.enabled){this.update({...idleProgress(),phase:'paused'});return;}
    const token=this.app.secretStorage.getSecret(this.settings.secretName);
    if(!token)throw new Error('Select an OpenCloud app token from the Obsidian keychain.');
    new Rules(this.settings.rules);
    validateDetection(this.settings.remoteDetection);
    this.saved=resetLocal?await this.readCache(true):await this.readState();
    if(this.stopping||generation!==this.generation)return;
    this.engine=new SyncEngine(this.settings,token,this.local,async request=>{
      const response=await requestUrl({...request,throw:false});
      return {status:response.status,headers:response.headers,data:response.arrayBuffer};
    },this.saved,state=>this.persist(state),progress=>this.update(progress),path=>this.explorer?.changed(path),(target,paths)=>this.persistQueue(target,paths));
    if(resetLocal)await this.engine.beginRecovery(true);
    this.explorer?.configure();
    const engine=this.engine;
    const filter=new RemoteEventFilter(this.settings.spaceId,engine.state,path=>engine.rules.mode(path)==='ignore',()=>engine.pending>0);
    this.triggers=new SyncTriggerManager({settings:this.settings.remoteDetection,pollSeconds:this.settings.pollSeconds,debounceMs:this.settings.debounceMs,online:navigator.onLine!==false,
      execute:async()=>{
        try {
          // Bulk conflict actions also own engine.active. Wait for their barrier,
          // then run a fresh check instead of joining and losing this trigger.
          await engine.flush();
          if(this.stopping||engine!==this.engine)return {success:false,changed:false,retry:false};
          const before=engine.state.directories['']?.etag;
          await engine.sync();
          if(this.settings.remoteDetection.mode!=='polling')filter.refresh();
          const progress=engine.progress;
          return {success:(progress.phase==='idle'||progress.phase==='retrying')&&!progress.failed,
            changed:before!==engine.state.directories['']?.etag||!!(progress.uploads+progress.downloads+progress.moves),
            retry:progress.phase==='retrying'||engine.pending>0||engine.pendingFolders>0,complete:progress.scanComplete};
        } catch(error){this.showError(error);return {success:false,changed:false,retry:true};}
      },
      localWhileBusy:()=>{if(engine.running)void engine.sync().catch(error=>this.showError(error));},
      checkpoint:async()=>{try{await engine.checkpoint();}catch(error){this.showError(error);}},
      changed:state=>{this.remoteDetection=state;if(!this.stopping)this.update(this.progress);}
    });
    if(this.settings.remoteDetection.mode!=='polling'){
      const manager=this.triggers;
      const listener=new SseListener(sseEndpoint(this.settings.url),basicAuthorization(this.settings.username,token),
        typeof globalThis.fetch==='function'?globalThis.fetch.bind(globalThis):undefined,
        event=>manager.event(event.event,filter.accept(event)),state=>manager.connection(state),this.settings.remoteDetection.autoReconnect);
      manager.attach(listener);
    }
    this.triggers.start();
    if(document.hidden&&Platform.isMobile&&this.settings.remoteDetection.mode!=='polling')this.triggers.suspend();
  }
  private changed(path:string):void {
    this.explorer?.changed(path);
    if(this.local?.applying.has(path)||!this.engine||!this.settings.enabled)return;
    if(this.engine.rules.mode(path)==='ignore')return;
    this.engine.mark(path);
    this.triggers?.notify('LOCAL_CHANGE');
  }
  async syncNow(trigger:SyncTrigger='MANUAL'):Promise<void> {
    if(this.stopping||!this.settings.enabled||!this.engine)return;
    if(navigator.onLine===false){
      this.triggers?.setOnline(false);
      this.showError(new Error('Offline. Local changes are queued until the connection returns.'));
      try{await this.engine.checkpoint();}catch(error){this.showError(error);}
      return;
    }
    this.triggers?.setOnline(true);await this.triggers?.request(trigger);
  }
  retryEventConnection():void {this.triggers?.retryConnection();}
  private update(progress:Progress):void {
    this.progress=progress;
    const alert=this.failureAlerts.update(progress,(this.engine?.pending??0)+(this.engine?.pendingFolders??0),{
      enabled:this.settings.enabled&&this.settings.notifySyncFailures,
      visible:document.visibilityState==='visible',dashboardOpen:!!this.app.workspace.getActiveViewOfType(SyncStatusView)
    });
    if(alert) {
      const fragment=document.createDocumentFragment();
      const text=document.createElement('div');text.className='ocs-sync-notice';
      const title=document.createElement('strong');title.textContent=alert.kind==='stalled'?'OpenCloud Sync is waiting':'OpenCloud Sync needs attention';text.append(title);
      const detail=document.createElement('div');detail.textContent=alert.message;text.append(detail);
      const open=document.createElement('button');open.type='button';open.className='ocs-notice-open';open.textContent='Open dashboard';text.append(open);fragment.append(text);
      this.failureNotice?.hide();
      const notice=this.failureNotice=new Notice(fragment,7000);open.onclick=()=>{notice.hide();void this.openStatus().catch(error=>new Notice((error as Error).message));};
    }
    const state=progress.phase==='error'?'error':progress.phase==='paused'?'paused':progress.phase==='idle'?(progress.conflicts?`${progress.conflicts} conflicts`:'up to date'):progress.phase;
    const detection=this.remoteDetection;
    const detail=this.settings.remoteDetection.mode==='realtime'&&detection.sse!=='CONNECTED'?' · SSE '+detection.sse.toLowerCase():'';
    this.status?.setText('OpenCloud: '+state+detail);
    const event=progress.phase+':'+progress.current;
    if(progress.current&&(progress.phase==='uploading'||progress.phase==='downloading'||progress.phase==='moving')&&event!==this.lastEvent) {
      this.history.unshift({at:Date.now(),phase:progress.phase,path:progress.current});this.history=this.history.slice(0,30);this.lastEvent=event;
    }
    if(this.renderTimer===undefined)this.renderTimer=window.setTimeout(()=>{
      this.renderTimer=undefined;
      for(const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE))if(leaf.view instanceof SyncStatusView)leaf.view.render();
    },120);
  }
  async configure(settings:Settings):Promise<void> {
    new Rules(settings.rules);
    validateDetection(settings.remoteDetection);
    const limit=Number(settings.remoteDeletionLimit??0);
    if(!Number.isSafeInteger(limit)||limit<0)throw new Error('Remote deletion limit must be a whole number of 0 or more. Use 0 for unlimited.');
    settings.remoteDeletionLimit=limit;
    settings.pollSeconds=Math.max(1,Math.min(300,Number(settings.pollSeconds)||3));
    settings.debounceMs=Math.max(200,Math.min(5000,Number(settings.debounceMs)||600));
    settings.concurrency=Math.max(1,Math.min(8,Number(settings.concurrency)||4));
    const next=structuredClone(settings);
    const task=this.configuration.catch(()=>undefined).then(async()=>{
      await this.stop();this.settings=next;await this.saveData(this.settings);this.engine=null;this.explorer?.configure();
      for(const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE))if(leaf.view instanceof SyncStatusView)leaf.view.updateAwake();
      await this.start().catch(error=>this.showError(error));
    });
    this.configuration=task;await task;
  }
  async toggle():Promise<void>{await this.configure({...this.settings,enabled:!this.settings.enabled});}
  async resetLocalFromRemote():Promise<void> {
    if(this.resetting)return;
    this.resetting=true;
    const task=this.configuration.catch(()=>undefined).then(async()=>{
      await this.stop();this.engine=null;
      this.recoveryBarrier=undefined;
      this.settings.enabled=true;await this.saveData(this.settings);
      await this.start(true);await this.openStatus();
    });
    this.configuration=task;
    try{await task;}catch(error){this.showError(error);throw error;}
    finally{this.resetting=false;this.update(this.progress);}
  }
  async setKeepScreenAwake(enabled:boolean):Promise<void> {
    this.settings.keepScreenAwake=enabled;
    for(const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE))if(leaf.view instanceof SyncStatusView)leaf.view.updateAwake();
    await this.saveData(this.settings);
  }
  async openStatus():Promise<void> {
    let leaf=this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if(!leaf){leaf=this.app.workspace.getLeaf('tab');await leaf.setViewState({type:VIEW_TYPE,active:true});}
    await this.app.workspace.revealLeaf(leaf);
    this.app.workspace.setActiveLeaf(leaf,{focus:true});
  }
  openSettings():void {
    // Obsidian exposes the settings window internally; commands work without it.
    const app=this.app as typeof this.app&{setting?:{open:()=>void;openTabById:(id:string)=>void}};
    app.setting?.open();app.setting?.openTabById(this.manifest.id);
  }
  private async stop():Promise<void> {
    this.stopping=true;this.generation++;
    this.triggers?.stop();this.triggers=undefined;
    this.engine?.stop();
    try{await this.engine?.flush();}catch(error){if(!(error instanceof SyncStoppedError))throw error;}
    await this.engine?.checkpoint();await this.writeQueue.catch(()=>undefined);
  }
  onunload():void {
    this.failureNotice?.hide();
    for(const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE))if(leaf.view instanceof SyncStatusView)leaf.view.stopKeepingAwake();
    this.stopping=true;this.triggers?.stop();this.triggers=undefined;
    if(this.renderTimer!==undefined)window.clearTimeout(this.renderTimer);this.engine?.stop();
  }
}
