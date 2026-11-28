import { randomUUID } from 'node:crypto';

export function startRun(db,{kind,nodeId=null,profileId=null,contexts=[]}) {
  const id=randomUUID(), steps=[];
  db.prepare('INSERT INTO agent_runs (id,kind,node_id,profile_id,status,context_json,started_at) VALUES (?,?,?,?,?,?,?)').run(id,kind,nodeId,profileId,'running',JSON.stringify(contexts),Date.now());
  return {
    id,
    step(name,details={}) {steps.push({name,at:Date.now(),...details});db.prepare('UPDATE agent_runs SET steps_json=? WHERE id=?').run(JSON.stringify(steps),id);},
    done({model=null,status='done',error=null}={}) {db.prepare('UPDATE agent_runs SET status=?,model=?,error=?,finished_at=? WHERE id=?').run(status,model,error,Date.now(),id);}
  };
}
export function readRun(db,id) {const r=db.prepare('SELECT * FROM agent_runs WHERE id=?').get(id);return r?{...r,steps:JSON.parse(r.steps_json),contexts:JSON.parse(r.context_json),steps_json:undefined,context_json:undefined}:null;}
