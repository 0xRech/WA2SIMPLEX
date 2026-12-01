import { readState,writeState } from './whatsapp-version.js';
import { randomUUID } from 'node:crypto';

export function healthSnapshot({simplexConnected,whatsappStatus,queue={}}){
  const ready=simplexConnected===true && whatsappStatus==='connected';
  return {ok:ready,simplexConnected:simplexConnected===true,whatsappStatus,queue:{pending:queue.pending||0,uncertain:queue.uncertain||0,dead:queue.dead||0}};
}
// Mount only on the existing authenticated/private HTTP interface.
export function mountMonitoring(app,getState){
  app.get('/live',(_req,res)=>res.status(200).json({ok:true}));
  app.get('/ready',(_req,res)=>{const s=healthSnapshot(getState());res.status(s.ok?200:503).json(s);});
}
// Notification intents use stable IDs; enqueue must be idempotent and persistent.
// A single polling caller (no concurrent ticks) is required.
export class IncidentMonitor {
  constructor({path,enqueue,target,now=Date.now,graceMs=60_000}){
    Object.assign(this,{path,enqueue,target,now,graceMs});this.state=readState(path);this.state.incident??=null;
  }
  async tick({simplexConnected,whatsappStatus}){
    const ready=simplexConnected===true&&whatsappStatus==='connected',n=this.now();let i=this.state.incident;
    if(!ready&&!i){i={id:randomUUID(),started:n,announced:false};this.state.incident=i;writeState(this.path,this.state);}
    if(!i)return;
    if(!ready&&n-i.started>=this.graceMs&&!i.announced){
      await this.enqueue({id:`incident:${i.id}:down`,destination:this.target,payload:{text:'⚠️ WA2SimpleX: Messenger-Verbindung gestört. Nachrichten können verzögert sein.'}});
      i.announced=true;writeState(this.path,this.state);
    }
    if(ready){
      if(i.announced)await this.enqueue({id:`incident:${i.id}:up`,destination:this.target,payload:{text:'✅ WA2SimpleX: Beide Messenger sind wieder verbunden.'}});
      this.state.incident=null;writeState(this.path,this.state);
    }
  }
}
