import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
export {compareRuns,requestKey} from './review.mjs';
import {observe,review,evolve,relevant,guidance,skillDocument,titles,pattern,improvements,defaultThreshold,mcpAdvice} from './review.mjs';

// Host owns identity, visibility, storage and approval. Never execute tool output.
const aliases={read:'read_file',write:'write_file',edit:'edit_file',shell:'run_command',bash:'run_command',search:'web_search',verify:'verify_artifact',skill:'skill_load'};
export function learn({task,previous,threshold=defaultThreshold,occurrences=1}){
  if(!Number.isInteger(threshold)||threshold<1||threshold>100||!Number.isSafeInteger(occurrences)||occurrences<1)throw Error('Invalid learning counts');
  if(!task||!['done','error'].includes(task.status)||task.shared||typeof task.request!=='string'||!task.request.trim())throw Error('Expected a completed private task');
  const feedback=task.feedback??'inspect';
  if(!['inspect','pass','fail'].includes(feedback))throw Error('Invalid feedback');
  const blocks=(task.tools??[]).map(t=>({type:'toolCall',name:Object.hasOwn(aliases,t.name)?aliases[t.name]:t.name,isError:t.failed===true,output:String(t.failed?t.error??t.output??'':t.output??t.error??'')}));
  for(const _ of task.files??[])blocks.push({type:'file'});
  const evidence=observe(task.request,blocks,task.status,task.ms??0,feedback==='inspect'&&task.verified===true?'pass':feedback);
  if(task.correction){
    if(typeof task.correction!=='string'||task.correction.length>300||/[\r\n]|Bearer |api[_-]?key|password|token|密钥|密码|[a-z0-9_-]{32,}/i.test(task.correction))throw Error('Invalid correction');
    evidence.lesson=task.correction.trim();
  }
  const result=review(evidence),topic=evidence.topic;
  if(previous&&previous.topic!==topic)throw Error('Previous state belongs to a different topic');
  const state=evolve(previous?.state,result);
  const hint=guidance(topic,state);
  return {topic,state,signal:result.signal,metrics:{ms:evidence.ms,tools:evidence.tools,errors:evidence.errors},
    pattern:pattern(task.request,evidence),improvements:improvements(evidence,occurrences,threshold),
    mcpNote:Number.isSafeInteger(task.mcpFailures)?mcpAdvice(task.mcpFailures,result.passed):'',
    drafts:{prompt:hint,memory:{title:titles[topic],content:hint},skill:skillDocument(topic,state),experience:hint}};
}
export function recall({rules,query}){
  return rules.filter(r=>['trial','active'].includes(r.state.phase)&&relevant(r.topic,query)).slice(0,3).map(r=>guidance(r.topic,r.state)).join('\n');
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const input=JSON.parse(readFileSync(0,'utf8'));
  console.log(JSON.stringify(input.rules?{hint:recall(input)}:learn(input)));
}
