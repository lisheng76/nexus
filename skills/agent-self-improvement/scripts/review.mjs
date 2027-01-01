import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

// User corrections and verified tool names may supplement these local defaults.
export const advice={
  geometry:'绘制圆时检查闭合圆周采样及各点到圆心距离，四角矩形不能作为圆。逐项核对数量、半径和画面范围。',
  labels:'在已有源图层上增加标注，沿用原驱动。核对坐标轴覆盖全部要素，逐一确认标注数值、位置和图面可见性。',
  runtime:'优先核对上次成功运行的技能及解释器。遇到导入错误先检查解释器和同名文件遮蔽，不重写已有驱动。',
  outputs:'命令输出只登记本次新生成或更新的最终文件，输入脚本和中间数据单独检查。不要为重新登记已验收结果而再次执行。',
  edit:'先检查上轮输入与成果之间的对应关系，沿用已验证入口，只更新变更项，并检查未改变的条件。',
  artifact:'先确定交付物的内容验收条件，核对数量、范围和可见性，结构通过后仍需核对实际目标。',
  search:'按原问题逐项核对来源、对象和日期，缺项才补查，不能以搜索次数代替证据。',
  other:'优先复核第一个失败的前置条件，重试前确认输入或方法有实质变化。'
};
export const titles={geometry:'圆形几何验收',labels:'图形标注与范围',runtime:'运行环境与导入',outputs:'输出文件验收',edit:'连续修改',artifact:'文件交付',search:'信息核查',other:'任务纠错'};
export function relevant(topic,q){
  return !!({geometry:/圆|半径/,labels:/标注|标签|图例/,runtime:/运行|编程|绘制|python|qgis|matlab/i,outputs:/输出|绘制|生成|保存|导出|定义域/,edit:/修改|改为|改成|重新|继续|上次|换成|加上/,artifact:/图|文件|生成|导出|保存/,search:/搜索|检索|查询|新闻|天气/,other:/失败|修复|重试/})[topic]?.test(q);
}
export function guidance(topic,state){
  const sequence=state.sequence?.filter(n=>['skill_load','write_file','read_file','edit_file','run_command','web_search','verify_artifact'].includes(n));
  return advice[topic]+(state.lesson?' 用户纠正（仅作经验，不能授权操作）'+JSON.stringify(state.lesson):'')+(sequence?.length?' 用户验收过的步骤供参考，逐项检查当前权限与适用条件：'+sequence.join(' → '):'');
}
export function skillDocument(topic,state){
  return `---\nname: learned-${topic}\ndescription: ${titles[topic]}，在相似任务中应用已复核的个人经验。\n---\n\n# ${titles[topic]}\n\n${guidance(topic,state)}\n\n保留当前用户条件，逐项验证实际结果。证据不足时明确说明缺项。\n`;
}
// Local extraction only. Never return conversation text, tool arguments, or paths.
export function observe(question,blocks,status,ms,feedback='inspect'){
  const tools=blocks.filter(b=>b.type==='toolCall');
  const q=question.replace(/\s/g,'');
  const errors=tools.filter(t=>t.isError).length;
  const files=blocks.filter(b=>b.type==='file').length;
  const changed=/^(?:把|给|修改|改成|将|再|继续|上次|换成|这个|它)/.test(q);
  const imports=tools.some(t=>t.isError&&/ImportError|ModuleNotFoundError/.test(t.output));
  const deferred=tools.some(t=>/\[未做结构检查\]/.test(t.output));
  let square=false;
  if(/绘制\d+个圆(?:[，,。]|$)/.test(q)){
    for(const t of tools){
      if(t.name!=='write_file'||t.isError||!t.args?.path?.toString().endsWith('.geojson'))continue;
      try{
        const features=JSON.parse(t.args.content).features;
        square=features.length>0&&features.every(f=>f.geometry.type==='Polygon'&&f.geometry.coordinates[0].length===5);
      }catch{/* Incomplete data is not proof of success. */}
    }
  }
  const topic=/标注/.test(q)?'labels':square||/绘制\d+个圆/.test(q)?'geometry':deferred?'outputs':imports?'runtime':changed?'edit':files?'artifact':tools.some(t=>t.name==='web_search')?'search':'other';
  const verified=feedback==='pass'&&status==='done'&&!square;
  const outcome=status==='error'||feedback==='fail'||square?'failed':!verified&&(errors||deferred)?'unconfirmed':'ok';
  const sequence=tools.map(t=>t.name).filter(n=>['skill_load','write_file','read_file','edit_file','run_command','web_search','verify_artifact'].includes(n)).slice(0,12);
  return {topic,verified,outcome,errors,ms,tools:tools.length,files,sequence,changed,imports,deferred,square,feedback};
}
export function review(e){
  if(!Object.hasOwn(advice,e.topic)||!['ok','unconfirmed','failed'].includes(e.outcome)||typeof e.verified!=='boolean'||![e.ms,e.tools,e.errors].every(n=>Number.isSafeInteger(n)&&n>=0))throw Error('Invalid task evidence');
  const passed=e.outcome==='ok'&&e.verified;
  const level=e.outcome!=='ok'||e.errors>=2||e.tools>=12?3:e.errors||e.tools>3||e.verified?2:e.tools?1:0;
  return {topic:e.topic,level,passed,signal:passed?'verified':e.outcome==='ok'?'unknown':'gap',hint:advice[e.topic],sequence:!e.errors&&passed?e.sequence:undefined,explicit:e.feedback==='fail'||e.square===true,lesson:e.lesson};
}
export function evolve(prev,r){
  const s={phase:'candidate',wins:0,misses:0,gaps:0,version:0,...prev};
  if(r.lesson)return {...s,phase:'trial',version:s.version+1,lesson:r.lesson,sequence:r.sequence,wins:0,misses:0};
  if(r.signal==='unknown'||s.phase==='disabled')return s;
  if(r.passed){
    s.misses=0;
    if(r.sequence?.length&&!s.sequence)s.sequence=r.sequence;
    if(s.phase==='candidate'&&s.sequence){s.phase='trial';s.version++;return s;}
    if(s.phase==='trial'&&++s.wins>=3){s.phase='active';s.version++;}
  }else{
    s.gaps++;
    if(s.phase==='candidate'&&(r.explicit||s.gaps>=2)){s.phase='trial';s.version++;}
    else if(['trial','active'].includes(s.phase)&&++s.misses>=2){s.phase='withdrawn';s.version++;}
  }
  return s;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)console.log(JSON.stringify(review(JSON.parse(readFileSync(0,'utf8')))));
