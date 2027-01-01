// Public directory lookups can be answered from several pages. Only take a
// value from the line that labels it and only from a page for this subject.
const fields=[
  {label:'地址',ask:/详细地址|地址|具体位置/,value:/(?:详细地址|地址|位置|位于|坐落于)[：: ]*([\u4e00-\u9fffA-Za-z0-9（）() -]{3,50}(?:路|街|巷|镇|村|区|号|广场|大厦|道)[\u4e00-\u9fff0-9-]{0,14})/},
  {label:'电话',ask:/咨询电话|联系电话|客服电话|电话/,value:/(?:咨询电话|联系电话|客服电话|电话|热线)[：: ]*((?:[（(]?0\d{2,3}[）)]?[- ]?\d{7,8}|400[- ]?\d{3}[- ]?\d{4}|1[3-9]\d{9})(?:[-转]\d{1,6})?)(?!\d)/},
  {label:'开放时间',ask:/开放时间|营业时间|开放时段/,value:/(?:开放时间|营业时间|开放时段|每日|每天)[：: ]*((?:\d{1,2}[:：]\d\d|\d{1,2}点)\s*(?:[-~—～至到])\s*(?:\d{1,2}[:：]\d\d|\d{1,2}点)|24小时营业|全天开放|暂停开放)/},
  {label:'门票',ask:/门票价格|门票多少钱|门票|票价|入园费/,value:/(?:门票价格|成人票|全票|入园费|门票|票价)[：: 为每人]*((?:[¥￥]\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*元|免费)(?:起|\/人)?)(?![\d.])/},
  {label:'官网',ask:/官网|官方网站/,value:/(?:官网|官方网站)[：: ]*(https?:\/\/[a-zA-Z0-9.-]+(?:\/[a-zA-Z0-9_./-]*)?)/},
];
export function factChecklist(request:string){
  if(request.length>80||/周末|节假日|现在|现场|今日|今天|明天|夜场|儿童|老人|学生|最新|实时|我的|个人|帐号|账号|密码|身份证|\d{6}|文件|脚本|代码|MCP|记忆|技能|发送|写入|整理成|比较|对比|多个|哪些|附近|这家|那家|以上|上面|刚才|之前|不联网|不要|禁止|仅从|不用|无需|离线|[\n@]/i.test(request))return;
  const asks=fields.filter(f=>f.ask.test(request));
  if(asks.length<2)return;
  const q=request.replace(/^(?:请问|麻烦|请|帮我|联网|搜索|查询|查一下|查查|查|给我|提供|列出|一下|看看|找一下|\s)+/,'');
  const start=Math.min(...asks.map(f=>q.search(f.ask)));
  const subject=q.slice(0,start).replace(/[的 ，,、]+$/,'');
  if(!/^[\u4e00-\u9fffA-Za-z0-9·]{2,22}$/.test(subject)||!/馆|博物院|园|景区|温泉|公司|医院|大学|酒店|中心|乐场|剧院|城堡|大厦|车站|机场|滑雪场|图书馆|纪念堂|寺|古镇/.test(subject)||/以及|分别|和|与|还有|携程|美团|官方$/.test(subject))return;
  let rest=q.slice(start);
  for(const f of asks)rest=rest.replace(f.ask,'');
  if(rest.replace(/分别|以及|是多少|是什么|多少|和|与|及|还有|的|是|[？?，、。！!,\s]/g,''))return;
  const records=new Map<string,{value:string;url:string}[]>();
  const wanted=asks.map(f=>f.label);
  function collect(text:string,failed:boolean){
    if(failed)return;
    for(const [,title,url,body] of text.matchAll(/^Title: ([^\n]+)\nURL: (https?:\/\/[^\s<>`]+)\n([\s\S]*?)(?=\nTitle: |(?![\s\S]))/gm)){
      if(!title.includes(subject)||/周边|附近|排行榜|攻略合集/.test(title))continue;
      try{const link=new URL(url);if(link.username||link.password)continue;}catch{continue;}
      for(const f of asks)for(const line of body.split(/[。；\n]/)){
        if(/已过期|旧址|曾用|已失效|活动结束|已下架|过往|原价|仅限|优惠票|儿童票|学生票/.test(line))continue;
        const value=line.match(f.value)?.[1]?.trim().replace(/^为/,'');if(!value)continue;
        if(f.label==='地址'&&!/(?:街|路|号|村|镇|巷|大道|大厦|广场)/.test(value))continue;
        if(f.label==='开放时间'&&(/周[一二三四五六日天]|节假日|冬季|夏季|旺季|淡季|闭馆/.test(line)||[...value.matchAll(/(\d{1,2})[:：](\d\d)/g)].some(([,h,m])=>+h>24||+m>59||(+h===24&&+m!==0))))continue;
        if(f.label==='官网'&&!line.includes(subject)&&!title.includes('官网')&&!title.includes('官方网站'))continue;
        const prior=records.get(f.label)||[];
        const normalize=(s:string)=>f.label==='地址'?s.replace(/^中国/,'').replace(/^[\u4e00-\u9fff]{2,3}省/,'').replace(/\s/g,''):f.label==='电话'?s.replace(/[（）() -]/g,''):s.replace(/：/g,':').replace(/[~—～至到]/g,'-').replace(/\s/g,'');
        if(prior.length>=2||prior.some(x=>normalize(x.value)===normalize(value)))continue;
        records.set(f.label,[...prior,{value,url}]);
      }
    }
  }
  const missing=()=>wanted.filter(k=>records.get(k)?.length!==1);
  return {subject,collect,first:subject+' '+wanted.join(' '),next:()=>`${subject} ${missing().join(' ')} 官方 公告`,missing,
    result(){return `${subject}（公开页面所列信息）\n\n`+wanted.map(k=>{
      const rows=records.get(k)||[];
      return `- ${k}　`+(!rows.length?'未核实':(rows.length>1?'来源不一致，尚未核实。':'')+rows.map(r=>`${r.value} [来源](<${r.url}>)`).join('、'));
    }).join('\n');},total:wanted.length};
}
