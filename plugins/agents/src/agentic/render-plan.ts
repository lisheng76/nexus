import {lstatSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

// Supply input candidates as data, never as executable text from a skill or history.
export function renderPlan(workspace:string,request:string,driver?:{name:string;prefix:string},prior=''){
  if(!driver||!/绘制|画图|生成|出图|等高|标注|曲线|地图/.test(request))return;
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
  const installed=String.raw`"D:\Program Files\QGIS 4.4.0\bin\python-qgis.bat" "D:\lisheng\software\nexus\data\li-drivers\gis_job.py"`;
  const m=request.trim().match(/^(?:请|帮我)?(?:用|使用)?\s*QGIS\s*(?:绘制|生成|画出)(?:(\d{1,3}(?:\.\d+)?)米(?:间距)?)?等高线(?:图)?(并标注高程)?[，, ]*(?:保存为图片文件|导出为PNG)?[。！!]?$/i);
  if(!gis||process.platform!=='win32'||driver.prefix!==installed)return {hint};
  const path=stem+'.png';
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
  if(/^等高线(?:加上|添加)高程标注[。！!]?$/.test(request)&&match[2]==='1'&&command.endsWith(' --labels')&&output.includes('verified elevation labels'))return `![等高线与高程标注](${paths[0]})\n\nQGIS 已为原图层添加高程标注，保留 ${match[1]} 条等高线。已检查标注像素及 PNG 结构。`;
  const simple=request.trim().match(/^(?:请|帮我)?(?:用|使用)?\s*QGIS\s*(?:绘制|生成|画出)\s*(?:(\d+)\s*条\s*)?(?:(\d+(?:\.\d+)?)米(?:间距)?)?(等高线图?|多段线|多边形)(并标注高程)?[，, ]*(?:保存为图片文件|导出为PNG)?[。！!]?$/i);
  if(!simple||simple[1]&&Number(simple[1])!==Number(match[1]))return '';
  const contour=output.match(/^DEM range [\d.-]+ [\d.-]+ interval ([\d.]+) contours (\d+)/m);
  if(simple[3].includes('等高线')&&(!contour||contour[2]!==match[1]||match[2]!=='1'||simple[2]&&+simple[2]!==+contour[1]||simple[4]&&!output.includes('verified elevation labels')))return '';
  if(simple[3]==='多段线'&&match[2]!=='1'||simple[3]==='多边形'&&match[2]!=='2')return '';
  const input=command.match(/gis_job\.py"?\s+"?([-\w.]+\.(?:geojson|gpkg|shp|tiff?))"?\s/i)?.[1];
  if(!input)return '';
  return `![QGIS 出图](${paths[0]})\n\nQGIS 已使用 \`${input}\` 生成 \`${paths[0]}\`，${match[3]} × ${match[4]} 像素，${match[1]} 个要素${contour?'，等高距 '+contour[1]+'（源数据单位）':''}${simple[4]?'，已标注高程':''}。文件结构与非空画面检查通过。`;
}
