import {lookup} from 'node:dns/promises';
import {Agent,get} from 'node:https';
import {isIPv4} from 'node:net';
import {HttpError} from '@nexus/core';
import {invalid,maxBytes,safePath,unpack,utf8} from './packages';

function publicHost(url:URL){
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.hostname.includes(':')||/(^|\.)(localhost|local|internal)\.?$/i.test(url.hostname))invalid('请输入公网 HTTPS 地址，不支持凭据或自定义端口');
}
export function publicIP(ip:string){
  return isIPv4(ip)&&!/^(?:0\.|10\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.(?:0\.|168\.|88\.99\.)|198\.(?:1[89]\.|51\.100\.)|203\.0\.113\.|22[4-9]\.|2[3-5]\d\.)/.test(ip);
}
export function sourceURL(input:string){
  let url:URL;
  try{url=new URL(input);}catch{invalid('网址格式不正确');}
  publicHost(url);
  let subdir='';
  if(url.hostname==='github.com'){
    const [org,repo,kind,ref,...parts]=url.pathname.split('/').filter(Boolean);
    if(org&&repo&&(!kind||kind==='tree'||kind==='blob'&&parts.at(-1)?.toLowerCase()==='skill.md')){
      if(kind==='blob')parts.pop();
      if(parts.length)subdir=safePath(decodeURIComponent(parts.join('/')));
      url=new URL(`https://codeload.github.com/${org}/${repo.replace(/\.git$/,'')}/zip/${ref||'HEAD'}`);
    }
  }
  return {url,subdir};
}

export async function download(input:string){
  try{
    let {url,subdir}=sourceURL(input);
    const signal=AbortSignal.timeout(90000);
    for(let hop=0;hop<5;hop++){
      publicHost(url);
      const github=['github.com','codeload.github.com','raw.githubusercontent.com','release-assets.githubusercontent.com'].includes(url.hostname);
      const proxy=github&&(process.env.NEXUS_SKILL_GITHUB_PROXY??(process.platform==='win32'?'http://127.0.0.1:7897':process.platform==='android'?'http://10.144.144.3:17897':''));
      const request=(agent:Agent|false,address='')=>new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
        const connection=new AbortController();
        const timer=setTimeout(()=>connection.abort(),agent?8000:20000);
        get(url,{agent,signal:AbortSignal.any([signal,connection.signal]),...(agent?{}:{family:4,lookup:(_host,_opts,cb)=>cb(null,address,4)}),headers:{'User-Agent':'Nexus-Skills','Accept-Encoding':'identity'}},response=>{clearTimeout(timer);resolve(response);}).on('error',e=>{clearTimeout(timer);reject(e);});
      });
      // Pin validated addresses on direct connections. Only the fixed GitHub hosts may use a configured proxy.
      const direct=async()=>{
        const addresses=await lookup(url.hostname,{family:4,all:true});
        if(!addresses.length||addresses.some(a=>!publicIP(a.address)))invalid('仅允许公网 HTTPS 地址');
        return request(false,addresses[0].address);
      };
      const res=proxy?await request(new Agent({proxyEnv:{HTTPS_PROXY:proxy}})).catch(direct):await direct();
      const status=res.statusCode||0;
      if(status>=300&&status<400&&res.headers.location){res.destroy();url=new URL(res.headers.location,url);continue;}
      if(res.statusCode!==200){res.destroy();invalid('下载失败，HTTP '+res.statusCode);}
      const chunks:Buffer[]=[];let size=0;
      for await(const chunk of res){if((size+=chunk.length)>maxBytes)invalid('下载超过 32 MB，请使用单个技能包');chunks.push(chunk);}
      const buf=Buffer.concat(chunks);
      if(buf.subarray(0,2).toString()==='PK')return unpack(buf,subdir);
      if(!/\/skill\.md$/i.test(url.pathname)||/^\s*</.test(utf8(buf)))invalid('请提供 ZIP、SKILL.md 原文或 GitHub 技能目录地址');
      return new Map([['SKILL.md',buf]]);
    }
    invalid('重定向过多');
  }catch(e){if(e instanceof HttpError)throw e;invalid('无法下载技能，请检查公网 HTTPS 地址或上传 ZIP');}
}
