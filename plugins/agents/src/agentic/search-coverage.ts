import {weekendDates,datedRate,adultTicket,roomRates} from './search-answer.js';

const iso=(now:number,offset=0)=>new Date(now+28800000+offset*86400000).toISOString().slice(0,10);
const clean=(s:string)=>s.replace(/^(?:URL|Published|Author|搜索来源)[:：].*$/gm,'').replace(/\s+/g,' ');
const pages=(text:string)=>text.split(/(?=^Title: )/m).filter(s=>s.startsWith('Title: ')&&/^URL: https?:\/\//m.test(s));

// Each forecast row owns its values only until the next date. Never combine
// a publication date, another day's temperatures and a relative headline.
export function forecastPlan(request:string,now=Date.now()){
  const q=request.trim().replace(/^(?:请问|麻烦|请|帮我|查一下|查询|看看|搜索)+/,'').replace(/[，,、\s]/g,'')
    .replace(/^((?:辽宁|吉林|黑龙江|河北|山西|山东|江苏|浙江|安徽|福建|江西|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|台湾|内蒙古|广西|西藏|宁夏|新疆)省?)(今天|今日|明天|后天)(?=[\u4e00-\u9fff]{2,5}的?天气)/,'$2$1');
  const m=q.match(/^(今天|今日|明天|后天|昨天|(?:下|这|本)?个?周末)?([\u4e00-\u9fff]{2,10}?)(?:的)?(今天|今日|明天|后天|昨天|(?:下|这|本)?个?周末)?(?:的)?(天气(?:预报)?|气温|有雪|下雪|有雨|下雨)(?:怎么样|情况|如何|多少度|是多少|吗)?[？?。！]*$/);
  if(!m||m[1]&&m[3]||/这周|本周|下周|未来|历史|附近|这里|当地|查|天气|气温|穿衣|比较|和|与|哪个|预报|周末|今天|明天|昨天|后天|现在|目前|实时|最近|会|是否|可能|告诉|想知道|周[一二三四五六日天]/.test(m[2]))return;
  const topic=m[2].replace(/^(?:辽宁|吉林|广东|浙江|江苏|四川|河南|河北|山东|湖南|湖北)省?(?=.{2})/,'').replace(/^(.{2,})市$/,'$1');
  const when=m[1]||m[3]||'今天';
  const dates=weekendDates(when,now)||[iso(now,when==='明天'?1:when==='后天'?2:when==='昨天'?-1:0)];
  const condition=/雨|雪/.test(m[4]);
  const temperatureOnly=m[4]==='气温';
  const precipitation=m[4].includes('雪')?'雪':'雨';
  const query=`${m[2]}天气预报 ${dates.join(' ')} 中央气象台 最高气温 最低气温`;
  const authority=(s:string)=>Number(/^URL: https?:\/\/(?:[\w-]+\.)*(?:nmc\.cn|weather\.com\.cn|cma\.gov\.cn)\//m.test(s));
  function extract(text:string){
    const found=new Map<string,{summary:string;url:string;complete:boolean}>();
    for(const page of pages(text).sort((a,b)=>authority(b)-authority(a))){
      const url=page.match(/^URL: (https?:\/\/[^\s<>`]+)/m)?.[1];
      const title=page.split('\n',1)[0];
      if(!url || !title.includes(topic) || !/天气|气温|预报|气象/.test(title))continue;
      const body=clean(page.replace(/^Title:.*$/m,''));
      const published=page.match(/^Published: (20\d\d-\d\d-\d\d)/m)?.[1];
      if(published&&published<iso(now,-2))continue;
      if(/发布时间|更新时间|发布于|更新[：:]/.test(body) && /(?:发布时间|更新时间|发布于|更新)[：: ]*20\d\d/.test(body)){
        const issued=body.match(/(?:发布时间|更新时间|发布于|更新)[：: ]*(20\d\d)[年/-](\d{1,2})[月/-](\d{1,2})/);
        if(issued&&issued.slice(1).map(v=>v.padStart(2,'0')).join('-')<iso(now,-2))continue;
      }
      const markers=[...body.matchAll(/(?<![\d.-])(?:(20\d\d)[年/-])?(0?[1-9]|1[0-2])[月/-](0?[1-9]|[12]\d|3[01])(?:日|号)?(?!\d|\s*[°℃])/g)];
      let year=0,lastMonth=0;
      for(const [i,mark] of markers.entries()){
        const month=+mark[2];
        if(mark[1])year=+mark[1];else if(year&&lastMonth===12&&month===1)year++;
        lastMonth=month;
        const date=dates.find(d=>(!year||+d.slice(0,4)===year)&&+d.slice(5,7)===month&&+d.slice(-2)===+mark[3]);
        if(!date)continue;
        if(/(?:更新|发布|发布时间|更新时间)[：: ]*$/.test(body.slice(0,mark.index)))continue;
        const row=body.slice(mark.index!+mark[0].length,markers[i+1]?.index).slice(0,150);
        if(/^(?:\s*逐小时|\s*\d\d?:\d\d)|体感温度.{0,5}℃.*体感温度/.test(row))continue;
        const weekday=row.match(/^\s*(?:周|星期)([日天一二三四五六])/);
        if(weekday && '日一二三四五六'[new Date(date).getUTCDay()]!==weekday[1].replace('天','日'))continue;
        const temperatures=[...row.matchAll(/(?<![\d.])(-?\d{1,2}(?:\.\d+)?)\s*(?:℃|°C?|度(?!假)|(?=\s*[/~至～]\s*-?\d+\s*[℃°]))/g)].map(t=>Number(t[1])).slice(0,2);
        const sky=[...new Set(row.match(/(?:大|中|小|阵|暴|雷阵)?(?:雨夹雪|雨|雪)|多云|晴|阴|雾|霾/g)||[])];
        if(!temperatures.length || condition&&!sky.length || temperatures.some(n=>n < -90||n>60))continue;
        const summary=[sky.join('转'),temperatures.sort((a,b)=>a-b).join('～')+'℃'].filter(Boolean).join('，');
        const complete=temperatures.length===2 && (!!sky.length||temperatureOnly);
        if(!found.has(date)||complete&&!found.get(date)!.complete)found.set(date,{summary,url,complete});
      }
    }
    return found;
  }
  function conflict(text:string){
    const readings=new Map<string,string>();
    for(const page of pages(text))for(const [date,value] of extract(page)){
      if(!value.complete)continue;
      if(readings.has(date)&&readings.get(date)!==value.summary)return true;
      readings.set(date,value.summary);
    }
    return false;
  }
  return {topic,location:m[2],condition:m[4],dates,query,extract,conflict,answer(text:string){
    const found=extract(text);
    if(!found.size)return '';
    return `${topic}天气预报（北京时间）\n\n`+dates.map(d=>{
      const day=found.get(d);
      const conclusion=condition&&day?.complete?(day.summary.includes(precipitation)?`预报有${precipitation}，`:`预报未显示降${precipitation}，`):'';
      return `- ${d} `+(day?`${conclusion}${day.summary}${day.complete?'':'（仅部分数据）'} [来源](<${day.url}>)`:'尚未核实');
    }).join('\n')+(conflict(text)?'\n\n不同来源的预报有差异，以上按所列来源逐日列出。':'');
  }};
}

// Coverage is evaluated on source text, never the generated answer. A partial
// hit remains available while the next provider or query fills a specific gap.
export function searchCoverage(request:string,now=Date.now()){
  if(/\bmcp\b|技能|脚本|命令|按步骤|查阅|研究|文件|使用工具|帮我买|帮我订|帮我预订/i.test(request))return;
  if(request.length>90||/不联网|离线|不搜索|不要|文件|代码|脚本|生成|绘制|工作区|密码|账号|邮箱|密钥|我的|手机|\d{7,}|分析|调研|报告|规划|分别|逐一|多个来源|交叉|对比|然后|执行|下单购买|token|@|https?:|[\n;；]/i.test(request))return;
  const forecast=forecastPlan(request,now);
  const dates=weekendDates(request,now);
  const onsite=/(?:现场|窗口|柜台|到店|线下)/.test(request)&&/门票|票价|入园费/.test(request);
  const ticket=/现在|当前|今天|今日|最新/.test(request)&&/门票|票价|入园费/.test(request);
  const room=dates&&/酒店|宾馆|民宿|住宿/.test(request)&&/房价|价格|多少钱|报价/.test(request);
  const coach=/教练|私教/.test(request)&&/收费|价格|多少钱|费用/.test(request)&&!/月卡|年卡|集训|培训班|训练营|几天|多日|包天/.test(request);
  const channel=/联票|套票/.test(request)&&/哪里买|在哪买|怎么买|购买渠道|哪儿买|哪里购/.test(request);
  const locality=request.replace(/^(?:帮我|请|查一下|查询|搜索)+/,'').split(/滑雪|温泉|教练|私教|联票|套票/)[0];
  const offer=request.match(/(携程|去哪儿|美团|同程)\s*(\d{1,4})元.*票.*(?:今天|今日).*(?:买|订|在售)/);
  const venue=request.match(/([\u4e00-\u9fff]{2,10}?(?:温泉|景区|公园|滑雪场|乐园|博物馆|寺))/)?.[1].replace(/^(?:帮我|请|查一下|查询|搜索)+/,'');
  if(!forecast&&!onsite&&!ticket&&!room&&!coach&&!channel&&!offer)return;
  if(!forecast&&/推荐|行程|攻略|路线|预算|估算|合计|总计|加起来|开放时间|营业时间|以及|并且|还要|酒店.*门票|门票.*酒店/.test(request))return;
  const family=forecast?'forecast':offer?'offer':onsite?'onsite':room?'datedRoom':coach?'lesson':channel?'bundle':'liveTicket';
  const focus=offer?`${offer[1]}${offer[2]}元票今日是否可订`:onsite?'现场窗口售票价格':ticket?'当前可订票种和售价':room?'入住日期对应的房型报价':coach?'教练单次或按小时收费':channel?'联票当前购买渠道':'逐日天气';
  function gap(text:string){
    if(forecast){
      const found=forecast.extract(text),missing=forecast.dates.filter(d=>!found.get(d)?.complete);
      return missing.length?missing.join(' ')+' 的天气和气温':'';
    }
    const price=/(?:[¥￥]\s*\d+|\d+\s*元|免费)/;
    const hit=pages(text).some(page=>{
      const body=clean(page.replace(/^Title:.*$/m,''));
      if((ticket||onsite||offer)&&venue&&!clean(page).replace(/斯帕/g,'').includes(venue.replace(/斯帕/g,'')))return false;
      const published=page.match(/^Published: (20\d\d-\d\d-\d\d)/m)?.[1];
      if((channel||ticket||onsite||offer)&&published&&published<iso(now,-30))return false;
      if(offer){
        const domain=({'携程':'ctrip.com','去哪儿':'qunar.com','美团':'meituan.com','同程':'ly.com'} as Record<string,string>)[offer[1]];
        const host=page.match(/^URL: https?:\/\/([^/\s]+)/m)?.[1];
        if(host!==domain&&!host?.endsWith('.'+domain))return false;
        const amount=new RegExp(`(?:[¥￥]\\s*${offer[2]}(?![\\d.起])|(?<![\\d.])${offer[2]}元(?!起))`);
        return body.split(/(?=夜场票|成人票|儿童票|日场票|夜场温泉票|标准票|###)|[。；]/).some(row=>row.length<=130&&amount.test(row)&&/今日可订|可订今日|今天可买|今日售罄|今日不可订/.test(row));
      }
      if(/已过期|已经?结束|已下架|停售|活动结束|已售罄/.test(body))return false;
      if((channel||coach) && locality.length>=2 && !clean(page).includes(locality))return false;
      if(room)return roomRates(page,venue||'').some(rate=>datedRate(rate.line,dates!)===dates![0]);
      return body.split(/(?:[。；！]|###|(?=夜场票|日场票|儿童票|标准票))/).some(s=>{
        if(channel)return (!request.includes('温泉')||s.includes('温泉'))&&(!request.includes('滑雪')||/滑雪|冰雪/.test(s))&&/(?:联票|套票).{0,45}(?:扫码购|立即购|购票入口|售票处|小程序|公众号|购票链接)/.test(s)&&/可订今日|正在发售|在售|立即购/.test(s);
        if(!price.test(s))return false;
        if(coach)return /(?:教练|私教)[^，,]{0,16}(?:每小时|小时|每次|单次|一对一)[ ：:收费价格为约]*[¥￥]?\s*\d+\s*元|(?:教练|私教)[^，,]{0,16}\d+元\/(?:小时|次)/.test(s)&&!/日班|走读|住宿班/.test(s);
        if(onsite)return /(?:现场|窗口|柜台|到店|线下)(?:购买|购票|售票|门票|成人票|票价|价|价格|收费|为|每人|[ ：:]){0,6}(?:[¥￥]\s*\d+|\d+\s*元|免费)/.test(s)&&(!ticket||/今日|今天|现行|当前/.test(s)||s.includes(iso(now)));
        return s.length<=140&&/可订今日|今日可订|当天可用|随买随用|今日票价/.test(s)&&/门票|成人票|温泉票|入园费|票价/.test(s)&&!/(?:[¥￥]\s*\d+|\d+元)\s*起/.test(s);
      });
    });
    return hit?'':focus;
  }
  const subject=request.replace(/^(?:请问|帮我|请|查一下|查询|搜索)+/,'').split(/需要|教练|私教|联票|套票|[，,？?。]/)[0];
  const quote=request.match(/现在的票价是(\d+)元吗/)?.[1];
  const first=forecast?.query||(offer&&venue?`${venue} ${offer[1]} ${offer[2]}元 门票 今日可订 预订须知`:ticket&&quote&&venue?`${venue} 门票 ${quote}元 现行票价 官方公告 ${iso(now)}`:subject.length>=2&&coach?`${subject} 教练收费 一对一 元/小时`:subject.length>=2&&channel?`${subject}联票 官方 购票入口 ${iso(now).slice(0,4)}`:'');
  function referenceLinks(text:string,topic:string){
    const target=venue||topic||locality;
    if(target.length<2)return '';
    const links=new Map<string,string>();
    for(const page of pages(text)){
      const title=page.split('\n')[0].slice(7);
      if(!title.includes(target)||!/门票|温泉|滑雪|酒店|教练|票价|预订/.test(title))continue;
      const url=page.match(/^URL: (https?:\/\/[^\s<>`]+)/m)?.[1];
      if(!url)continue;
      let host:string;
      try{host=new URL(url).hostname;}catch{continue;}
      if(!/(?:^|\.)(?:ctrip\.com|qunar\.com|ly\.com|meituan\.com|gov\.cn|tuniu\.com)$/.test(host))continue;
      links.set(host,`[${host}](<${url}>)`);
      if(links.size===2)break;
    }
    return links.size?'\n\n可继续核对的页面（未证实上述条件）　'+[...links.values()].join('、'):'';
  }
  function incomplete(text:string,topic:string,calls:number,leads:string){
    if(forecast)return `未取得${forecast.topic} ${gap(text)}的逐日预报。已查 ${calls} 组关键词，缺少地点和目标日期对应的有效数据。`;
    if(room)return '';
    const reason=offer?'平台起价或其他票种的可订状态不能证明这张票今天可买，请在对应票种下选择今天查看库存。':onsite?'网络起价不能代表现场售价，请以售票窗口当天公示为准。':channel?'历史活动及其他套票不能证明该联票目前仍在售。':coach?'培训班或门票的价格不能作为单次私教报价。':'未找到同时标明可用日期和金额的票种，不能把历史标价当作现价。';
    const reference=topic&&(onsite||ticket)?adultTicket(topic,text):'';
    const advice=coach&&request.includes('滑雪')?'初次滑雪建议先请教练学习制动和转弯，预约时确认课时、人数和雪具是否另收费。':'';
    return `尚未核实${focus}。已检索 ${calls} 组关键词。${reason}${advice}`+(reference?'\n\n'+reference:referenceLinks(text+'\n'+leads,topic));
  }
  const collected:string[]=[],leads:string[]=[];
  return {forecast,focus,family,gap,first,
    collect(text:string,failed:boolean){
      if(!failed)collected.push(text);
      else if(text.includes('[未核实线索')){
        if(forecast&&forecast.extract(text).size)collected.push(text);
        else leads.push(text);
      }
    },
    review(topic:string,calls:number){
      const text=collected.join('\n'),missing=gap(text);
      return {missing,text,answer:()=>forecast?.answer(text)||(missing&&incomplete(text,topic,calls,leads.join('\n')))};
    },
    retry(text:string,topic:string){
    if(forecast)return `${forecast.topic} ${gap(text)} 气象台 七天天气预报`;
    const base=topic||venue||request.replace(/[，,？?。]/g,' ');
    if(offer)return `${venue||''} ${focus} 使用日期 预订限制 ${iso(now)}`;
    if(coach&&subject)return `${subject} 私教 教学价目表 单次 每小时`;
    if(channel&&subject)return `${subject}套票 在售 购买方式 小程序 售票处`;
    return `${base}${room?'酒店房价':onsite?'现场门票':ticket?'门票':''} ${room?dates!.join(' '):ticket||onsite?iso(now):''} ${focus} 官方 ${room?'入住 双床房 大床房':onsite?'门市价 售票处':coach?'一对一 元/小时':channel?'售票处 小程序':'成人票 可订今日'}`.replace(/\s+/g,' ');
  }};
}
