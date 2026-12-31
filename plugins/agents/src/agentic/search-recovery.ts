// Only follow public article IDs from search results. Never forward cookies,
// query strings, redirects, model-provided hosts or arbitrary paths.
function articleUrl(raw:string){
  const ticket=raw.match(/^https?:\/\/touch\.piao\.qunar\.com\/touch\/detail_(\d{3,12})\.html(?:[?#].*)?$/);
  if(ticket)return `https://touch.piao.qunar.com/touch/detail_${ticket[1]}.html`;
  const sohu=raw.match(/^https?:\/\/(?:www|m)\.sohu\.com\/a\/(\d{4,14}_\d{3,14})\/?(?:[?#].*)?$/);
  if(sohu)return `https://www.sohu.com/a/${sohu[1]}`;
  const paper=raw.match(/^https?:\/\/m\.thepaper\.cn\/baijiahao_(\d{5,14})(?:[?#].*)?$/);
  if(paper)return `https://m.thepaper.cn/baijiahao_${paper[1]}`;
}

async function readArticle(url:string,signal:AbortSignal){
  const r=await fetch(url,{signal,redirect:'error',credentials:'omit'});
  if(r.status!==200 || !/^text\/html\b/i.test(r.headers.get('content-type')||'')){
    await r.body?.cancel();return '';
  }
  const reader=r.body?.getReader();if(!reader)return '';
  let html='',bytes=0;const decoder=new TextDecoder();
  for(;;){
    const {done,value}=await reader.read();if(done)break;
    bytes+=value.length;if(bytes>1024*1024){await reader.cancel();return '';}
    html+=decoder.decode(value,{stream:true});
  }
  html+=decoder.decode();
  const clean=(s:string)=>s.replace(/<[^>]*>/g,' ').replace(/&nbsp;|\s+/g,' ').trim();
  const title=clean(html.match(/<title[^>]*>([^<]{1,240})<\/title>/i)?.[1]||'');
  if(url.startsWith('https://touch.piao.qunar.com/')&&title.includes('门票')){
    const main=html.split(/class=["']mp-recommend|猜你喜欢|附近景点/)[0];
    const text=clean(main.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi,'').replace(/&yen;|&#165;/gi,'¥').replace(/&#x[\da-f]+;/gi,' ')).slice(0,2300);
    if(!/成人票.{0,100}¥\s*\d/.test(text))return '';
    return `Title: ${title}\nURL: ${url}\n${text}`;
  }
  const body=html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1];
  if(!body||!title||/验证码|安全验证/.test(title))return '';
  const lines=body.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi,'')
    .split(/<\/p>|<br\s*\/?>|<\/li>/i).map(clean).filter(s=>s&&!/^(?:Title|URL|Published|Author):/.test(s));
  return `Title: ${title}\nURL: ${url}\n${lines.join('\n').slice(0,8500)}`;
}

export function articleRecovery(){
  const seen=new Set<string>();
  return async (text:string,topic:string,signal:AbortSignal,requireList=false,ticket=false)=>{
    const relevant=(title:string)=>title.includes(topic)||(ticket && topic.length>=5 && title.includes(topic.slice(2)));
    const urls:string[]=[];
    for(const [,title,raw] of text.matchAll(/^Title: ([^\n]+)\nURL: (https?:\/\/\S+)/gm)){
      const url=articleUrl(raw);
      if(!url||seen.has(url)||!relevant(title)||seen.size>=4)continue;
      if(requireList && !/公示|名单|评选结果|获评|名小吃获/.test(title))continue;
      seen.add(url);urls.push(url);if(urls.length===2)break;
    }
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(2500)]);
    const pages=await Promise.all(urls.map(url=>readArticle(url,deadline).catch(()=>'')));
    return pages.filter(page=>relevant(page.split('\n')[0]));
  };
}

// A heading with a number proves nothing. Preserve complete, distinct rows
// from a single named list, including different vendors of the same dish.
export function listedRows(page:string,count:number){
  const lines=page.split('\n').map(s=>s.trim());
  const start=lines.findIndex(s=>/^(?:公示|获评|获奖|入选|推荐)?名单[：:]?$/.test(s));
  if(start<0)return [];
  const rows:string[]=[];
  for(const line of lines.slice(start+1)){
    if(!line||/^[一二三四五六七八九十]+、.{1,12}类$/.test(line))continue;
    if(/^(编辑|责编|来源|扫码|返回|记者|声明|注[：:]|原标题)/.test(line))break;
    if(!/^[\u4e00-\u9fff\dA-Za-z （）、·()．.\-]{2,60}$/.test(line))return [];
    rows.push(line);
  }
  return rows.length===count && new Set(rows).size===count?rows:[];
}

export function listReceipt(pages:string[],count:number){
  for(const page of pages){
    const [title,link]=page.split('\n',2);
    if(!/小吃|美食|特色菜/.test(title)||!link?.startsWith('URL: https://'))continue;
    let url:URL;try{url=new URL(link.slice(5));}catch{continue;}
    if(url.username||url.password||/[<>`\s]/.test(link.slice(5)))continue;
    const rows=listedRows(page,count);
    if(!rows.length)continue;
    const date=page.match(/20\d\d年\d{1,2}月\d{1,2}日/)?.[0]||'';
    return `按${date}原文名单列出 ${rows.length} 条，同名菜品按原文分别保留。\n\n`+rows.map((s,i)=>`${i+1}. ${s}`).join('\n')+'\n\n来源：'+url.href;
  }
  return '';
}

export function sparseList(request:string,items:string[]){
  if(!/有哪些|还有什么|有什么/.test(request)||items.length!==1)return false;
  const body=items[0].split('\n').slice(2).join('\n').replace(/^(Published|Author|Highlights):.*$/gm,'');
  return !/[、；]|\n.{2,35}\n.{2,35}\n/.test(body);
}
