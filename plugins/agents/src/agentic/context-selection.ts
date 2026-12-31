import {tokens} from './skill-catalog.js';

type Label={name:string;tags_json?:string};
type Memory={title:string;tags_json?:string;content:string;owner_user_id?:string;scope:string};

// Input must already be permission-filtered. A shared skill cannot pull in
// additional personal memories by placing keywords in its description.
export function relatedMemories<T extends Memory>(query:string,visible:T[],personal:Label[],user:string){
  const terms=new Set([...tokens(query.slice(0,4096))].slice(0,80));
  const related=new Set<string>();
  for(const skill of personal.slice(0,2)){
    const label=tokens(`${skill.name} ${skill.tags_json||''}`);
    if(!query.toLowerCase().includes(skill.name.toLowerCase()) && [...label].filter(t=>terms.has(t)).length<2)continue;
    for(const t of label)related.add(t);
  }
  const docs=visible.map(m=>({m,label:tokens(`${m.title} ${m.tags_json||''}`),body:tokens(String(m.content||'').slice(0,2000))}));
  const weights=new Map([...terms].map(t=>[t,1+Math.log((1+docs.length)/(1+docs.filter(d=>d.label.has(t)||d.body.has(t)).length))]));
  return docs.map(({m,label,body})=>{
    const own=m.scope==='user'&&m.owner_user_id===user;
    const preference=own && /偏好|默认|习惯|preference|always/i.test(`${m.title} ${m.tags_json||''}`);
    let score=0;
    for(const [t,w] of weights)score+=label.has(t)?4*w:body.has(t)?w:0;
    if(own)for(const t of related)if(label.has(t))score+=2;
    return {m,score:score+(preference?1:0)};
  }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score).slice(0,6).map(r=>r.m);
}
