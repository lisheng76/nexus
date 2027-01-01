import {open} from 'node:fs/promises';
import {extname} from 'node:path';
import {crc32,inflateSync} from 'node:zlib';

// Local, bounded structure checks. Never execute a file or follow a URL to validate it.
type Check=(b:Buffer)=>string;
function requireValid(ok:unknown,message:string):asserts ok {if(!ok)throw Error(message);}
const checks:Record<string,Check>={
  stl(b){
    // Binary STL has a fixed-size record per facet. Skip the attribute bytes.
    const count=b.length>=84?b.readUInt32LE(80):0;
    if(count&&84+count*50===b.length){
      for(let p=84;p<b.length;p+=50)for(let k=0;k<48;k+=4)
        requireValid(Number.isFinite(b.readFloatLE(p+k)),'STL 含无效坐标或法线');
      return `二进制 STL，${count} 个三角面`;
    }
    requireValid(b.length<4*1024*1024&&/^solid\b/i.test(b.toString('ascii',0,10)),'STL 面数与长度不符或文本超出检查范围');
    const lines=b.toString('utf8').split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
    requireValid(/^endsolid\b/i.test(lines.at(-1)??'')&&lines.length>=9&&(lines.length-2)%7===0,'STL 面记录不完整');
    for(let i=1;i<lines.length-1;i++){
      const label=['facet normal','outer loop','vertex','vertex','vertex','endloop','endfacet'][(i-1)%7];
      const line=lines[i].toLowerCase().replace(/\s+/g,' ');
      if(label==='vertex'||label==='facet normal'){
        const values=line.slice(label.length+1).split(' ');
        requireValid(line.startsWith(label+' ')&&values.length===3&&values.every(v=>v&&Number.isFinite(Number(v))),'STL 坐标或法线无效');
      }else requireValid(line===label,'STL 三角面结构错误');
    }
    return `文本 STL，${(lines.length-2)/7} 个三角面`;
  },
  png(b){
    requireValid(b.subarray(0,8).toString('hex')==='89504e470d0a1a0a','PNG 文件头错误');
    const data:Buffer[]=[];let w=0,h=0,ended=false;
    for(let i=8,n=0;i+12<=b.length && n++<8192;){
      const size=b.readUInt32BE(i),end=i+8+size,type=b.toString('latin1',i+4,i+8);
      requireValid(end+4<=b.length && crc32(b.subarray(i+4,end))===b.readUInt32BE(end),'PNG 块损坏');
      if(i===8){requireValid(type==='IHDR' && size===13,'缺少 PNG 尺寸');w=b.readUInt32BE(i+8);h=b.readUInt32BE(i+12);}
      if(type==='IDAT')data.push(b.subarray(i+8,end));
      if(type==='IEND'){ended=size===0 && end+4===b.length;break;}
      i=end+4;
    }
    requireValid(w && h && ended && data.length && w*h<=32_000_000,'PNG 缺少有效像素或超出校验上限');
    requireValid(inflateSync(Buffer.concat(data),{maxOutputLength:64*1024*1024}).length>=h,'PNG 数据不完整');
    return `${w}×${h}，像素流可解压`;
  },
  shp(b){
    requireValid(b.length>100 && b.readInt32BE(0)===9994 && b.readInt32BE(24)*2===b.length && b.readInt32LE(28)===1000,'SHP 为空或文件头错误');
    let count=0;
    for(let i=100;i<b.length;){
      requireValid(i+12<=b.length,'SHP 记录截断');
      const length=b.readInt32BE(i+4)*2,type=b.readInt32LE(i+8);
      requireValid(length>=4 && i+8+length<=b.length,'SHP 记录长度错误');
      if(type){
        requireValid(type===b.readInt32LE(32) && length>=20,'SHP 几何记录不完整');
        if([3,5,13,15,23,25].includes(type)){
          requireValid(length>=44,'SHP 几何记录过短');
          const parts=b.readInt32LE(i+44),points=b.readInt32LE(i+48);
          requireValid(parts>0 && points>=2*parts && length>=44+parts*4+points*16,'SHP 缺少线面坐标');
        }
        count++;
      }
      i+=8+length;
    }
    requireValid(count,'SHP 没有非空几何记录');return `${count} 条非空几何记录`;
  },
  json(b){const value=JSON.parse(b.toString('utf8').replace(/^\uFEFF/,''));
    const rows=value?.type==='FeatureCollection'?value.features:value;
    requireValid(rows!=null && (typeof rows!=='object'||Object.keys(rows).length),'JSON 无数据');
    return Array.isArray(rows)?`${rows.length} 条记录`:'JSON 可解析';},
  csv(b){const rows=b.toString('utf8').trim().split(/\r?\n/).filter(s=>s.trim());requireValid(rows.length>1,'CSV 仅有表头或空行');return `${rows.length} 个非空行`;},
  pdf(b){requireValid(b.toString('latin1',0,5)==='%PDF-' && b.subarray(-1024).includes('%%EOF'),'PDF 文件头或结束标记缺失');return 'PDF 首尾标记完整';},
  jpg(b){requireValid(b.length>16 && b.readUInt16BE()===0xffd8 && b.readUInt16BE(b.length-2)===0xffd9,'JPEG 文件不完整');return 'JPEG 首尾标记完整';},
  text(b){requireValid(new TextDecoder('utf8',{fatal:true}).decode(b).trim(),'文本为空');return '非空 UTF-8 文本';},
};
export function formatOf(path:string){
  const ext=extname(path).slice(1).toLowerCase();
  return ext==='geojson'?'json':ext==='jpeg'?'jpg':['md','txt'].includes(ext)?'text':Object.hasOwn(checks,ext)?ext:'other';
}
// Only infer quoted destinations in save calls. Never scan unrelated workspace files.
export function inferredOutputs(command:string){
  const paths=new Set<string>();
  for(const match of command.matchAll(/\b(?:savefig|saveas|exportgraphics|imwrite|writeFileSync|to_csv|to_json|save)\s*\(\s*(?:[\w.]+\s*,\s*)?r?(['"])([^'"\r\n]{1,180})\1/gi)){
    const path=match[2];
    if(formatOf(path)!=='other' && !/^(?:[a-z]:|[\\/])|\.\.|[$%{}]/i.test(path))paths.add(path);
  }
  return [...paths].slice(0,6);
}
export async function inspectArtifact(path:string){
  const f=await open(path,'r');
  try{
    const st=await f.stat(),format=formatOf(path);
    requireValid(st.isFile() && st.size>0 && st.size<=16*1024*1024,'只校验 16 MiB 内的非空普通文件');
    requireValid(format!=='other','无该格式校验器，请用对应技能只读检查');
    const buf=Buffer.alloc(st.size);let offset=0;
    while(offset<buf.length){const {bytesRead}=await f.read(buf,offset,buf.length-offset,offset);requireValid(bytesRead,'文件已变化');offset+=bytesRead;}
    const detail=checks[format](buf),after=await f.stat();
    requireValid(st.mtimeMs===after.mtimeMs && st.size===after.size,'校验期间文件已变化');
    return {format,detail:`${format} ${st.size} 字节，${detail}`};
  }finally{await f.close();}
}
