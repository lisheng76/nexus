import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSearch, parseResults, webSearch } from '../plugins/agents/src/agentic/web-search.ts';
import { getMcpPool } from '../plugins/agents/src/agentic/mcp-client.ts';
import { BUILTIN_TOOLS } from '../plugins/agents/src/agentic/builtin-tools.ts';
import { quickLookup,placeLookup,rankResults } from '../plugins/agents/src/agentic/lookup.ts';

const bing = '<li class="b_algo"><h2><a href="https://example.org/a?a=1&amp;b=2"><strong>中文</strong>示例</a></h2><p>结果&#183;摘要</p></li>';
const so = '<h3 class="res-title"><a href="https://www.so.com/link" data-mdurl="https://example.org/b">备用</a></h3><div class="res-comm-con"><p></p><span data-result-summary>正确摘要</span></div>';

test('metadata, navigation and repeated questions cannot settle either search path',async()=>{
  const goal='搜索航天新闻';
  const page=body=>`Title: 航天新闻\nURL: https://example.org/news\nPublished: 2026-12-30\n${body}`;
  for(const body of ['','航天新闻','搜索航天新闻','暂无数据','首页 登录 下一页','2026-12-30','点击查看详情'])assert.equal(rankResults(goal,'source\n'+page(body)),'');
  const search=createSearch([{name:'Exa',run:async()=>page('暂无数据')},{name:'B',run:async()=>page('航天飞船成功返回')}]);
  for(const target of ['',goal])assert.match(await search('航天',3,'u',false,target),/飞船成功返回/);
});

test('fresh lookups require dated facts and reject unrelated or stale pages even in review',async()=>{
  const {freshQuery}=await import('../plugins/agents/src/agentic/lookup.ts');
  const quote=freshQuery('当前上证指数');
  assert.ok(quote.supported('指数 3123.45 点','行情 3,123.45'));
  assert.ok(!quote.supported('指数 9123.45 点','行情 3,123.45'));
  const now=Date.parse('2026-12-31T05:00:00Z');
  for(const [request,title,body] of [['当前上证指数','上证指数行情','收盘 3123.45 点'],['GitHub近期热点','GitHub 热门项目','项目报告新增星标 350 个']]){
    const page=`搜索来源：test\nTitle: ${title}\nURL: https://example.org/a\nPublished: 2026-12-31\n${body}`;
    assert.ok(quickLookup(request));assert.ok(rankResults(request,page,now));
    assert.equal(rankResults(request,page+' 数据日期 2025-01-01',now),'');
    assert.equal(rankResults(request,page.replace('2026-12','2025-12'),now,true),'');
    assert.equal(rankResults(request,page.replace(title,'无关标题'),now),'');
  }
  assert.equal(quickLookup('帮我从接口抓取上证指数实时数据'),false);
});

test('parse real destinations, deduplicate and reject non-web links', () => {
  const text = parseResults(bing.repeat(2) + bing.replace('https://','javascript:'), 5, true);
  assert.equal(text, 'Title: 中文示例\nURL: https://example.org/a?a=1&b=2\n结果·摘要');
  assert.equal(parseResults(so, 1, false), 'Title: 备用\nURL: https://example.org/b\n正确摘要');
});

test('coalesce simultaneous requests, isolate users, expire success and recover after cooldown', async () => {
  let clock = 0, calls = 0, backup = 0;
  const search = createSearch([
    {name:'primary',run:async()=>{ if (++calls === 1) throw Error('HTTP 429: too many requests'); return 'ok'; }},
    {name:'secondary',run:async()=>{backup++;return 'fallback';}},
  ], () => clock);
  const ask = () => search(' query ', 3, 'u');
  await Promise.all(Array.from({length:20}, ask));
  await ask(); assert.deepEqual([calls,backup],[1,1]);
  await search('query',3,'other'); assert.equal(backup,2);
  clock=61000; await ask(); assert.deepEqual([calls,backup],[1,3]);
  clock=121001; assert.match(await ask(), /primary/); assert.equal(calls,2);
});

test('a stale hit can be retried via another source without reusing the first cached result',async()=>{
  const lookup=createSearch([{name:'A',run:async()=> 'old'},{name:'B',run:async()=> 'new'}]);
  assert.match(await lookup('same',5,'a'),/old/);
  assert.match(await lookup('same',5,'a',true),/new/);
});

test('built-in search calls anonymous Exa before other engines and stops on useful hits',async t=>{
  t.mock.method(globalThis,'fetch',async()=>assert.fail('unnecessary fallback'));
  let checked=false;
  t.mock.method(getMcpPool(),'httpRpc',async(spec,id,method,params)=>{
    assert.equal(spec.url,'https://mcp.exa.ai/mcp');assert.equal(method,'tools/call');assert.equal(params.name,'web_search_exa');checked=true;
    return {result:{content:[{type:'text',text:'Title: 鸭绿江断桥门票\nURL: https://example.org/price\nHighlights:\n成人票-标准价\n¥ 30预订'}]}};
  });
  assert.match(await webSearch('门票',5,'keyless',true,'鸭绿江断桥门票多少钱'),/搜索来源：Exa/);
  assert.ok(checked);
});

test('real tool switches on 429, skips cooled sources and rejects Exa quota text', async t => {
  let first=0, second=0, exa=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if (String(url).includes('bing.com')) { first++; return new Response('',{status:429,headers:{'retry-after':'60'}}); }
    second++; return new Response(second===1 ? so : '<html>empty</html>');
  });
  t.mock.method(getMcpPool(),'httpRpc', async()=>{
    exa++;return {result:{content:[{type:'text',text:"You've hit Exa's free MCP rate limit. Sign in now"}]}};
  });
  const tool=BUILTIN_TOOLS.find(x=>x.name==='web_search');
  const res=await tool.exec({workspace:'.'},{query:'天气'});
  assert.equal(res.isError,false);assert.match(res.text,/正确摘要/);
  const bad=await tool.exec({workspace:'.'},{query:'文档'});
  assert.equal(bad.isError,true);assert.match(bad.text,/限流/);assert.doesNotMatch(bad.text,/Sign in/);
  await assert.rejects(webSearch('重试',3,'u'));
  assert.deepEqual([first,second,exa],[1,3,1]);
});

test('place requests need factual details, not a matching city name or a booking page heading',()=>{
  const make=(title,body)=>`搜索来源：test\nTitle: ${title}\nURL: https://example.org/details\n${body}`;
  for(const [goal,body] of [
    ['丹东旅游景点有哪些？','丹东必去景点有鸭绿江断桥、虎山长城、锦江山公园'],
    ['鸭绿江断桥门票多少钱','鸭绿江断桥门票成人票-标准价\n- 可订明日\n¥ 30预订'],
    ['丹东有什么好吃的餐厅推荐','丹东餐饮场所推荐 佳天下海鲜烧烤 地址:迎江街'],
    ['丹东三日游怎么安排行程','丹东三日游攻略 首日参观纪念馆，次日游览河口景区'],
    ['丹东三日游住哪个酒店比较好','丹东富力万达嘉华酒店(安东老街万达广场店)'],
    ['今天辽宁丹东的天气','今天丹东天气为大雪，气温-4℃']]) {
    assert.equal(quickLookup(goal),true,goal);
    assert.equal(rankResults(goal,make('丹东市_百度百科','辽宁省辖地级市')),'');
    assert.ok(rankResults(goal,make('旅行资讯',body)),goal);
  }
  assert.equal(rankResults('鸭绿江断桥门票多少钱',make('鸭绿江断桥门票预订','介绍：')),'');
  assert.equal(quickLookup('丹东三日游怎么安排行程并保存文件'),false);
  assert.equal(placeLookup('帮我订丹东酒店'),undefined);
});

test('Exa stays first, unrelated hits trigger another source and weak results never poison the cache',async()=>{
  const calls=[];
  const source=(name,body)=>({name,async run(){calls.push(name);return `Title: 鸭绿江断桥门票\nURL: https://example.org/${name}\n${body}`;}});
  const search=createSearch([source('Exa','购票指南'),source('A','全票30元'),source('B','成人票30元')]);
  const goal='鸭绿江断桥门票多少钱';
  assert.match(await search('test',5,'a',false,goal),/全票30元/);
  assert.match(await search('test',5,'a',true,goal),/成人票30元/);
  assert.deepEqual(calls,['Exa','A','Exa','B']);
  assert.match(await search('test',5,'a'),/购票指南/);
});
test('query strategy transfers only within a device and fact family and backs off on regression',async()=>{
  const {adaptation}=await import('../plugins/agents/src/agentic/adaptation.ts');
  const {device}=await import('../plugins/agents/src/agentic/experience.ts');
  const run=(hit,host=device)=>({outcome:hit?'完成':'未确认',tools:JSON.stringify({_trace:{steps:[],transfer:{device:host,events:[]},
    queries:[{family:'food',turn:0,shape:'original'},{family:'food',turn:1,shape:'compact'}],sources:[{turn:0,status:'weak',source:'Exa',ms:10},{turn:1,status:hit?'hit':'weak',source:'Exa',ms:10}]}})});
  const prefer=(rows,family='food')=>adaptation(rows,new Set(['web_search'])).compactFirst(family);
  assert.ok(prefer([run(true)]));assert.ok(!prefer([run(true,'other')]));assert.ok(!prefer([run(true)],'route'));
  assert.ok(!prefer([run(false),run(false),run(true)]));
});

test('consistently weak fallback moves last and remains available when needed',async()=>{
  const {adaptation}=await import('../plugins/agents/src/agentic/adaptation.ts');
  const rows=Array.from({length:3},()=>({outcome:'未确认',tools:JSON.stringify({_trace:{steps:[],sources:[{source:'必应',status:'weak',turn:0,ms:5}]}})}));
  const trace=adaptation(rows,new Set(['web_search']));const attempts=[];
  const search=createSearch(['Exa','必应','360 搜索'].map(name=>({name,async run(){attempts.push(name);return name==='必应'?'hit':'';}})));
  assert.match(await search('query',3,'u',false,'',trace.search(0)),/hit/);assert.deepEqual(attempts,['Exa','360 搜索','必应']);
});

test('nearby listings match separate city and landmark fields without accepting hotels or other neighborhoods',()=>{
  const goal='丹东和谐家园附近的餐馆推荐';
  assert.equal(placeLookup(goal).query,goal);
  const result=rankResults(goal,`搜索来源：360 搜索
Title: 鑫兴隆台湾铁板自选快餐(和谐家园店)地址,周边酒店-丹东餐饮美食
URL: https://example.org/food
地址位于辽宁省丹东市振兴区春五路21-17
Title: 尚客优酒店(丹东和谐家园店)
URL: https://example.org/hotel
地址：锦山大街355号，周边餐厅
Title: 丹东餐厅(广场店)
URL: https://example.org/other
地址：丹东市锦山大街`);
  assert.match(result,/example.org\/food/);assert.doesNotMatch(result,/hotel|other/);
  assert.ok(rankResults('南京紫金家园附近的餐馆','搜索来源：Exa\nTitle: 示例小馆（紫金家园店）\nURL: https://example.org/a\n餐厅信息 地 址：南京市测试路1号'));
  assert.equal(rankResults(goal,'搜索来源：Exa\nTitle: 其他餐馆(和谐家园店)\nURL: https://example.org/a\n地址：沈阳市测试街1号'),'');
});
