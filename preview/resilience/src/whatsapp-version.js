import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export const validVersion = v => Array.isArray(v) && v.length === 3 && v.every(n => Number.isSafeInteger(n) && n > 0);
const same = (a,b) => validVersion(a) && validVersion(b) && a.every((v,i)=>v===b[i]);
export function readState(path) {
  try { return JSON.parse(readFileSync(path,'utf8')); }
  catch(e) { if (e.code === 'ENOENT' || e instanceof SyntaxError) return {}; throw e; }
}
export function writeState(path,state) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const tmp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(tmp,JSON.stringify(state)+'\n',{mode:0o600,flag:'wx'}); renameSync(tmp,path); }
  finally { rmSync(tmp,{force:true}); }
}
async function bounded(fn,timeoutMs) {
  let t;
  try { return await Promise.race([Promise.resolve().then(fn),new Promise((_,reject)=>{ t=setTimeout(()=>reject(new Error('Version lookup timeout')),timeoutMs); })]); }
  finally { clearTimeout(t); }
}
export class WhatsAppVersionManager {
  constructor({cachePath,lookup,defaultVersion,now=Date.now,refreshMs=6*3600_000,cooldownMs=5*60_000,timeoutMs=5000,logger=console}) {
    if (!cachePath || !Array.isArray(lookup) || !validVersion(defaultVersion)) throw new TypeError('Missing version configuration');
    Object.assign(this,{cachePath,lookup,defaultVersion,now,refreshMs,cooldownMs,timeoutMs,logger});
    const saved=readState(cachePath);
    this.good=validVersion(saved.version)?saved.version:undefined;
    this.checkedAt=Number.isFinite(saved.confirmedAt)?saved.confirmedAt:0;
    this.candidate=this.good;
    this.lastLookup=-Infinity;
    this.rejected=undefined;
    this.force=false;
  }
  reject405(version) { this.rejected=validVersion(version)?[...version]:undefined; this.force=true; }
  async choose() {
    if (this.inflight) return this.inflight;
    const n=this.now();
    const refresh=this.force || !this.candidate || n-this.checkedAt>=this.refreshMs;
    if (!refresh || n-this.lastLookup<this.cooldownMs) return [...(this.candidate||this.good||this.defaultVersion)];
    this.lastLookup=n;
    this.inflight=this.#refresh().finally(()=>{this.inflight=undefined;});
    return this.inflight;
  }
  async #refresh() {
    let next;
    for (const fn of this.lookup) {
      try {
        const result=await bounded(fn,this.timeoutMs);
        if (result?.isLatest===true && validVersion(result.version) && !same(result.version,this.rejected)) {next=result.version;break;}
      } catch { this.logger.warn?.('WhatsApp protocol lookup failed'); }
    }
    if (next) {this.candidate=[...next];this.checkedAt=this.now();this.force=false;}
    else {this.candidate=this.good||this.candidate||this.defaultVersion;}
    return [...this.candidate];
  }
  confirm(version) {
    if (!validVersion(version)) return;
    this.good=[...version];this.candidate=[...version];this.rejected=undefined;this.force=false;this.checkedAt=this.now();
    try {writeState(this.cachePath,{version:this.good,confirmedAt:this.checkedAt});}
    catch {this.logger.warn?.('Could not persist WhatsApp protocol version');}
  }
}
export function reconnectDelay(attempt,{code,random=Math.random}={}) {
  const cap=code===405?300_000:60_000;
  const base=code===405?15_000:code===515?1000:3000;
  const ceiling=Math.min(cap,base*2**Math.min(Math.max(0,attempt),10));
  return Math.round(ceiling*(0.5+0.5*random()));
}
