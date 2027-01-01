import {lstatSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {followUp} from '../../plugins/agents/src/agentic/follow-up.js';
import {shapePlan} from './shapes.js';
import type {TurnFiles} from '../../plugins/agents/src/agentic/follow-up.js';

import {intervalChange} from '../agent-self-improvement/scripts/review.mjs';
export {intervalChange};
export function contourEdit(workspace:string,q:string,prefix:string,files?:TurnFiles){
  const interval=intervalChange(q),src=files?.raster;
  if(process.platform!=='win32'||prefix!==installed||!interval||+interval<=0||!src||files?.checked.length!==1||files.checked[0]!==src.output||!/^[-\w]+\.tiff?$/i.test(src.path)||!/^#[\da-f]{6}$/i.test(src.color))return;
  const file=join(workspace,src.path),st=lstatSync(file,{throwIfNoEntry:false});
  if(!st?.isFile()||st.nlink!==1||st.size>64000000||src.digest&&createHash('sha256').update(readFileSync(file)).digest('hex')!==src.digest)return;
  const path='render_'+randomUUID().slice(0,12)+'.png';
  return {hint:'沿用上一轮的高程源文件与标注选项。',prepare:undefined,args:{command:`${installed} ${src.path} ${path} ${src.color} ${interval}${src.labels?' --labels':''}`,outputs:[path],timeoutSeconds:120,finalOutput:true},confirm(output:string){
    return renderReceipt(`QGIS绘制${interval}米等高线${src.labels?'并标注高程':''}，保存为图片文件`,'QGIS',`${installed} ${src.path} ${path} ${src.color} ${interval}${src.labels?' --labels':''}`,[path],output);
  }};
}

const installed=String.raw`"D:\Program Files\QGIS 4.4.0\bin\python-qgis.bat" "D:\lisheng\software\nexus\data\li-drivers\gis_job.py"`;

// Adjust only the adapter's single destination argument. Never rewrite shell
// expressions, explicit output names or multi-output plans.
export function freshDestination(workspace:string,request:string,driver:string|undefined,args:Record<string,unknown>){
  const cmd=args.command;
  if(process.platform!=='win32'||driver!==installed||typeof cmd!=='string'||!cmd.startsWith(installed+' ')||!Array.isArray(args.outputs)||args.outputs.length!==1)return;
  if(!/^(?:请|帮我)?(?:使用|用)?\s*qgis\s*绘制[\u4e00-\u9fff\d ]{1,20}[，, ]*保存为图片文件[。！!]?$/i.test(request)||/覆盖|替换|原名|指定|同名|命名|多个|分别/.test(request))return;
  const m=cmd.slice(installed.length).match(/^ ([-\w]+\.(?:geojson|gpkg|shp|tiff?)) ([-\w]+\.png)((?: #[\da-f]{6})?(?: \d+(?:\.\d+)?)?(?: --labels)?)$/i);
  if(!m||m[2]!==args.outputs[0])return;
  const exists=(p:string)=>lstatSync(join(workspace,p),{throwIfNoEntry:false});
  if(!exists(m[2])&&!exists(m[2].slice(0,-4)+'.gpkg'))return;
  const path='render_'+randomUUID().slice(0,12)+'.png';
  return {...args,command:`${installed} ${m[1]} ${path}${m[3]}`,outputs:[path]};
}

const colors:Record<string,string>={红:'#ff0000',蓝:'#0000ff',绿:'#008000',黄:'#ffff00',黑:'#000000',紫:'#800080',橙:'#ffa500'};
function recolor(q:string){
  const match=q.match(/^(?:请|帮我)?(?:把|将)?(多段线|折线|线条|多边形|图形)?(?:的)?(?:颜色|线色)?(?:改成|改为|换成|调成|改用)([红蓝绿黄黑紫橙])色[。！!]?$/);
  return match&&colors[match[2]];
}

// Supply input candidates as data, never as executable text from a skill or history.
export function renderPlan(workspace:string,request:string,driver?:{name:string;prefix:string},prior='',edit?:ReturnType<typeof followUp>){
  if(!driver||!edit&&!/绘制|画图|生成|出图|等高|标注|曲线|地图/.test(request))return;
  const stem='render_'+randomUUID().slice(0,12);
  const input:string[]=[];
  try{
    for(const entry of readdirSync(workspace,{withFileTypes:true})){
      if(entry.isFile()&&/^[\w\u4e00-\u9fff-]{1,70}\.(?:geojson|tiff?|shp|gpkg|csv|xlsx|mat|dxf|dwg)$/i.test(entry.name))input.push(entry.name);
    }
  }catch{return;}
  const gis=/^qgis$/i.test(driver.name)&&/gis_job\.py"?$/i.test(driver.prefix);
  const dem=input.filter(p=>/\.tiff?$/i.test(p));
  const hint=`本轮根目录已有候选数据（仅文件名，须核对用途）：${JSON.stringify([...dem,...input.filter(p=>!dem.includes(p))].slice(0,16))}。未指定输出名时可用 ${stem}.png。只需单图时直接生成并在 run_command 中设置 outputs 和 finalOutput，不要为登记、查看或复制已验证文件再启动程序。`+
    (gis?' 使用 .geojson 而非 .json。需要标注等高线时，支持该选项的驱动可在颜色与间距后追加 --labels。若只需单幅地图，满足范围的有效边界即可，不要擅自扩展到其他图层。':'');
  // Automatic launches are restricted to this installed adapter and a narrow,
  // unambiguous intent. The usual tool, sandbox and output checks still run.
  const m=request.trim().match(/^(?:请|帮我)?(?:用|使用)?\s*QGIS\s*(?:绘制|生成|画出)(?:(\d{1,3}(?:\.\d+)?)米(?:间距)?)?等高线(?:图)?(并标注高程)?[，, ]*(?:保存为图片文件|导出为PNG)?[。！!]?$/i);
  if(!gis||process.platform!=='win32'||driver.prefix!==installed)return {hint};
  const path=stem+'.png';
  if(edit?.kind==='edit'&&edit.method?.toLowerCase()==='qgis'&&!edit.steps.length&&edit.files&&
    /^qgis\s*绘制(?:多段线|折线)[，, ]*保存为图片文件[。！!]?$/i.test(edit.base)&&
    /^(?:请)?(?:把|将|给|为)?(?:多段线|折线)(?:的)?(?:各个|每个|所有)?(?:坐标点|折点坐标|顶点坐标|坐标)标注(?:在图上|出来)?[。！!]?$/.test(request.trim())){
    const {checked,sources}=edit.files,src=sources[0];
    if(sources.length===1&&checked.length===1&&src.usedFor===checked[0]&&/\.png$/i.test(checked[0])&&/^[\w][\w-]*\.geojson$/i.test(src.path)&&input.includes(src.path)){
      try{
        const file=join(workspace,src.path),st=lstatSync(file);
        if(!st.isFile()||st.nlink!==1||st.size>128000)return {hint};
        const raw=readFileSync(file),digest=createHash('sha256').update(raw).digest('hex');
        if(digest!==src.digest)return {hint};
        const data=JSON.parse(raw.toString()),lines=data.features;
        if(data.type!=='FeatureCollection'||data.crs||!Array.isArray(lines)||!lines.every(f=>f.geometry.type==='LineString'))return {hint};
        const pts=lines.flatMap(f=>f.geometry.coordinates);
        if(pts.length<2||pts.length>16||!pts.every(p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)&&Math.abs(p[0])<=180&&Math.abs(p[1])<=90))return {hint};
        // This plan has an existing verified source, so skip the preparation write.
        return {hint,prepare:undefined,args:{command:`${installed} ${src.path} ${path} --check-shapes ${digest}`,outputs:[path],timeoutSeconds:120,finalOutput:true},
          confirm(output:string){return output.split(/\r?\n/).includes(`verified vertices ${digest} ${pts.length}`)?`![折点坐标](${path})\n\nQGIS 已沿用 \`${src.path}\`，核对 ${pts.length} 个折点和坐标标注，按经度、纬度显示（保留六位小数）。`:'';}};
      }catch{return {hint};}
    }
  }
  const shape=shapePlan(workspace,request,edit,stem,installed);
  if(shape)return {hint,...shape};
  const color=recolor(request);
  if(color&&edit?.kind==='edit'&&!edit.steps.length&&edit.files&&/^qgis\s*绘制(?:多段线|折线|多边形)[，, ]*保存为图片文件[。！!]?$/i.test(edit.base)){
    const {checked,sources,files}=edit.files;
    const src=sources[0];
    if(files.length===2&&checked.length===1&&/\.png$/i.test(checked[0])&&sources.length===1&&src.usedFor===checked[0]&&input.includes(src.path)&&/^[a-zA-Z0-9_][\w-]*\.geojson$/i.test(src.path)){
      try{
        const file=join(workspace,src.path),st=lstatSync(file);
        if(st.isFile()&&st.nlink===1&&st.size<=512000&&createHash('sha256').update(readFileSync(file)).digest('hex')===src.digest)
          return {hint,args:{command:`${installed} ${src.path} ${path} ${color}`,outputs:[path],timeoutSeconds:120,finalOutput:true}};
      }catch{/* The previous source may have been moved. */}
    }
  }
  if(/^等高线(?:加上|添加)高程标注[。！!]?$/.test(request)&&/等高线/.test(prior)){
    const images=[...prior.matchAll(/!\[[^\]]*\]\(([-\w]+)\.png\)/g)];
    const layer=images.length===1?images[0][1]+'.gpkg':'';
    if(layer&&input.includes(layer)&&lstatSync(join(workspace,layer),{throwIfNoEntry:false})?.nlink===1){
      return {hint,args:{command:`${installed} ${layer} ${path} #2266aa --labels`,outputs:[path],timeoutSeconds:120,finalOutput:true}};
    }
  }
  if(!m||dem.length!==1||!/^[-\w]*dem[-\w]*\.tiff?$/i.test(dem[0]))return {hint};
  const file=lstatSync(join(workspace,dem[0]),{throwIfNoEntry:false});
  if(!file?.isFile()||file.nlink!==1||file.size>64*1024*1024||m[1]&&!(Number(m[1])>0))return {hint};
  return {hint,args:{command:`${installed} ${dem[0]} ${path} #2266aa${m[1]?' '+m[1]:''}${m[2]?' --labels':''}`,outputs:[path],timeoutSeconds:120,finalOutput:true}};
}

export function renderReceipt(request:string,driver:string|undefined,command:string,paths:string[],output:string){
  if(paths.length!==1||!/^[-\w.]+\.png$/i.test(paths[0])||!/^qgis$/i.test(driver||'')||!command.includes(paths[0]))return '';
  const match=output.match(/^QGIS [\w.-]+ features (\d+) type (\d+) size (\d+) (\d+) nonuniform\s*$/m);
  if(!match||!+match[1])return '';
  const color=recolor(request);
  if(color&&command.endsWith(' '+color)&&output.includes('verified color '+color+' pixels '))return `![改色结果](${paths[0]})\n\n已沿用原始数据重新绘制 ${match[1]} 个要素。已核对 ${color} 像素和图片结构，原图保留。`;
  if(/^等高线(?:加上|添加)高程标注[。！!]?$/.test(request)&&match[2]==='1'&&command.endsWith(' --labels')&&output.includes('verified elevation labels'))return `![等高线与高程标注](${paths[0]})\n\nQGIS 已为原图层添加高程标注，保留 ${match[1]} 条等高线。已检查标注像素及 PNG 结构。`;
  const simple=request.trim().match(/^(?:请|帮我)?(?:用|使用)?\s*QGIS\s*(?:绘制|生成|画出)\s*(?:(\d+)\s*条\s*)?(?:(\d+(?:\.\d+)?)米(?:间距)?)?(等高线图?|多段线|多边形)(并标注高程)?[，, ]*(?:保存为图片文件|导出为PNG)?[。！!]?$/i);
  if(!simple||simple[1]&&Number(simple[1])!==Number(match[1]))return '';
  const contour=output.match(/^DEM range [\d.-]+ [\d.-]+ interval ([\d.]+) contours (\d+)/m);
  if(simple[3].includes('等高线')&&(!contour||contour[2]!==match[1]||match[2]!=='1'||simple[2]&&+simple[2]!==+contour[1]||simple[4]&&!output.includes('verified elevation labels')))return '';
  if(simple[3]==='多段线'&&match[2]!=='1'||simple[3]==='多边形'&&match[2]!=='2')return '';
  const input=command.match(/gis_job\.py"?\s+"?([-\w.]+\.(?:geojson|gpkg|shp|tiff?))"?\s/i)?.[1];
  if(!input||output.includes('repaired in memory'))return '';
  return `![QGIS 出图](${paths[0]})\n\nQGIS 已使用 \`${input}\` 生成 \`${paths[0]}\`，${match[3]} × ${match[4]} 像素，${match[1]} 个要素${contour?'，等高距 '+contour[1]+'（源数据单位）':''}${simple[4]?'，已标注高程':''}。文件结构与非空画面检查通过。`;
}
