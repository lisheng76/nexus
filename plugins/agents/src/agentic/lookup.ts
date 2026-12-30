// Route only self-contained lookups. Research, local data and deliverables keep the full tool set.
export function quickLookup(text:string) {
  const q=text.trim();
  if (q.length>100 || /[\n;；]|文件|写入|保存|生成|制作|编写|开发|转发|发给|做成|下载|导出|上传|发送|报告|整理成|代码|脚本|执行|命令|运行|调试|部署|工作区|记忆|技能|笔记|本地|我的|之前|上面|附件|数据库|日志|工具|插件|配置|监控|持续|等待|轮询|多源|多个来源|多家|对比|比较|分析|深入|核实|核查|验证|交叉|逐条|不要|禁止|无需|别搜|朗读|改进|修复|排查|调用|订阅|翻译|表格|分别|然后|并且|MCP|report|file|script|compare|research|monitor|verify|pdf|excel|ppt|word/i.test(q)) return false;
  return /^(?:请|麻烦)?(?:帮我)?(?:搜索一下|搜一下|搜搜|搜索|联网查|网上查|上网搜|联网搜|搜一搜|web search|search the web)/i.test(q)
    || /(?:新闻|最新消息|要闻|快讯|天气|实时行情|最新进展|最新价格|latest news)(?:有哪些|是什么|怎么样|如何|情况|内容|吗)?[？?。！!]*$/i.test(q)
    || !!bulletinDate(q);
}

export function simpleRead(text:string) {
  if (/^(?:请)?(?:列出|查看|列一下|显示)(?:当前|根)?(?:工作区|目录)(?:下|中|里|的|所有|全部|文件|列表|目录)*[。？?]?$/.test(text)) return 'list_dir';
  if (/^(?:请)?(?:读取|查看|显示|读一下)\s*(?:文件\s*)?[\w./-]+\.[a-z0-9]+(?:的内容)?[。？?]?$/i.test(text)) return 'read_file';
}

// A dated query needs dated evidence. Avoid matching a year buried in a URL or page footer.
export function rankResults(request:string,output:string,now=Date.now()) {
  const episode=bulletinDate(request,now);
  const day=episode || request.match(/\b(20\d{2})[-年/.](\d{1,2})[-月/.](\d{1,2})日?/)?.slice(1).map(s=>s.padStart(2,'0')).join('')
    || (/今天|今日|今晚|昨天|昨日/.test(request)?bulletinDate((/昨/.test(request)?'昨天':'今天')+'新闻联播',now):undefined);
  const topic=request.toLowerCase().replace(/请|帮我|搜索一下|搜一下|查一下|联网|网上|上网|搜索|查询|查查|搜一搜|搜搜|搜|查|一下|一条|最新|消息|新闻(?!联播)|今天|今日|今晚|昨天|昨日|关于|内容|主要|有哪些|是什么|怎么样|的|latest news|search the web|web search|20\d{2}[-年/.]\d{1,2}[-月/.]\d{1,2}日?/g,' ');
  const words=episode?['新闻联播']:topic.match(/[a-z0-9]+|[\u4e00-\u9fff]+/g) || [];
  const terms=new Set(words.flatMap(w=>/^[\u4e00-\u9fff]{3,}$/.test(w)?Array.from({length:w.length-1},(_,i)=>w.slice(i,i+2)):[w]));
  const [source,...items]=output.split(/\n(?=Title: )/);
  const ranked=items.map(item=>{
    const text=item.replace(/^URL:.*$/gm,'').toLowerCase();
    const title=text.split('\n',1)[0];
    const fullDate=/(20\d{2})[-年/.]?(\d{1,2})[-月/.]?(\d{1,2})日?(?!\d)/;
    const explicit=title.match(fullDate) || text.match(fullDate);
    const short=title.match(/(\d{1,2})月(\d{1,2})日/);
    const age=text.match(/\b(\d{1,5})\s*(天|小时|分钟)\s*之?前/);
    const relative=age ? new Date(now+28800000-Number(age[1])*(age[2]==='天'?86400000:age[2]==='小时'?3600000:60000)).toISOString().slice(0,10).replaceAll('-','') : undefined;
    const dated=explicit?.slice(1).map(s=>s.padStart(2,'0')).join('') || relative || (/刚刚|今天|今日/.test(text)?bulletinDate('今天新闻联播',now):/昨天|昨日/.test(text)?bulletinDate('昨天新闻联播',now):undefined);
    const timely=(!episode || title.includes('新闻联播')) && (!day || (day===dated && (!short || day.endsWith(short[1].padStart(2,'0')+short[2].padStart(2,'0')))));
    const score=terms.size?[...terms].filter(t=>text.includes(t)).length/terms.size:1;
    return {item,score,timely};
  }).filter(r=>r.timely && r.score>=0.65 && /^URL: https?:\/\//m.test(r.item)).sort((a,b)=>b.score-a.score);
  return ranked.length ? [source,...ranked.slice(0,4).map(r=>r.item.trim())].join('\n') : '';
}

export function bulletinDate(text:string,now=Date.now()) {
  const match=text.trim().match(/^(?:请|麻烦)?(?:帮我)?(?:查一下|搜索一下|搜一下|看一下|查查|搜索|查|看看|告诉我)?\s*(今天|今日|今晚|昨天|昨日|前天|\d{4}年\d{1,2}月\d{1,2}日|\d{8})的?\s*(?:央视)?《?新闻联播》?(?:的)?(?:主要内容|内容|节目单|主要新闻|有哪些内容|讲了什么|有哪些新闻|要闻|摘要)?[？?。！!\s]*$/);
  if (!match) return;
  const when=match[1];
  if (/^\d/.test(when)) {
    const day=when.replace(/(\d{4})年(\d+)月(\d+)日/,(_,y,m,d)=>y+m.padStart(2,'0')+d.padStart(2,'0'));
    const iso=day.slice(0,4)+'-'+day.slice(4,6)+'-'+day.slice(6);
    const date=new Date(iso);
    return Number.isFinite(+date) && date.toISOString().startsWith(iso) ? day : undefined;
  }
  const offset=when==='前天'?2:/昨/.test(when)?1:0;
  return new Date(now+(8-24*offset)*3600000).toISOString().slice(0,10).replaceAll('-','');
}

export async function bulletin(day:string,signal:AbortSignal) {
  const url=`https://tv.cctv.com/lm/xwlb/day/${day}.shtml`;
  const res=await fetch(url,{signal,redirect:'error'});
  if (!res.ok) { await res.body?.cancel(); return; }
  const html=await res.text();
  const date=day.slice(0,4)+'/'+day.slice(4,6)+'/'+day.slice(6);
  const headlines=new Set<string>();
  let episode='';
  for (const [tag] of html.matchAll(/<a\s[^>]+>/gi)) {
    const href=tag.match(/\shref="(https:\/\/tv\.cctv\.(?:com|cn)\/\d{4}\/\d\d\/\d\d\/VIDE\w+\.shtml)"/i)?.[1];
    const title=tag.match(/\stitle="([^"<>]{1,200})"/i)?.[1];
    if (!href?.includes('/'+date+'/') || !title) continue;
    if (title.startsWith('《新闻联播》 '+day)) episode=href;
    if (title.startsWith('[视频]')) headlines.add(title.slice(4).replace(/[\\`*_\[\]]/g,'\\$&'));
  }
  if (!episode || !headlines.size) return;
  return `**${date.replaceAll('/','-')}《新闻联播》**（北京时间）\n\n`+
    [...headlines].map((title,i)=>`${i+1}. ${title}`).join('\n')+`\n\n[央视网完整节目](${episode})`;
}

// Compare evidence across paraphrases and result reordering, independently of call arguments.
export function evidence(name:string,output:string) {
  if (name==='web_search') {
    const links=[...output.matchAll(/^URL:\s*(https?:\/\/\S+)/gm)].map(m=>m[1].split('#')[0]);
    if (links.length) return links;
  }
  return [output.trim()];
}
