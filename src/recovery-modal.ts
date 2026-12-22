import { App, Modal, Setting, Notice } from 'obsidian';
import type OpenCloudSync from './main';

/** The destructive operation is reviewed here, never started by opening it. */
export class RecoveryModal extends Modal {
  constructor(app:App,private plugin:OpenCloudSync){super(app);}
  onOpen():void {
    this.titleEl.setText('Reset local from NAS');
    this.contentEl.createEl('p',{text:'Start from an empty local vault and download the NAS files allowed by your rules again. All local content is permanently deleted, including excluded files, upload-only files, empty folders and old conflict copies. No backup or local trash is created.'});
    this.contentEl.createEl('p',{text:'Only the active Obsidian configuration is kept, including plugin settings and credentials. The recovery does not change the NAS.'});
    this.contentEl.createEl('p',{text:'Stops the current sync, rebuilds its cache and resumes recovery after a connection loss or restart. Automatic sync resumes when recovery finishes.'});
    new Setting(this.contentEl).addButton(c=>c.setButtonText('Cancel').onClick(()=>this.close())).addButton(c=>c.setButtonText('Replace local from NAS').setWarning().onClick(()=>{
      this.close();void this.plugin.resetLocalFromRemote().catch(error=>new Notice(error instanceof Error?error.message:'Could not start recovery.'));
    }));
  }
}
