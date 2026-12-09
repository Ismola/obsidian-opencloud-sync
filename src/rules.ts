import type { Mode, Rule } from './types';

export const INTERNAL = '.opencloud-sync';
export const CONFLICT_DIR = 'OpenCloud sync conflicts';
export function generatedConflictFolder(path:string):boolean {
  return path.startsWith(CONFLICT_DIR+'/')&&/^\d{13}-[a-f0-9]{8}$/i.test(path.slice(CONFLICT_DIR.length+1));
}
export function safePath(path: string, allowEmpty = false): string {
  if ((!path && !allowEmpty) || path.length > 4096 || path.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(path)) throw new Error('Invalid file path.');
  if (path && path.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Invalid file path.');
  return path;
}
export function reserved(path: string): boolean {
  return path.split('/').some(p=>p.startsWith('.')) || path === CONFLICT_DIR || path.startsWith(CONFLICT_DIR+'/');
}
export class Rules {
  private compiled: {rule: Rule; matches: (path: string)=>boolean}[];
  private hasDirectoryExclusions:boolean;
  constructor(rules: Rule[],private excludedPrefixes:string[]=[]) {
    if (!Array.isArray(rules) || rules.length > 64) throw new Error('Use at most 64 file rules.');
    this.compiled = rules.map(rule=>{
      if (!['both','upload','download','ignore'].includes(rule.mode)) throw new Error('Invalid rule direction.');
      if (rule.kind === 'extensions') {
        const extensions = new Set(rule.pattern.toLowerCase().split(/[\s,;]+/).map(s=>s.replace(/^\./,'')).filter(Boolean));
        return {rule, matches: path=>extensions.has(path.split('.').pop()?.toLowerCase() ?? '')};
      }
      if (rule.kind !== 'regex' || rule.pattern.length > 300) throw new Error('Invalid or excessively long regular expression.');
      // Keep user rules portable and reject common exponential/backreference patterns.
      if (/\\[1-9]|\(\?<|\([^)]*[+*][^)]*\)[+*{]|\([^)]*\|[^)]*\)[+*{]/.test(rule.pattern)) throw new Error('Use a simple expression without backreferences, lookbehind, or repeated groups.');
      let regex: RegExp;
      try { regex = new RegExp(rule.pattern, 'i'); } catch { throw new Error(`Invalid expression in rule: ${rule.name}`); }
      return {rule, matches: path=>regex.test(path)};
    });
    this.hasDirectoryExclusions=rules.some(rule=>rule.kind==='regex'&&rule.mode==='ignore');
  }
  rule(path: string): Rule | undefined {
    if (reserved(path)||this.excludedPrefixes.some(p=>path===p||path.startsWith(p+'/'))) return undefined;
    // A folder excluded during discovery also excludes its local descendants.
    // Default extension-only policies avoid this ancestor walk entirely.
    if(this.hasDirectoryExclusions)for(let slash=path.lastIndexOf('/');slash>=0;slash=path.lastIndexOf('/',slash-1)) {
      if(this.skipDirectory(path.slice(0,slash)))return undefined;
      if(slash===0)break;
    }
    return this.compiled.find(item=>item.matches(path))?.rule;
  }
  mode(path: string): Mode { return this.rule(path)?.mode ?? 'ignore'; }
  upload(path: string, embedded: boolean): boolean {
    const rule=this.rule(path);
    return !!rule && (rule.mode==='both'||rule.mode==='upload') && (!rule.embeddedOnly||embedded);
  }
  download(path: string): boolean { const mode=this.mode(path); return mode==='both'||mode==='download'; }
  skipDirectory(path: string): boolean {
    return reserved(path) || this.excludedPrefixes.some(p=>path===p||path.startsWith(p+'/')) || this.compiled.find(item=>item.rule.kind==='regex' && item.matches(path+'/'))?.rule.mode==='ignore';
  }
}
