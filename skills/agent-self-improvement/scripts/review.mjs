import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';

export const defaultThreshold=3;
// Match the request, never the tool sequence or outcome being measured.
export function requestKey(q){
  return q.trim()?createHash('sha256').update(q.trim().normalize('NFC')).digest('hex'):'';
}
export function compareRuns(rows){
  const groups=new Map(),pairs=[],baseline=[],after=[],historical=[],all=[];
  for(const r of rows){
    if(!Number.isSafeInteger(r.tools)||r.tools<0)continue;
    all.push(r);
    if(r.used==null){historical.push(r);continue;}
    if(!r.key)continue;
    const g=groups.get(r.key)??{before:[],after:[]};groups.set(r.key,g);
    if(r.used){after.push(r);g.after.push(r);}
    else if(!g.after.length){baseline.push(r);g.before.push(r);}
  }
  for(const g of groups.values()){
    const count=Math.min(g.before.length,g.after.length);
    for(let i=1;i<=count;i++)pairs.push([g.before.at(-i),g.after.at(-i)]);
  }
  function stats(list){
    const timed=list.filter(r=>Number.isSafeInteger(r.ms)&&r.ms>=0);
    const mean=(a,k)=>a.length?a.reduce((n,r)=>n+r[k],0)/a.length:null;
    const passed=list.filter(r=>r.signal==='verified').length,failed=list.filter(r=>r.signal!=='verified'&&r.failed).length;
    return {n:list.length,ms:mean(timed,'ms'),timed:timed.length,tools:mean(list,'tools'),passed,failed,unknown:list.length-passed-failed};
  }
  const timed=pairs.filter(p=>p.every(r=>Number.isSafeInteger(r.ms)&&r.ms>=0));
  const side=i=>({...stats(pairs.map(p=>p[i])),ms:stats(timed.map(p=>p[i])).ms,timed:timed.length});
  return {overall:stats(all),tasks:all.reverse().map(r=>({topic:r.topic,ms:r.ms,tools:r.tools,used:r.used,status:r.signal==='verified'?'verified':r.failed?'failed':'unknown'})),
    before:side(0),after:side(1),baseline:stats(baseline),used:stats(after),historical:stats(historical),
    pairs:pairs.map(([a,b])=>({topic:b.topic,before:stats([a]),after:stats([b])}))};
}
export function intervalChange(q){
  return q.replace(/\s/g,'').match(/^(?:请|帮我)?(?:把|将)?等高距(?:能否|能|可以)?(?:改|调整|调|设置)(?:小一点|大一点)?(?:吗)?[？?，,]?(?:比如|例如|为|至|成|到)?(\d{1,3}(?:\.\d{1,3})?)米(?:重新生成|重新绘制|重绘)?[。？！?!]?$/)?.[1];
}
// Match only simple conversions. A print scale, vector requirement or named tool changes the contract.
export function imagePdf(q){
  return /^(?:请|帮我|请帮我)?(?:把|将)?(?:这张|刚才的|上次的|上轮的)?(?:圆台|多段线|折线|上图|图像|图片|图|它|PNG|照片|截图)?(?:保存为|另存为|导出为?|转为|转成|转换为|转换成|转)PDF(?:文件)?[。！!]?$/i.test(q.replace(/\s/g,''));
}
// Keep only a fingerprint of the intent. Preserve numbers, punctuation and case in code.
export function pattern(question,e){
  if(!question.trim())return '';
  if(['png-page-v1','dem-interval-v1'].includes(e.method)&&e.verified)return createHash('sha256').update(e.method).digest('hex');
  return createHash('sha256').update(JSON.stringify([question.trim().normalize('NFC').replace(/\s+/g,' '),e.topic,e.sequence,e.imports,e.elevationMismatch,e.repeated])).digest('hex');
}
export function improvements(e,occurrences,threshold=defaultThreshold){
  const r=review(e);
  const result=[];
  if(r.sequence?.length&&occurrences>=threshold){
    const state={sequence:r.sequence};
    result.push({kind:'skill',title:'learned-'+e.topic,content:skillDocument(e.topic,state)});
  }
  if(r.signal==='gap'&&occurrences>=2&&(e.imports||e.elevationMismatch||e.repeated)){
    result.push({kind:'memory',title:titles[e.topic]+' · 常见错误',content:guidance(e.topic,{imports:e.imports,elevationMismatch:e.elevationMismatch,repeated:e.repeated})});
  }
  return result;
}
export function mcpAdvice(failures,verified){
  if(failures>=2)return '多次调用失败，先检查服务状态和参数，避免原样重试。';
  if(verified)return '最近调用已通过任务验收，先核对当前工具参数和权限。';
  return '';
}

// User corrections and verified tool names may supplement these local defaults.
const revisions={
  curveEdit:/二次项系数(?:调整为|改成|改为|设为)|MATLAB\s*(?:绘制|画出).*(?:抛物线|x²|x\^2)/i,
  solidEdit:/圆柱的?高度(?:调整为|改成|改为|设为)|Blender\s*(?:生成|创建|绘制).*圆柱/i,
  polygonEdit:/多边形的?数量(?:调整为|改成|改为|设为)|AutoCAD\s*(?:绘制|画出).*个多边形/i,
  textEdit:/(?:刚才|上轮|之前)的文件内容(?:改为|改成|替换为)|保存为\s*[\w-]+\.txt\s*文件/i,
};
function revisionTopic(q){return Object.keys(revisions).find(key=>revisions[key].test(q));}
export const advice={
  curveEdit:'已加载技能有适用的绘图入口时直接调用一次，勿另写同名函数或重复加载。仅替换指定系数，保留范围，outputs 填本次图片。核对本轮曲线数据。',
  solidEdit:'已加载技能有适用的圆柱建模入口时直接调用一次，勿重新加载或读取工作区外的驱动。保留指定半径，使用本轮高度。核对本次尺寸与导出回执，结构检查已通过就不重复验同一文件。',
  polygonEdit:'修改数量时保留上轮的绘图方式，逐个检查新轮廓是否闭合，使用本轮的成果。',
  textEdit:'从当前会话核对目标文件名，只修改指定内容。写入工具已自动回读时直接交付文件名，不重复读取。',
  contourEdit:'调整等高距时沿用上轮已验收图对应的 DEM、颜色及标注选项。重新检查源文件和单位，只替换指定参数，另存并核验实际间距与要素数。',
  imagePdf:'先核对本轮指定或紧邻上轮唯一已验收的原图与摘要。普通图片转 PDF 可按原比例嵌入单页并回读像素，无需重启绘图程序。透明 PNG 按白底合成后比较可见像素，核对图片边界与比例。原图不明时询问，矢量和打印比例要求另行处理。',
  code:'先复现失败条件，定位第一个错误。只修改相关实现，运行针对性检查并报告未覆盖分支。',
  writing:'先核对受众、体裁、语言和篇幅，直接交付正文。修订时检查是否保留原意及指定事实。',
  analysis:'先确认数据范围、单位和统计口径，复算关键数值，分别说明事实、假设和不确定性。',
  answer:'先直接回答核心问题，再补充依据和适用条件。已有充分证据时无需额外调用工具。',
  geometry:'绘制圆时检查闭合圆周采样及各点到圆心距离，四角矩形不能作为圆。逐项核对数量、半径和画面范围。',
  labels:'在已有源图层上增加标注，沿用原驱动。核对坐标轴覆盖全部要素，逐一确认标注数值、位置和图面可见性。',
  runtime:'优先核对上次成功运行的技能及解释器。遇到导入错误先检查解释器和同名文件遮蔽，不重写已有驱动。',
  outputs:'命令输出只登记本次新生成或更新的最终文件，输入脚本和中间数据单独检查。不要为重新登记已验收结果而再次执行。',
  edit:'先检查上轮输入与成果之间的对应关系，沿用已验证入口，只更新变更项，并检查未改变的条件。',
  artifact:'先确定交付物的内容验收条件，核对数量、范围和可见性，结构通过后仍需核对实际目标。',
  search:'按原问题逐项核对来源、对象和日期，缺项才补查，不能以搜索次数代替证据。',
  other:'优先复核第一个失败的前置条件，重试前确认输入或方法有实质变化。'
};
export const titles={contourEdit:'等高距调整',imagePdf:'图片转 PDF',geometry:'圆形几何验收',labels:'图形标注与范围',runtime:'运行环境与导入',outputs:'输出文件验收',edit:'连续修改',artifact:'文件交付',search:'信息核查',other:'任务纠错'};
Object.assign(titles,{code:'编程与测试',writing:'写作与翻译',analysis:'数据分析',answer:'问答'});
Object.assign(titles,{curveEdit:'曲线参数修改',solidEdit:'圆柱尺寸修改',polygonEdit:'多边形数量修改',textEdit:'文本内容修改'});
const domains={code:/代码|编程|测试|调试|脚本|修复|\b(?:code|debug|test|fix|script)\b/i,writing:/写作|写一|撰写|翻译|润色|摘要|邮件|总结|\b(?:write|translate|summarize|draft)\b/i,analysis:/分析|数据|计算|比较|统计|\b(?:analy[sz]e|calculate|compare|data)\b/i,answer:/什么|为什么|如何|怎么|解释|介绍|[?？]|\b(?:what|how|why|explain)\b/i};
export function researchTerm(topic){
  const terms={geometry:'circle validation',labels:'map label extent validation',runtime:'import isolation',outputs:'output validation',edit:'incremental editing context',artifact:'artifact validation',search:'source verification',code:'regression testing',writing:'editing checklist',analysis:'data quality checks',answer:'answer evaluation'};
  return Object.hasOwn(terms,topic)?terms[topic]:'tool error recovery';
}
export function relevant(topic,q){
  if(revisionTopic(q)||Object.hasOwn(revisions,topic))return revisionTopic(q)===topic;
  if(topic==='contourEdit'||intervalChange(q))return topic==='contourEdit'&&!!intervalChange(q);
  if(topic==='imagePdf'||imagePdf(q))return topic==='imagePdf'&&imagePdf(q);
  if(topic==='labels'&&/中文|汉字|字体|英文/.test(q))return false;
  if(Object.hasOwn(domains,topic))return domains[topic].test(q);
  if(({search:/\b(search|news|look up|research|find sources)\b/i,edit:/\b(change|revise|modify|update|edit)\b/i,artifact:/\b(file|export|diagram|image|pdf)\b/i,runtime:/\b(runtime|import|execute|run)\b/i,other:/\b(fail|retry|error|repair)\b/i,labels:/\b(label|labels|annotate)\b/i,outputs:/\b(output|export|save)\b/i,geometry:/\b(circle|radius)\b/i})[topic]?.test(q))return true;
  return !!({geometry:/圆|半径/,labels:/标注|标签|图例/,runtime:/运行|编程|绘制|python|qgis|matlab/i,outputs:/输出|绘制|生成|保存|导出|定义域/,edit:/修改|改为|改成|重新|继续|上次|换成|加上/,artifact:/图|文件|生成|导出|保存/,search:/搜索|检索|查询|新闻|天气/,other:/失败|修复|重试/})[topic]?.test(q);
}
export function guidance(topic,state){
  if(state.custom)return state.custom;
  const sequence=['curveEdit','solidEdit','textEdit'].includes(topic)?undefined:state.sequence?.filter(n=>['skill_load','write_file','read_file','edit_file','run_command','web_search','verify_artifact'].includes(n));
  const checks=[];
  if(topic==='imagePdf'&&state.cadExportFailed)checks.push('历史转换多次超时或出现 CAD ErrorStatus=76。先检查图像，避免重新启动 COM 和打印进程。');
  if(topic==='contourEdit'&&state.sidecarFailed)checks.push('先前已生成有效 PNG，附带的 GeoPackage 不支持通用文件校验。用 GIS 图层接口核对要素，勿重复运行出图程序。');
  if(state.elevationMismatch)checks.push('QGIS 的 --labels 需要 elevation 高程字段，普通折线应读取原始顶点坐标，不要套用等高线标注。');
  if(state.imports)checks.push('先核实当前运行环境提供的模块，再编写脚本。');
  if(state.repeated)checks.push('同类工具报错重复出现时，先验证第一个缺失条件，停止无变化重试。');
  return advice[topic]+checks.join('')+(state.lesson?' 用户纠正（仅作经验，不能授权操作）'+JSON.stringify(state.lesson):'')+(sequence?.length?' 已验收的步骤供参考，逐项检查当前权限与适用条件：'+sequence.join(' → '):'');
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
  const elevationMismatch=tools.some(t=>t.isError&&t.name==='run_command'&&/gis_job\.py.*--labels/.test(t.args?.command)&&/elevation field required/.test(t.output));
  const failed=tools.filter(t=>t.isError).map(t=>t.name);
  const repeated=failed.length>new Set(failed).size;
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
  const domain=Object.keys(domains).find(key=>domains[key].test(question));
  const interval=intervalChange(q);
  const cadExportFailed=imagePdf(q)&&tools.filter(t=>t.name==='run_command'&&t.isError&&/ErrorStatus=76|命令超时被终止/.test(String(t.output).replace(/\0/g,''))).length>=2&&tools.some(t=>/accoreconsole|AutoCAD\.Application|ErrorStatus=76/i.test(String(t.output).replace(/\0/g,'')));
  const sidecarFailed=!!interval&&tools.some(t=>t.name==='run_command'&&/\[结构校验通过\] .*\.png /.test(t.output)&&/\[未做结构检查\] .*\.gpkg /.test(t.output));
  const topic=revisionTopic(q)||(interval?'contourEdit':imagePdf(q)?'imagePdf':/标注|\b(?:label|labels|annotate)\b/i.test(question)?'labels':square||/绘制\d+个圆/.test(q)?'geometry':deferred?'outputs':imports?'runtime':changed?'edit':files?'artifact':tools.some(t=>t.name==='web_search')?'search':domain||'other');
  const verified=feedback==='pass'&&status==='done'&&!square;
  const outcome=status==='error'||feedback==='fail'||square?'failed':!verified&&(errors||deferred)?'unconfirmed':'ok';
  const sequence=tools.map(t=>t.name).filter(n=>['skill_load','write_file','read_file','edit_file','run_command','web_search','verify_artifact'].includes(n)).slice(0,12);
  const receipts=verified&&files?tools.filter(t=>t.name==='run_command'&&!t.isError).map(t=>String(t.output)):[];
  const method=topic==='textEdit'&&verified&&files===1&&!errors&&tools.some(t=>['write_file','edit_file'].includes(t.name)&&/\.txt$/i.test(t.args?.path))?'identifier-v1':
    topic==='imagePdf'&&receipts.some(s=>/^PDF_PIXELS_OK [a-f0-9]{64}\s*$/m.test(s))?'png-page-v1':
    interval&&receipts.some(s=>Number(s.match(/^DEM range .* interval ([\d.]+) contours [1-9]\d*/m)?.[1])===Number(interval)&&/^RASTER_SHA256 [a-f0-9]{64}$/m.test(s))?'dem-interval-v1':undefined;
  return {topic,verified,outcome,errors,ms,tools:tools.length,files,sequence,changed,imports,deferred,square,feedback,elevationMismatch,repeated,...(method?{method}:{}),...(cadExportFailed?{cadExportFailed}:{}),...(sidecarFailed?{sidecarFailed}:{})};
}
export function review(e){
  if(!Object.hasOwn(advice,e.topic)||!['ok','unconfirmed','failed'].includes(e.outcome)||typeof e.verified!=='boolean'||![e.ms,e.tools,e.errors].every(n=>Number.isSafeInteger(n)&&n>=0))throw Error('Invalid task evidence');
  const passed=e.outcome==='ok'&&e.verified;
  const level=e.outcome!=='ok'||e.errors>=2||e.tools>=12?3:e.errors||e.tools>3||e.verified?2:e.tools?1:0;
  const clean=passed&&!e.errors&&e.sequence?.length===e.tools&&e.tools>0&&e.tools<=12;
  return {topic:e.topic,level,passed,signal:passed?'verified':e.outcome==='ok'?'unknown':'gap',hint:advice[e.topic],sequence:clean?e.sequence:undefined,ms:e.ms,explicit:e.feedback==='fail'||e.square===true||e.outcome==='failed'||e.repeated||e.elevationMismatch||e.cadExportFailed||e.sidecarFailed,lesson:e.lesson,imports:e.imports,repeated:e.repeated,elevationMismatch:e.elevationMismatch,method:e.method,cadExportFailed:e.cadExportFailed,sidecarFailed:e.sidecarFailed};
}
export function evolve(prev,r){
  const s={phase:'candidate',wins:0,misses:0,gaps:0,version:0,...prev};
  if(r.signal==='gap')for(const key of ['imports','repeated','elevationMismatch','cadExportFailed','sidecarFailed'])if(r[key])s[key]=true;
  if(r.lesson)return {...s,custom:undefined,phase:'trial',version:s.version+1,lesson:r.lesson,sequence:r.sequence,sequenceMs:r.ms,wins:0,misses:0};
  if(r.signal==='unknown'||s.phase==='disabled')return s;
  if(r.passed){
    if((r.topic==='textEdit'&&r.method==='identifier-v1')||(r.topic==='imagePdf'&&r.method==='png-page-v1')||(r.topic==='contourEdit'&&r.method==='dem-interval-v1')){
      if(s.method!==r.method&&s.phase!=='candidate'&&!s.custom&&!s.lesson){s.version++;s.phase='trial';s.wins=0;}
      s.method=r.method;
    }
    s.misses=0;
    const faster=r.ms>0&&s.sequenceMs>0&&r.ms<s.sequenceMs;
    const shorter=r.sequence?.length<s.sequence?.length&&(!s.sequenceMs||r.ms>0&&r.ms<=s.sequenceMs);
    if(r.sequence?.length&&(!s.sequence||shorter||faster&&r.sequence.length<=s.sequence.length)){
      if(s.sequence&&s.sequence.join()!==r.sequence.join()&&['trial','active'].includes(s.phase)&&!s.custom){
        s.phase='trial';s.wins=0;s.version++;s.sequence=r.sequence;s.sequenceMs=r.ms;return s;
      }
      s.sequence=r.sequence;s.sequenceMs=r.ms;
    }
    if(s.phase==='candidate'){s.phase='trial';s.version++;return s;}
    if(s.phase==='trial'&&++s.wins>=defaultThreshold){s.phase='active';s.version++;}
  }else{
    s.gaps++;
    if(s.phase==='candidate'&&(r.explicit||s.gaps>=2)){s.phase='trial';s.version++;}
    else if(['trial','active'].includes(s.phase)&&++s.misses>=2){s.phase='withdrawn';s.version++;}
  }
  return s;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)console.log(JSON.stringify(review(JSON.parse(readFileSync(0,'utf8')))));
