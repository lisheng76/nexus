import {randomUUID,createHash} from 'node:crypto';
import {lstatSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {imagePdf} from '../agent-self-improvement/scripts/review.mjs';
import {parameterEdit} from '../agent-self-improvement/scripts/live.mjs';
import type {AgenticContext} from '../../plugins/agents/src/agentic/builtin-tools.js';
import {canRunHostCommands} from '../../plugins/agents/src/agentic/permissions.js';
import type {TurnFiles} from '../../plugins/agents/src/agentic/follow-up.js';
const script=fileURLToPath(new URL('./render.py',import.meta.url));
const prefix=`python -I "${script}"`;
const draw=/^(?:请|帮我)?(?:用|使用)?AutoCAD(?:绘制|画出|画)(多段线|折线|圆台|等高线图|(?:[1-9]|1[0-2])个多边形)[，,]?(?:并)?(?:保存为|导出为)(?:图片|PNG)(?:文件)?[。！!]?$/i;
type Turn={role:string;content:string;turnFiles?:TurnFiles};
export function cadTask(ctx:AgenticContext,q:string,history:Turn[]){
  if(process.platform!=='win32'||!canRunHostCommands(ctx)||ctx.shared||ctx.childMode||!ctx.userId||!ctx.db||/[&|%!^]/.test(script))return;
  const clean=q.replace(/\s/g,'');
  let match=clean.match(draw);
  const edit=!match&&parameterEdit(q,history);
  if(edit&&edit.app==='AutoCAD'&&/^(?:[1-9]|1[0-2])$/.test(edit.value)&&/个多边形/.test(edit.base.replace(/\s/g,''))&&draw.test(edit.base.replace(/\s/g,''))&&history.at(-1)?.turnFiles?.checked.some(p=>/^cad_[a-f0-9]{16}\.png$/.test(p))){
    match=`AutoCAD绘制${edit.value}个多边形保存为PNG`.match(draw);
  }
  const last=history.at(-1),prior=history.at(-2);
  const base=last?.role==='assistant'&&prior?.role==='user'?prior.content.replace(/\s/g,'').match(draw)?.[1]:undefined;
  if(match?.[1]==='等高线图'&&history.length)return;
  const target=clean.match(/圆台|多段线|折线/)?.[0];
  const pdf=imagePdf(clean)&&(!target||target===base)&&!/照片|截图|上次/.test(clean);
  const reuse=pdf&&!base&&!/照片|截图|上次/.test(clean)&&last?.role==='assistant'&&prior?.role==='user'&&ctx.agentId&&ctx.reviews?.method(ctx.userId,ctx.agentId,'imagePdf')==='png-page-v1';
  const change=base&&['多段线','折线'].includes(base)&&/^(?:请|帮我)?(?:修改|调整)多段线的?顶点坐标(?:重新绘制)?[。！!？?]?$/.test(clean);
  if(!match&&!change&&!(base&&pdf)&&!reuse)return;
  const rows=reuse?[]:ctx.db.all<{id:string}>(`SELECT id FROM skills WHERE enabled=1 AND owner_user_id=? AND scope='user' AND (name='AutoCAD' COLLATE NOCASE OR name LIKE 'AutoCAD %') AND instr(lower(content),'cad_job.py')>0 AND NOT EXISTS(SELECT 1 FROM resource_grants WHERE resource_type='skill' AND resource_id=skills.id AND granted=1 AND user_id<>?) LIMIT 2`,ctx.userId,ctx.userId);
  if(!reuse&&(rows.length!==1||!existsSync(fileURLToPath(new URL('../../data/li-drivers/cad_job.py',import.meta.url)))))return;
  const id=rows[0]?.id,driver={name:reuse?'PNG → PDF':'AutoCAD',prefix},stem='cad_'+randomUUID().replaceAll('-','').slice(0,16);
  if(change)return {id,question:'请发修改后的顶点坐标，或指定要改的顶点序号和新坐标。例如「第 2 点改为 (80,0)，其余不变」。我会保留原图，另存新图。'};
  if(pdf){
    const checked=last?.turnFiles?.checked.filter(p=>/^[a-z0-9_-]+\.png$/i.test(p));
    if(checked?.length!==1||last?.turnFiles?.files.filter(p=>/\.(png|jpeg|jpg|webp|bmp|gif)$/i.test(p)).length!==1)return {id,question:'请指定要转为 PDF 的原图文件名。上轮没有唯一可核验的图片。'};
    const src=checked[0],file=join(ctx.workspace,src),digest=last?.turnFiles?.digests?.[src];
    const stat=lstatSync(file,{throwIfNoEntry:false});
    if(!digest||!(/^[a-f0-9]{64}$/).test(digest)||!stat?.isFile()||stat.nlink!==1||stat.size>16000000||createHash('sha256').update(readFileSync(file)).digest('hex')!==digest)return {id,question:'上轮图片缺少校验记录或已变化。请确认要转换的图片文件名，避免误用其他版本。'};
    const path=stem+'.pdf';
    return {id,driver,reuse,plan:{prepare:undefined,hint:'只转换已核验的原图。',args:{command:`${prefix} pdf ${stem} ${src} ${digest}`,outputs:[path],timeoutSeconds:12,finalOutput:true},confirm:(s:string)=>s.includes('PDF_PIXELS_OK '+digest)?`已将上轮图片按原比例嵌入单页 PDF，并核对图像像素。\n\n[下载 PDF](${path})`:''}};
  }
  const count=parseInt(match![1],10);
  const mode=count?'polygons'+count:match?.[1]==='等高线图'?'contours':match?.[1]==='圆台'?'frustum':'pline',path=stem+'.png';
  const description=count?`${count} 个互不重叠的正多边形，示例边数从 3 开始逐个增加`:mode==='contours'?'模拟山丘等高线示意图，7 条闭合线从外向内高程为 10～70 米，等高距 10 米。未使用实测地形数据':mode==='frustum'?'圆台线框投影图，示例底径 120、顶径 60、高 40':'开放多段线，示例顶点为 (0,0)、(50,0)、(50,30)、(100,30)、(100,80)、(30,80)、(30,50)、(0,50)';
  return {id,driver,plan:{prepare:undefined,hint:'已指定本机绘图驱动。',args:{command:`${prefix} ${mode} ${stem}`,outputs:[path],timeoutSeconds:55,finalOutput:true},confirm:(s:string)=>s.includes('CAD_SHAPE_OK '+mode+' ')?`AutoCAD 已绘制${description}，已核对轮廓和 DWG 文件头。\n\n![预览](${path})\n\n[PNG](${path}) · [DWG](${stem}.dwg)`:''}};
}
