import {constants as fsConstants, copyFileSync, createWriteStream, mkdirSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join, dirname, basename} from 'node:path';
import {crc32, inflateRawSync} from 'node:zlib';
import {HttpError, newId, nowIso} from '@nexus/core';
import type {SqliteDatabase} from '@nexus/plugin-storage-sqlite';

export const maxBytes=1024*1024*1024;
const maxFiles=512;
type Files=Map<string,Buffer>;
type PackagePlan={prefix:string;name:string;content:string;description:string;tagsJson:string;id:string};
type InstallEntry={path:string;write:(dest:string)=>void};
export function invalid(message:string):never {throw new HttpError(400,'INVALID_SKILL',message);}
export function safePath(path:string){
  if(typeof path!=='string'||path.length>500||path.split('/').length>24||path.split('/').some(p=>
    !p||p.length>200||/[. ]$|[\x00-\x1f\\:*?"<>|]/.test(p)||/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p)||/^\.(git|ssh|env|npmrc)(\.|$)/i.test(p)))invalid('不安全的文件路径或敏感配置文件');
  return path;
}
export function assetPath(path:string){
  if(safePath(path).toLowerCase()==='skill.md')invalid('请在技能说明中编辑 SKILL.md');
  return path;
}
export function utf8(data:Buffer){
  if(data.includes(0))invalid('文件不是 UTF-8 文本');
  try{return new TextDecoder('utf-8',{fatal:true}).decode(data);}catch{invalid('文件不是 UTF-8 文本');}
}
function checkNode(path:string,dir:boolean){
  const st=lstatSync(path,{throwIfNoEntry:false});
  if(st&&(dir?!st.isDirectory():!st.isFile()||st.nlink!==1))invalid('不支持链接或特殊文件');
  return st;
}
export function fileAt(root:string,path:string,allowDirectory=false){
  checkNode(root,true);
  const parts=safePath(path).split('/');
  let abs=root;
  for(const [i,p] of parts.entries()){
    abs=join(abs,p);checkNode(abs,i<parts.length-1||allowDirectory&&!!lstatSync(abs,{throwIfNoEntry:false})?.isDirectory());
  }
  return abs;
}
export function inventory(root:string){
  const files:{path:string;size:number}[]=[];
  let total=0,entries=0;
  function visit(dir:string,prefix:string){
    if(!checkNode(dir,true))return;
    for(const ent of readdirSync(dir,{withFileTypes:true})){
      if(++entries>maxFiles*24)invalid('技能目录条目过多');
      const path=safePath(prefix+ent.name),abs=join(dir,ent.name);
      if(ent.isDirectory()){visit(abs,path+'/');continue;}
      const st=checkNode(abs,false);
      if(!st)continue;
      total+=st.size;
      if(total>maxBytes||files.length>=maxFiles)invalid('每项技能最多 512 个文件、总计 1 GB');
      files.push({path,size:st.size});
    }
  }
  visit(root,'');return files;
}

// Read central directory first. Only stored/deflated regular files are accepted.
export function unpack(zip:Buffer,subdir=''):Files{
  const result:Files=new Map();
  if(zip.length>maxBytes)invalid('压缩包超过 1 GB');
  try{
    let end=zip.length-22;
    while(end>=Math.max(0,zip.length-65557)&&(zip.readUInt32LE(end)!==0x06054b50||end+22+zip.readUInt16LE(end+20)!==zip.length))end--;
    if(end<Math.max(0,zip.length-65557)||zip.readUInt32LE(end+4)!==0)invalid('不支持的 ZIP 格式');
    const count=zip.readUInt16LE(end+10),seen=new Set<string>();
    let pos=zip.readUInt32LE(end+16),total=0;
    if(count>15000||pos+zip.readUInt32LE(end+12)!==end)invalid('ZIP 目录无效或过大');
    for(let i=0;i<count;i++){
      if(zip.readUInt32LE(pos)!==0x02014b50)invalid('ZIP 目录损坏');
      const n=zip.readUInt16LE(pos+28),extra=zip.readUInt16LE(pos+30),comment=zip.readUInt16LE(pos+32);
      const method=zip.readUInt16LE(pos+10),size=zip.readUInt32LE(pos+24),compressed=zip.readUInt32LE(pos+20);
      const offset=zip.readUInt32LE(pos+42),flags=zip.readUInt16LE(pos+8),kind=(zip.readUInt32LE(pos+38)>>>28),crc=zip.readUInt32LE(pos+16);
      let name=utf8(zip.subarray(pos+46,pos+46+n));pos+=46+n+extra+comment;
      if(pos>end)invalid('ZIP 目录损坏');
      if(name.endsWith('/')||name.startsWith('__MACOSX/')||name.endsWith('.DS_Store'))continue;
      if(subdir){
        const relative=name.slice(name.indexOf('/')+1);
        if(!relative.startsWith(subdir+'/'))continue;
        name=relative.slice(subdir.length+1);
      }
      safePath(name);
      if(flags&1||kind&&kind!==8||![0,8].includes(method)||zip.readUInt32LE(offset)!==0x04034b50)invalid('不支持加密、链接或特殊 ZIP 条目');
      if(seen.has(name.toLowerCase()))invalid('压缩包包含重名文件');
      seen.add(name.toLowerCase());
      if((total+=size)>maxBytes||result.size>=maxFiles)invalid('解压后最多 512 个文件、总计 1 GB');
      const start=offset+30+zip.readUInt16LE(offset+26)+zip.readUInt16LE(offset+28);
      if(start+compressed>end||method===0&&compressed!==size)invalid('ZIP 数据长度错误');
      const raw=zip.subarray(start,start+compressed);
      const data=method===8?inflateRawSync(raw,{maxOutputLength:size||1}):raw;
      if(data.length!==size||crc32(data)!==crc)invalid('ZIP 文件校验失败');
      result.set(name,data);
    }
    if(pos!==end)invalid('ZIP 目录不一致');
    return result;
  }catch(e){if(e instanceof HttpError)throw e;invalid('无法解压，请使用标准 ZIP 压缩包');}
}

function planPackages(db:SqliteDatabase,owner:string,manifests:{path:string;content:string}[],fallback:string,copy?:{name:string;description:string;tags_json:string}){
  if(!manifests.length)invalid('未找到 SKILL.md');
  if(manifests.length>32)invalid('一次最多导入 32 项技能，请指定具体技能目录');
  const names:string[]=[];
  const packages=manifests.map(({path:manifest,content})=>{
    const prefix=manifest.slice(0,-8);
    if(!content.trim()||content.length>200000)invalid('SKILL.md 不能为空或超过 20 万字符');
    const front=content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\s|$)/)?.[1]||'';
    const field=(key:string)=>front.match(new RegExp('^'+key+':[ \\t]*(.+)$','im'))?.[1].trim().replace(/^(["'])(.*)\1$/,'$2')||'';
    const name=copy?.name||field('name')||content.match(/^#[ \t]+(.+)$/m)?.[1]?.trim()||basename(prefix)||fallback;
    if(!name||name.length>120||name.toLowerCase()==='agent-self-improvement')invalid('技能名称无效或与内置技能同名');
    if(names.some(v=>v.toLowerCase()===name.toLowerCase())||db.get("SELECT 1 FROM skills WHERE owner_user_id=? AND scope='user' AND name=? COLLATE NOCASE",owner,name))throw new HttpError(409,'SKILL_EXISTS',`已有同名个人技能「${name}」，请编辑原技能或修改名称`);
    names.push(name);
    const description=field('description').replace(/^[>|][+-]?$/,()=>front.match(/^description:.*\r?\n((?:[ \t]+[^\n]+\n?)+)/im)?.[1]?.trim()||'').slice(0,1000);
    return {prefix,name,content,description:copy?.description??description,tagsJson:copy?.tags_json||'[]',id:newId('skl')};
  }).sort((a,b)=>b.prefix.length-a.prefix.length);
  return {packages,names};
}

function writePackages(db:SqliteDatabase,owner:string,packages:PackagePlan[],entries:InstallEntry[]){
  const created:string[]=[];
  try{
    db.transaction(()=>{
      for(const p of packages){
        const root=join(db.dataDir,'skills','user',p.id),now=nowIso();
        mkdirSync(dirname(root),{recursive:true});mkdirSync(root);created.push(root);
        for(const entry of entries){
          if(packages.find(item=>entry.path.startsWith(item.prefix))!==p)continue;
          const rel=safePath(entry.path.slice(p.prefix.length));
          const dest=join(root,rel.toLowerCase()==='skill.md'?'SKILL.md':rel);
          mkdirSync(dirname(dest),{recursive:true});entry.write(dest);
        }
        inventory(root);
        db.run(`INSERT INTO skills(id,name,description,content,tags_json,scope,owner_user_id,enabled,created_at,updated_at) VALUES(?,?,?,?,?,'user',?,1,?,?)`,p.id,p.name,p.description,p.content,p.tagsJson,owner,now,now);
      }
    });
  }catch(e){for(const root of created)rmSync(root,{recursive:true,force:true});throw e;}
}

export async function saveStream(stream:AsyncIterable<any>,dest:string,limit=maxBytes,tooLargeMessage='单个文件不能超过 1 GB'):Promise<number>{
  const out=createWriteStream(dest,{flags:'wx'});
  let streamError:Error|null=null;
  const errored=new Promise<never>((_,reject)=>{out.on('error',err=>{streamError=err;reject(err);});});
  errored.catch(()=>{});
  let size=0;
  try{
    for await(const chunk of stream){
      if(streamError)throw streamError;
      const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
      size+=buf.length;
      if(size>limit)throw new HttpError(413,'FILE_TOO_LARGE',tooLargeMessage);
      if(!out.write(buf))await Promise.race([errored,new Promise<void>(resolve=>out.once('drain',resolve))]);
    }
    await Promise.race([errored,new Promise<void>((resolve,reject)=>{
      out.once('close',resolve);
      out.once('error',reject);
      out.end();
    })]);
    return size;
  }catch(e){
    await new Promise<void>(resolve=>{
      if(out.closed)return resolve();
      out.once('close',()=>resolve());
      out.destroy();
    });
    rmSync(dest,{force:true});
    throw e;
  }
}

export function install(db:SqliteDatabase,owner:string,files:Files,fallback:string,copy?:{name:string;description:string;tags_json:string}){
  const manifestPaths=copy?['SKILL.md']:[...files.keys()].filter(p=>/(^|\/)skill\.md$/i.test(p));
  const manifests=manifestPaths.map(path=>({path,content:utf8(files.get(path)!)}));
  const {packages,names}=planPackages(db,owner,manifests,fallback,copy);
  writePackages(db,owner,packages,[...files.entries()].map(([path,data])=>({path,write:(dest)=>writeFileSync(dest,data,{flag:'wx'})})));
  return names;
}

export function workspaceImport(db:SqliteDatabase,owner:string,path:string,uploaded?:string[]){
  const workspace=db.workspaceDir(owner);
  if(lstatSync(fileAt(workspace,path,true),{throwIfNoEntry:false})?.isDirectory())path+='/SKILL.md';
  const abs=fileAt(workspace,path);
  if(!checkNode(abs,false)||lstatSync(abs).size>maxBytes)invalid('文件不存在或超过 1 GB');
  if(/\.zip$/i.test(path))return install(db,owner,unpack(readFileSync(abs)),basename(path).slice(0,-4));
  if(basename(path).toLowerCase()!=='skill.md')invalid('请选择 ZIP 或 SKILL.md');
  const root=dirname(abs);
  const selected=root===workspace?[basename(path)]:uploaded||inventory(root).map(f=>f.path);
  if(selected.length>maxFiles||!selected.includes(basename(path)))invalid('技能清单无效或超过 512 个文件');
  let total=0;
  const entries:{path:string;abs:string}[]=[];
  for(const p of new Set(selected)){
    const source=fileAt(root,p);
    const stat=checkNode(source,false);
    if(!stat||(total+=stat.size)>maxBytes)invalid('技能文件缺失或超过 1 GB');
    entries.push({path:p,abs:source});
  }
  const manifests=entries.filter(e=>/(^|\/)skill\.md$/i.test(e.path)).map(e=>({path:e.path,content:utf8(readFileSync(e.abs))}));
  const {packages,names}=planPackages(db,owner,manifests,basename(root));
  writePackages(db,owner,packages,entries.map(e=>({path:e.path,write:(dest)=>copyFileSync(e.abs,dest,fsConstants.COPYFILE_EXCL)})));
  return names;
}
