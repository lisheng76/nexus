import type {AgenticContext} from './builtin-tools.js';
import {personalPolicy} from './personal-policy.js';
import {toolMemory} from './tool-memory.js';
import {skillLearning} from './skill-learning.js';
import type {LearningHost} from '../learning/host.js';
import type {followUp} from './follow-up.js';

export function startLearning(ctx:AgenticContext,original:string,follow:ReturnType<typeof followUp>){
  let job:ReturnType<LearningHost['begin']>|undefined;
  if(ctx.agentId&&ctx.userId&&!ctx.shared&&!ctx.childMode){
    try{
      job=ctx.reviews?.begin(ctx.userId,ctx.agentId);
    }catch{/* A missing queue must not prevent execution. */}
  }
  const policy=personalPolicy(ctx,original,follow?.kind==='edit'?follow.base:follow?.query);
  let verified=false;
  return {policy,
    verify(){verified=true;},
    resources(){
      if(ctx.agentId&&!/记忆|技能|复盘|回退|回滚|skill|memory/i.test(original))return {lessons:undefined,learning:undefined};
      return {lessons:toolMemory(ctx),learning:ctx.learning=skillLearning(ctx,original)};
    },
    round(){policy?.round();},
    finish(reason:Parameters<NonNullable<typeof policy>['finish']>[1]){
      const settled=reason==='完成'||reason==='未确认'||reason==='上限'||reason==='停滞';
      const usable=settled&&!ctx.signal?.aborted&&follow?.kind!=='ack';
      job?.close();
      if(job&&verified&&usable&&reason==='完成'&&ctx.reviewMessageId)ctx.reviews?.verified(ctx.userId!,ctx.agentId!,ctx.reviewMessageId);
      const settle=()=>{
        try{
          policy?.finish(reason!=='完成',reason);
          ctx.learning?.finish(reason==='完成'&&!ctx.signal?.aborted,!!usable&&reason!=='完成');
        }catch{/* Optional legacy feedback. */}
      };
      if(job)setImmediate(settle);else settle();
    }
  };
}
