import type {SearchTrace} from './web-search.js';

// Only observations from the current user's device. Age by search task,
// not number of retries. A burst of parallel calls shares one task vote.
export type Vote={events:SearchTrace[];accepted?:boolean;related?:boolean};
export function rateBackups(history:Vote[]){
  const scores=new Map<string,{weight:number;hit:number;accepted:number;ms:number;available:number;streak:number;last:number;n:number}>();
  let round=0;
  for(const {events,accepted,related} of history){
    const groups=new Map<string,SearchTrace[]>();
    for(const e of events){
      if(e.source==='Exa'||e.status==='skipped')continue;
      const list=groups.get(e.source)??[];list.push(e);groups.set(e.source,list);
    }
    if(!groups.size)continue;
    round++;
    for(const [name,list] of groups){
      const s=scores.get(name)??{weight:0,hit:0,accepted:0,ms:0,available:0,streak:0,last:0,n:0};
      const decay=.8**(round-s.last),weight=accepted===undefined?1.5:related ? .35 : 1;
      const share=weight/list.length;
      const hits=share*list.filter(e=>e.status==='hit').length;
      s.weight=s.weight*decay+weight;
      s.hit=s.hit*decay+hits;
      s.accepted=s.accepted*decay+(accepted?hits:0);
      s.available=s.available*decay+share*list.filter(e=>e.status==='hit'||e.status==='weak').length;
      s.ms=s.ms*decay+share*list.reduce((sum,e)=>sum+Math.min(6500,Math.max(0,e.ms)),0);
      if(!related)s.streak=hits?0:s.streak+1;
      s.last=round;s.n++;scores.set(name,s);
    }
  }
  return [...scores].map(([name,s])=>{
    const age=round-s.last,weight=s.weight*.8**age;
    const hit=s.hit/s.weight,accepted=s.accepted/s.weight,available=s.available/s.weight,ms=s.ms/s.weight;
    // Shrink stale/sparse observations toward a neutral prior. Fast errors
    // earn no speed credit. An unverified hit cannot win on latency alone.
    const utility=.48*hit+.32*accepted+.1*available+.1*hit/(1+ms/1000);
    const score=(.4+weight*utility)/(1+weight);
    return {name,score,hit,accepted,available,ms:Math.round(ms),n:s.n,age,streak:s.streak};
  }).sort((a,b)=>b.score-a.score||a.ms-b.ms);
}
