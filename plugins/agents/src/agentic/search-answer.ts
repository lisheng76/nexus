// Resolve relative dates once per task, including Sunday and year boundaries.
export function weekendDates(request:string,now=Date.now()){
  const match=request.match(/(下|本|这个|这)?(?:个)?周末/);
  if(/上个?周末|每个?周末|周末通常|平时和周末|平日和周末/.test(request))return;
  if(!match)return;
  const local=new Date(now+8*3600000);
  const offset=5-(local.getUTCDay()+6)%7+(match[1]==='下'?7:0);
  return [offset,offset+1].map(n=>new Date(+local+n*86400000).toISOString().slice(0,10));
}

function rows(text:string){
  return [...text.matchAll(/^Title: ([^\n]+)\nURL: (https?:\/\/[^\s<>`]+)\n([\s\S]*?)(?=\nTitle: |(?![\s\S]))/gm)].map(([,title,url,body])=>({title,url,body:body.replace(/^(?:Published|Author):.*$/gm,'').replace(/^Highlights:\s*/gm,'').trim()}));
}

// Bind each amount to a room or property on the same line. Never use the
// next hotel's rate, an extra bed or a ticket as the requested room price.
export function roomRates(text:string,entity:string){
  const rates=new Map<string,{value:number;label:string;url:string;line:string}>();
  for(const {title,url,body} of rows(text)){
    const property=title.includes(entity)&&/酒店|宾馆|民宿|住宿|客栈/.test(title);
    for(const line of body.split(/[\n。；;]|(?=TOP\d+)/i)){
      if(!line.includes(entity)&&!property)continue;
      for(const m of line.matchAll(/(?:[¥￥]\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*元)(?:\s*\/\s*[间晚])?\s*(起)?/g)){
        const before=line.slice(0,m.index).trim().slice(-60);
        const after=line.slice(m.index!+m[0].length).trim().slice(0,12);
        if(/加床|早餐|押金|停车|门票|餐费|接送|人均|每人|套餐|团购券|优惠券|立减|折扣|多晚|[二两三四五六七八九\d]晚连住/.test(before.slice(-12))||/^(?:\/人|每人|加床|早餐|门票|套餐|代金券)/.test(after))continue;
        const room=before.match(/(大床房|双床房|标准间|标间|套房|别墅[一二三四五六七八九十\d]?楼?|客房|房价|每晚|住宿费|房型|酒店价格|酒店|宾馆|民宿|客栈)\s*[,，]?\s*(?:价格|参考价|只要|为|低至)?\s*[：:]?\s*$/)?.[1];
        const value=Number(m[1]??m[2]);
        if(!(value>0)||(!room && !/^(?:元)?\/?(?:晚|间)/.test(after) && !(property&&m[3]&&!before)))continue;
        const label=(room&&!/房价|酒店|住宿费|房型|每晚|宾馆|民宿|客栈/.test(room)?room:'客房')+` ${value} 元${m[3]?'起':''}`;
        const season=(title+' '+line).match(/20\d\d年?(?:元旦|春节|国庆|五一|暑期|寒假)/)?.[0];
        const bundle=/含|包括|赠送/.test(after)&&/餐|门票|温泉/.test(after);
        const labeled=(season?season+' ':'')+label+(bundle?'（含附加项目的套餐价）':'');
        const key=labeled+(line.match(/20\d\d[年./-]\d{1,2}[月./-]\d{1,2}/)?.[0]||'');
        if(!rates.has(key))rates.set(key,{value,label:labeled,url,line});
      }
    }
  }
  return [...rates.values()];
}

export function datedRate(line:string,dates:string[]){
  const date=line.match(/(?:入住(?:日期)?|住宿日期|房价日期|适用日期)\s*[:：]?\s*(20\d\d)[年./-](\d{1,2})[月./-](\d{1,2})(?!\d)/);
  const iso=date?.slice(1).map(v=>v.padStart(2,'0')).join('-');
  return iso&&dates.includes(iso)?iso:'';
}

export function rateAnswer(topic:string,entity:string,text:string,dates?:string[]){
  const found=roomRates(text,entity);
  if(!found.length)return;
  const dated=dates?found.filter(r=>datedRate(r.line,dates)):[];
  const list=dated.length?dated:found;
  const prefix=dates?`${dates[0]}（周六）至 ${dates[1]}（周日）${dated.length?'，以下为页面列出的对应日期报价。':'的实时房价尚未核实。'}\n\n`:'';
  return prefix+`${topic}的公开参考报价${dated.length?'':'（可能包含历史价格）'}\n\n`+list.slice(0,4).map(r=>`- ${dated.length?datedRate(r.line,dates!)+' ':''}${r.label} [来源](<${r.url}>)`).join('\n')+'\n\n各房型、入住日期及含餐条件不同，实际价格以预订页为准。';
}

export function adultTicket(topic:string,text:string){
  for(const {body,url} of rows(text)){
    if(!/^https:\/\/touch\.piao\.qunar\.com\/touch\/detail_\d+\.html$/.test(url))continue;
    for(const line of body.split('。')){
      const ticket=line.match(/^([\u4e00-\u9fff]{2,32}(?:成人票|大小同价)) ¥(\d+(?:\.\d+)?)(?:$|\s)/);
      if(ticket&&ticket[1].includes(topic)&&!/联票|套票|夜场|特惠|双人|儿童|学生|优待/.test(ticket[1]))return `${ticket[1]}的页面参考价为 **${ticket[2]} 元**。具体日期的余票和价格以预订页为准。\n\n${url}`;
    }
  }
}

export function tripFacts(body:string){
  const duration=body.match(/(?:建议|游玩|游览|用时|时长)[^。\n]{0,8}?(\d+(?:\.\d+)?(?:\s*[-~至–]\s*\d+(?:\.\d+)?)?\s*小时)/)?.[1];
  const open=body.split(/[。；！\n]/).filter(s=>!/暂停|关闭|维修|不开放|未开放|没有|停运/.test(s)).join('。');
  const activities=[...new Set(open.match(/室内(?:外)?温泉|室外温泉|露天温泉|泡池|游泳馆|儿童水寨|儿童戏水区|小鱼温泉|游泳池|步道|展厅|观景台|索道|游船|博物馆|古街|漂流|缆车|花海|瀑布/g)||[])];
  const hours=body.match(/(?:开放时间|营业时间|全年|1月0?1日[-至]12月31日)[ ：:]*?(\d{1,2}:\d\d\s*[-至~]\s*\d{1,2}:\d\d)/)?.[1];
  return {duration,activities,hours,usable:!!duration||activities.length>=2||!!hours};
}

// Check quoted facts, leaving proposed times and itinerary estimates to the
// planner. Dates, links and page metadata are not evidence for a price.
export function unsupportedFacts(answer:string,evidence:string){
  const values=(s:string)=>{
    const facts=new Set<string>();
    const clean=s.replace(/https?:\/\/\S+/g,'').replace(/[*`]/g,'').replace(/(?<=\d),(?=\d{3})/g,'').replace(/公里/g,'千米');
    for(const m of clean.matchAll(/[¥￥]\s*(\d+(?:\.\d+)?)|(?<![\d.])(\d+(?:\.\d+)?)\s*(元(?!旦)|千米|米|路公交|分钟|小时)|\b(0\d{2,3}[- ]?\d{7,8})\b/g)){
      if(m[4])facts.add(m[4].replace(/[- ]/g,''));
      else facts.add(Number(m[1]??m[2])+(m[3]||'元'));
    }
    return facts;
  };
  const known=values(evidence.replace(/^(?:URL|Published|Author):.*$/gm,''));
  return [...values(answer)].filter(k=>!known.has(k));
}

// A schedule is a recommendation. Its facts come from the selected pages.
export function dayPlan(topic:string,text:string){
  const evidence=rows(text).filter(r=>tripFacts(r.body).usable);
  if(!evidence.length)return;
  const {duration,activities,hours}=tripFacts(evidence.map(r=>r.body).join('\n'));
  const a=activities.slice(0,2).join('、'),b=activities.slice(2,4).join('、');
  const details=[duration&&`建议游玩 ${duration}`,hours&&`页面列出的开放时段为 ${hours}`].filter(Boolean).join('，');
  return `**${topic}一日游建议**\n\n${details?details+'。\n\n':''}`+
    `- 上午到达后先确认当天开放项目，${a?'优先体验'+a:'先游览最感兴趣的区域'}。\n`+
    `- 中午安排用餐和休息，提前确认能否离场再入园。\n`+
    `- 下午${b?'可选'+b:'按体力补游上午未体验的项目'}，预留返程时间，不必待到闭园。\n\n`+
    `以上顺序是建议，出发前请确认当日营业时间和返程交通。\n\n参考资料：${[...new Set(evidence.map(r=>r.url))].slice(0,3).join(' ')}`;
}
