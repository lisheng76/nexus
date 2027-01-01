import {createHash} from 'node:crypto';
import {readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import type {followUp} from '../../plugins/agents/src/agentic/follow-up.js';

const compact=(s:string)=>s.replace(/\s/g,'').replace(/[。！!]$/,'');
const resize=/^(?:把|将)?(?:(\d+)个)?圆的半径改成(?:不一样大小|不同大小|互不相同|不同)$/;
const label=/^(?:给|为)?每个圆标注半径(?:数值)?$/;
export function shapePlan(workspace:string,request:string,edit:ReturnType<typeof followUp>,stem:string,prefix:string){
  const previous=edit?.kind==='edit'?edit:undefined;
  const base=compact(previous?.base??request).match(/^(?:请|帮我)?(?:使用|用)?QGIS绘制(\d+)个(圆|点)[，,]?(?:保存为图片文件|导出为PNG)$/i);
  if(!base||+base[1]<1||+base[1]>16)return;
  const n=+base[1],circle=base[2]==='圆',q=compact(request);
  const columns=Math.ceil(Math.sqrt(n));
  let radii=Array<number>(n).fill(1);
  let labels=false;
  if(previous){
    const old=previous.files,src=old?.sources[0];
    if(!circle||!old||old.sources.length!==1||old.checked.length!==1||!src||src.usedFor!==old.checked[0]||!/^render_[a-f\d-]+\.geojson$/.test(src.path))return;
    try{
      const p=join(workspace,src.path),st=lstatSync(p);
      if(!st.isFile()||st.nlink!==1||st.size>200000)return;
      const raw=readFileSync(p,'utf8');
      if(createHash('sha256').update(raw).digest('hex')!==src.digest)return;
      const data=JSON.parse(raw);
      if(data.features.length!==n)return;
      radii=data.features.map((f:any)=>f.properties.radius);
      labels=data.features[0].properties.label===true;
      if(!radii.every(r=>Number.isFinite(r)&&r>=0.5&&r<=1)||raw!==build(radii,labels))return;
    }catch{return;}
    const change=q.match(resize);
    if(change&&n>1&&(!change[1]||+change[1]===n))radii=radii.map((_,i)=>Number((.5+i*.5/(n-1)).toFixed(2)));
    else if(label.test(q))labels=true;
    else return;
  }
  function build(sizes:number[],annotate:boolean){
    return JSON.stringify({type:'FeatureCollection',features:sizes.map((radius,i)=>{
      const x=108+i%columns*3,y=35-Math.floor(i/columns)*3;
      const ring=Array.from({length:96},(_,j)=>[x+radius*Math.cos(j*Math.PI/48),y+radius*Math.sin(j*Math.PI/48)]);
      return {type:'Feature',properties:{x,y,radius:circle?radius:0,label:annotate},geometry:circle?{type:'Polygon',coordinates:[[...ring,ring[0]]]}:{type:'Point',coordinates:[x,y]}};
    })});
  }
  const source=stem+'.geojson',png=stem+'.png';
  const content=build(radii,labels),digest=createHash('sha256').update(content).digest('hex');
  const command=`${prefix} ${source} ${png} --check-shapes ${digest}`;
  return {prepare:{path:source,content},args:{command,outputs:[png],timeoutSeconds:120,finalOutput:true},
    confirm(output:string){
      if(!output.split(/\r?\n/).includes(`verified shapes ${digest} ${n} ${labels?n:0}`))return '';
      return `![QGIS 绘图](${png})\n\n已核对 ${n} 个${base![2]}的几何和图上位置。${circle?'示意半径（坐标单位 °）为 '+radii.join('、')+'。':''}${labels?`已逐个核对 ${n} 处半径标注。`:''}源文件 \`${source}\`。`;
    }};
}
