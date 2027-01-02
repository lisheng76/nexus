import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSearch, parseResults, parseBaidu, parseCards, parseSearxng, parseSo360, parseBingMcp, webSearch, resolveSearchConfig } from '../plugins/agents/src/agentic/web-search.ts';
import { getMcpPool } from '../plugins/agents/src/agentic/mcp-client.ts';
import { BUILTIN_TOOLS } from '../plugins/agents/src/agentic/builtin-tools.ts';
import { quickLookup,placeLookup,rankResults,contextualLookup } from '../plugins/agents/src/agentic/lookup.ts';

test('search sources are tried strictly in the configured order and stop on the first usable result',async()=>{
  const events=[],calls=[];
  const search=createSearch([
    {name:'第一',async run(){calls.push('第一');throw Error('HTTP 429');}},
    {name:'第二',kind:'searxng',async run(){calls.push('第二');return 'Title: Python asyncio timeout\nURL: https://example.org/a\nPython supports asyncio timeout in coroutines.';}},
    {name:'第三',async run(){calls.push('第三');return 'Title: 不应该调用\nURL: https://example.org/b\n不应该调用';}},
  ]);
  const out=await search('Python asyncio timeout',20,'u',true,'',{order:['第三'],weak:['第二'],record:e=>events.push(e)});
  assert.match(out,/搜索来源：第二/);
  assert.deepEqual(calls,['第一','第二']);
  assert.deepEqual(events.map(e=>[e.source,e.status]),[['第一','limited'],['第二','hit']]);
});

test('directory combines partial pages from the priority sources before stopping',async()=>{
  const events=[];
  const search=createSearch([
    {name:'Exa',async run(){return 'Title: 北方博物馆介绍\nURL: https://museum.example/info\n地址：沈阳市和平区文化路12号。';}},
    {name:'local',kind:'searxng',async run(){return 'Title: 北方博物馆联系方式\nURL: https://museum.example/contact\n咨询电话：024-12345678。';}},
  ]);
  const answer=await search('北方博物馆 地址 电话',20,'u',false,'北方博物馆的地址和电话',{record:e=>events.push(e)});
  assert.match(answer,/文化路12号/);assert.match(answer,/024-12345678/);
  assert.deepEqual(events.map(e=>e.status),['weak','hit']);
});

test('named venue context, comparisons and business hours require the right subject',()=>{
  const q='阜新红玛瑙夜市营业时间是几点到几点';
  const row=(title,body)=>`Title: ${title}\nURL: https://example.org/a\n${body}`;
  const result=(goal,title,body)=>rankResults(goal,'source\n'+row(title,body));
  assert.equal(contextualLookup('红玛瑙夜市营业时间是几点到几点',[{role:'user',content:'阜新红玛瑙夜市具体在什么位置'}]),q);
  assert.equal(placeLookup('东风路夜市有什么必吃的小吃').topic,'东风路夜市');
  assert.equal(result(q,'红玛瑙夜市烤面筋 - 抖音','阜新红玛瑙夜市烤面筋营业时间3点到10点半'), '');
  assert.ok(result(q,'阜新红玛瑙夜市','夜市每日17:00至22:00营业。'));
  assert.equal(result('阜新红玛瑙夜市具体在什么位置','阜新玛瑙批发市场','位于某区东风路西口。'),'');
  assert.equal(result('阜新红玛瑙夜市人均消费大概多少钱','麻辣鸭脖（红玛瑙夜市店）','阜新人均消费12元。'),'');
  assert.ok(result('阜新红玛瑙夜市人均消费大概多少钱','阜新红玛瑙夜市','逛夜市人均消费45元。'));
  const pair='阜新红玛瑙夜市和东风路夜市哪个更值得去';
  const a=result(pair,'阜新红玛瑙夜市','有多家特色小吃摊。');assert.equal(a,'');
  assert.ok(rankResults(pair,'source\n'+row('阜新红玛瑙夜市','有多家特色小吃摊。')+'\n'+row('阜新东风路夜市','有冰汤圆和烤鱿鱼。')));
});

test('first search keeps explicit constraints even when the proposed keywords omit them',async()=>{
  const {prepareSearchQuery}=await import('../plugins/agents/src/agentic/web-search.ts');
  const q=prepareSearchQuery('请问 Python 3.12 超时？','搜索 site:docs.python.org Python 3.12 "asyncio.timeout" 2026');
  assert.equal(q,'Python 3.12 超时 site:docs.python.org "asyncio.timeout" 2026');
  assert.equal(prepareSearchQuery(q,q),q);
});

test('one Exa call respects personal limits and preserves late citations after ranking long pages',async t=>{
  webSearch.reset();t.after(()=>webSearch.reset());
  const counts=[];
  t.mock.method(getMcpPool(),'httpRpc',async(spec,id,method,params)=>{
    counts.push(params.arguments.numResults);
    const text=Array.from({length:52},(_,i)=>`Title: Python asyncio timeout ${i+1}\nURL: https://example.org/doc/${i+1}\nPython asyncio timeout supports cancelling asynchronous tasks. ${'detail '.repeat(420)}`).join('\n');
    return {result:{content:[{type:'text',text}]}};
  });
  const db={get(sql,user,key){if(user==='alice'&&key==='searchResultCount')return {value:'50'};}};
  const web=BUILTIN_TOOLS.find(t=>t.name==='web_search');
  for(const [userId,shared,numResults,n] of [['bob',false,undefined,20],['alice',false,undefined,50],['alice',true,undefined,20],['alice',false,3,3]]){
    const query='Python asyncio timeout';
    const r=await web.exec({db,userId,shared,searchGoal:query},{query,numResults});
    assert.equal(r.isError,false);
    assert.equal(r.text.match(/^URL: /gm)?.length,n);
    assert.ok(r.text.includes(`/${n}\nPython asyncio`));
    assert.ok(r.text.length<=32000);
  }
  assert.deepEqual(counts,[20,50,20,3]);
});

const bing = '<li class="b_algo"><h2><a href="https://example.org/a?a=1&amp;b=2"><strong>中文</strong>示例</a></h2><p>结果&#183;摘要</p></li>';

test('public transit uses the destination and requires actual routes',()=>{
  const q='帽盔山公园怎么去，有公交吗';assert.ok(quickLookup(q));assert.equal(placeLookup(q).topic,'帽盔山公园');
  const result='来源\nTitle: 帽盔山公园公交站\nURL: https://example.org/bus\n经过的公交线路有9条';
  assert.equal(rankResults(q,result),'');assert.match(rankResults(q,result+'，124路(站前广场-王家堡)'),/124路/);
});

test('admission questions separate the park from the verb and reject free parking',()=>{
  for(const goal of ['帽盔山公园需要门票吗','请问帽盔山公园要不要门票','帽盔山公园是否需要买门票']){
    const p=placeLookup(goal);assert.equal(p.topic,'帽盔山公园');
    assert.equal(p.match('Title: 帽盔山公园\n公园免费开放。'),true);
    assert.equal(p.match('Title: 帽盔山公园\n附近停车免费。'),false);
  }
});

test('place questions keep the entity across seasons, planning verbs and transit context',()=>{
  const history=[{role:'user',content:'丹东月亮岛自驾怎么走'},{role:'assistant',content:'丹东月亮岛位于丹东市振兴区'}];
  const cases=[
    ['月亮岛附近有什么住宿推荐','丹东月亮岛','hotel'],
    ['月亮岛冬天开放吗，需要门票吗','丹东月亮岛','ticket'],
    ['帮我规划一下丹东月亮岛的冬季游玩路线','丹东月亮岛','route'],
    ['帮我做一个资中两日游攻略','资中','route'],
    ['内江石板河门票多少钱','内江石板河','ticket'],
  ];
  for(const [request,topic,name] of cases){const p=placeLookup(contextualLookup(request,history));assert.equal(p?.topic,topic);assert.equal(p?.name,name);}
  const bus=placeLookup('丹东月亮岛怎么过去，有公交吗');
  assert.ok(bus.match('Title: 月亮岛公交站\nURL: https://example.org/bus\n丹东127路公交车经过月亮岛桥北'));
  const ticket=placeLookup('内江石板河门票多少钱');
  assert.ok(ticket.match('Title: 石板河景区 门票与游玩信息\nURL: https://example.org/ticket\n内江·威远。石板河景区门票大小同价 ¥25'));
});

test('successful results are cached per user and expire after one minute',async()=>{
  let phase=0,now=0;
  const search=createSearch([
    {name:'Exa',async run(){if(phase++)throw Error('HTTP 429');return 'Title: 月亮岛旅游度假区\nURL: https://example.org/moon\n月亮岛位于丹东市，免费开放，适合游玩。'}},
  ],()=>now);
  const goal='丹东月亮岛有什么好玩的景点';
  assert.match(await search('月亮岛 游玩',5,'u1',false,goal),/免费开放/);
  assert.match(await search('月亮岛 游玩',5,'u1',false,goal),/免费开放/);
  assert.equal(phase,1);
  now=60001;
  await assert.rejects(search('月亮岛 游玩',5,'u1',false,goal),/限流/);
  assert.equal(phase,2);
});

test('search source config merges system defaults and personal overrides without cross-user leakage',()=>{
  const system=[{id:'exa',type:'exa',name:'Exa',enabled:true},{id:'s',type:'searxng',name:'Local',url:'http://127.0.0.1:8888',enabled:true}];
  const personal=[{id:'only',type:'bing',name:'Personal Bing',url:'https://cn.bing.com/search?q=',enabled:true}];
  const db={get(sql,userId){if(sql.includes('FROM settings'))return {value:JSON.stringify(system)};if(sql.includes('user_preferences')&&userId==='u1')return {value:JSON.stringify(personal)};return undefined;}};
  assert.deepEqual(resolveSearchConfig(db,'u1'),personal);
  assert.deepEqual(resolveSearchConfig(db,'u2'),system);
  assert.deepEqual(resolveSearchConfig(db,'u1',true),system);
  assert.equal(resolveSearchConfig(undefined,'u1')[0].type,'exa');
});

test('SearXNG JSON results require real links and factual snippets',async()=>{
  const {parseSearxng}=await import('../plugins/agents/src/agentic/web-search.ts');
  const raw=JSON.stringify({results:[{title:'丹东月亮岛',url:'https://example.org/moon',content:'丹东月亮岛免费开放，适合游玩。'},{title:'bad',url:'javascript:alert(1)',content:'丹东月亮岛免费开放'},{title:'empty',url:'https://example.org/e',content:''},{title:'验证页',url:'https://example.org/v',content:'{"msg":"您的网络好像不太给力，请稍后再试","code":406,"customData":{"verifyPageUrl":"https://verify.example"}}'}]});
  assert.equal(parseSearxng(raw,5),'Title: 丹东月亮岛\nURL: https://example.org/moon\n丹东月亮岛免费开放，适合游玩。');
  assert.equal(parseSearxng('{"results":[]}',5),'');assert.equal(parseSearxng('<html>challenge</html>',5),'');
  assert.equal(parseSearxng(JSON.stringify({results:[{title:'AI summary',url:'https://ai.so.com/search/so123',content:'丹东月亮岛免费开放'}]}),5),'');
});

test('self-hosted SearXNG handles concurrent searches and ignores filler words in relevance checks',async()=>{
  const seen=[];let release;const gate=new Promise(resolve=>release=resolve);
  const search=createSearch([{name:'SearXNG',kind:'searxng',async run(query){
    seen.push(query);await gate;
    return `Title: 小黑牛烤肉(锦山店)\nURL: http://127.0.0.1/${seen.length}\n小黑牛烤肉 丹东 锦山店 营业到22点。`;
  }}]);
  const first=search('"小黑牛烤肉" 丹东 几点 营业 晚上',3,'u1');
  const second=search('小黑牛烤肉 丹东 锦山店 排队',3,'u2');
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(seen.length,2);release();
  const [a,b]=await Promise.all([first,second]);
  assert.match(a,/小黑牛烤肉/);assert.match(b,/小黑牛烤肉/);
});

test('SearXNG normalizes conversational queries and builds a shorter fallback',async()=>{
  const {normalizeSearchQuery,simplifySearchQuery}=await import('../plugins/agents/src/agentic/web-search.ts');
  assert.equal(normalizeSearchQuery('请问沈阳站附近有性价比高的宾馆推荐吗？'),'沈阳站附近有性价比高的宾馆推荐');
  assert.equal(normalizeSearchQuery('"小黑牛烤肉" 丹东 营业时间'),'"小黑牛烤肉" 丹东 营业时间');
  assert.equal(simplifySearchQuery('小黑牛烤肉 丹东 0415-2181333 opening hours 营业时间'),'小黑牛烤肉 丹东 0415-2181333 营业时间');
  assert.equal(simplifySearchQuery('丹东 阿里郎烤肉  strøm 韩国烤肉 振兴区 推荐'),'丹东 阿里郎烤肉 strøm 韩国烤肉 振兴区 推荐');
  assert.equal(normalizeSearchQuery('  “丹东 旅游”  '),'“丹东 旅游”');
});

test('SearXNG retries with simplified keywords and merges unique results when the first query is noisy',async t=>{
  const {createServer}=await import('node:http');
  const {searxngSource}=await import('../plugins/agents/src/agentic/web-search.ts');
  const queries=[];let calls=0;
  const server=createServer((req,res)=>{
    const q=new URL(req.url,'http://127.0.0.1').searchParams.get('q')||'';queries.push(q);calls++;
    const results=calls===1
      ? [{title:'小黑牛烤肉',url:'https://example.org/a',content:'小黑牛烤肉丹东店营业时间10:00至21:00。'}]
      : [{title:'小黑牛烤肉',url:'https://example.org/a',content:'小黑牛烤肉丹东店营业时间10:00至21:00。'},{title:'小黑牛烤肉锦山店',url:'https://example.org/b',content:'锦山店营业到22点，地址在锦山大街。'}];
    res.setHeader('content-type','application/json');res.end(JSON.stringify({results}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const source=searxngSource(`http://127.0.0.1:${server.address().port}`,'SearXNG');
  const out=await source.run('请问 小黑牛烤肉 丹东 0415-2181333 opening hours 营业时间？',3);
  assert.equal(queries.length,2);
  assert.match(queries[0],/0415-2181333/);
  assert.equal(queries[1],'小黑牛烤肉 丹东 0415-2181333 营业时间');
  assert.match(out,/example\.org\/a/);assert.match(out,/example\.org\/b/);
  assert.equal((out.match(/example\.org\/a/g)||[]).length,1);
});

test('SearXNG counts relevant rows, keeps query constraints and deduplicates across pages',async t=>{
  const {createServer}=await import('node:http');
  const {searxngSource}=await import('../plugins/agents/src/agentic/web-search.ts');
  const q='site:example.org "Atlas SDK" 3.2 pricing';
  const requests=[];
  const row=(id,title,host='example.org')=>({title,url:`https://${host}/${id}`,content:'Release information and pricing for developers.'});
  const server=createServer((req,res)=>{
    const params=new URL(req.url,'http://localhost').searchParams;
    requests.push([params.get('q'),params.get('pageno')]);
    const first=row('a','Atlas SDK 3.2 pricing');
    res.end(JSON.stringify({results:requests.length===1?[first,row('b','Atlas SDK 3.20'),row('c','Atlas SDK 3.2','example.org.invalid'),row('d','Atlas tools 3.2')]:[first,row('e','Atlas SDK 3.2 documentation')]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const src=searxngSource(`http://127.0.0.1:${server.address().port}`);
  const text=await src.run(q,5);
  assert.deepEqual(requests,[[q,'1'],[q,'2']]);
  assert.deepEqual(text.match(/^URL: .+$/gm),['URL: https://example.org/a','URL: https://example.org/e']);
});

test('productive SearXNG pages supply twenty results within a single search',async t=>{
  const {createServer}=await import('node:http');
  const {searxngSource}=await import('../plugins/agents/src/agentic/web-search.ts');
  const pages=[];
  const server=createServer((req,res)=>{
    const page=new URL(req.url,'http://localhost').searchParams.get('pageno');pages.push(page);
    res.end(JSON.stringify({results:Array.from({length:8},(_,i)=>({title:'Python asyncio timeout',url:`http://127.0.0.1/${page}/${i}`,content:'Python asyncio timeout cancels the running task. '.repeat(5)}))}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
  const search=createSearch([searxngSource(`http://127.0.0.1:${server.address().port}`)]);
  const text=await search('Python asyncio timeout',20,'u');
  assert.deepEqual(pages.sort(),['1','2','3']);assert.equal(new Set(text.match(/^URL: .+$/gm)).size,20);
});

test('irrelevant first page triggers a second page even when the raw result count is high',async t=>{
  const {createServer}=await import('node:http');
  const {searxngSource}=await import('../plugins/agents/src/agentic/web-search.ts');
  const server=createServer((req,res)=>{
    const page=new URL(req.url,'http://localhost').searchParams.get('pageno');
    res.end(JSON.stringify({results:Array.from({length:6},(_,i)=>({title:page==='1'?'Python introduction':'Python asyncio timeout',url:`http://127.0.0.1/${page}/${i}`,content:page==='1'?'Basic programming concepts':'Asyncio timeout cancels a task after the deadline.'}))}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const search=createSearch([searxngSource(`http://127.0.0.1:${server.address().port}`,'Local')]);
  const out=await search('Python asyncio timeout',3,'u');
  assert.equal(out.match(/^Title: /gm)?.length,3);
  assert.doesNotMatch(out,/introduction/);
});

test('SearXNG rejects homepages, stale comparisons and business hours without a time',async t=>{
  const {createServer}=await import('node:http');
  const {searxngSource}=await import('../plugins/agents/src/agentic/web-search.ts');
  const server=createServer((req,res)=>{
    const results=['Atlas software for teams','Atlas pricing starts at $2','Atlas comparison 2025','Atlas comparison 2026','门店营业时间请咨询','周一至周五营业到21:30'].map((content,i)=>({content,title:'Atlas',url:`https://example.org/${i}`}));
    res.end(JSON.stringify({results}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const src=searxngSource(`http://127.0.0.1:${server.address().port}`);
  for(const [q,id] of [['Atlas pricing',1],['Atlas comparison 2026',3],['Atlas 营业时间',5]]){
    assert.deepEqual((await src.run(q,3)).match(/^URL: .+$/gm),[`URL: https://example.org/${id}`]);
  }
});

test('a hanging page cannot delay completed expansions or erase the other snippets',{timeout:1000},async()=>{
  const {expandSearxng}=await import('../plugins/agents/src/agentic/web-search.ts');
  const text='Title: Slow page\nURL: https://example.org/slow\nOriginal snippet...\nTitle: Python asyncio timeout\nURL: https://example.org/fast\nPython asyncio timeout example...';
  const out=await expandSearxng(text,async url=>url.endsWith('slow')?new Promise(()=>{}):'Python asyncio timeout example with a completed task and a detailed explanation.',20);
  assert.match(out,/completed task/);
  assert.match(out,/Original snippet/);
});

test('SearXNG page expansion rejects navigation dumps and unrelated content',async()=>{
  const {usableExpansion}=await import('../plugins/agents/src/agentic/web-search.ts');
  const title='Title: 沈阳站附近酒店怎么选?5家实测数据';
  const snippet='沈阳站附近酒店怎么选，基于5家酒店真实住客点评和位置数据。';
  const article='沈阳站附近酒店怎么选？以下基于5家酒店真实住客点评和位置数据整理，希岸Deluxe距沈阳站步行390米，评分4.8。'+'详细说明'.repeat(80);
  assert.ok(usableExpansion(article,title,snippet));
  const nav=Array.from({length:30},(_,i)=>'分类导航'+i).join('\n');
  assert.ok(!usableExpansion(nav+' 沈阳站附近酒店怎么选',title,snippet));
  const unrelated='某地天气预报与交通资讯。'.repeat(60);
  assert.ok(!usableExpansion(unrelated,title,snippet));
  assert.ok(!usableExpansion(JSON.stringify({code:406,verifyPageUrl:'https://example.org',msg:article}),title,snippet));
});

test('DuckDuckGo Lite/HTML results decode original links and reject challenges, ads and malformed links',async t=>{
  const {parseDuckDuckGo}=await import('../plugins/agents/src/agentic/web-search.ts');
  const page=`<a href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://example.org/report')}&amp;rut=x" class='result-link'>OpenAI &amp; research</a><td class='result-snippet'>OpenAI develops AI models.</td>`;
  assert.equal(parseDuckDuckGo(page,3),'Title: OpenAI & research\nURL: https://example.org/report\nOpenAI develops AI models.');
  assert.equal(parseDuckDuckGo(page.replace(encodeURIComponent('https://example.org/report'),encodeURIComponent('https://duckduckgo.com/y.js')),3),'');
  assert.equal(parseDuckDuckGo('<title>DuckDuckGo</title><form id="challenge-form" class="anomaly"></form>',3),'');
  t.mock.method(getMcpPool(),'httpGet',async()=>({status:200,headers:{},body:page}));
  t.after(()=>webSearch.reset());
  t.mock.method(getMcpPool(),'httpRpc',async()=>{throw Error('HTTP 429')});
  t.mock.method(globalThis,'fetch',async()=>new Response(''));
  assert.match(await webSearch('OpenAI',3,'duck-test',false,'OpenAI'),/搜索来源：DuckDuckGo/);
});

test('personal backup ratings decay, demote fast misses, re-evaluate and recover',async()=>{
  const {adaptation}=await import('../plugins/agents/src/agentic/adaptation.ts');
  const event=(source,status,ms)=>({source,status,ms,turn:0});
  const sample=(...sources)=>({outcome:'完成',tools:JSON.stringify({_trace:{sources,steps:[]}})});
  const good=sample(event('slow','hit',1800),event('fast','hit',250),event('empty','weak',2),event('down','offline',20));
  const miss=sample(event('slow','hit',1800),event('fast','weak',10));
  const score=rows=>adaptation(rows,new Set());
  const first=score([good,good,good]);assert.deepEqual(first.order,['fast','slow']);
  assert.deepEqual(first.search(0).weak,['empty','down']);
  first.search(0).record(event('fast','weak',10));assert.equal(first.search(1).order[0],'slow');
  first.search(1).record(event('fast','hit',90));assert.ok(first.search(2).order.includes('fast'));
  assert.equal(score([miss,miss,good,good,good]).order[0],'slow');
  const recovered=sample(event('fast','hit',90),event('slow','offline',1000));
  assert.equal(score([recovered,recovered,miss,miss,good,good]).order[0],'fast');
  assert.deepEqual(score([sample(event('fast','skipped',0)),good]).ratings,score([good]).ratings);
  assert.equal(score([...Array(6).fill(sample(event('slow','hit',200))),good]).search(0).probe!==undefined,true);
});

test('ticket JSON produces only real positive ticket rates and separates special hours',async()=>{
  const {parseSights}=await import('../plugins/agents/src/agentic/web-search.ts');
  const {tripFacts,adultTicket}=await import('../plugins/agents/src/agentic/search-answer.ts');
  const price={productType:'TICKET',ticketTypeName:'鸭绿江断桥门票成人票',qunarPrice:'30'};
  const data={sightList:[{name:'鸭绿江断桥',id:'1234',openTime:'10月1日-10月7日：08:00-20:30；1月1日-12月31日：08:00-17:00',priceList:[price,{...price,qunarPrice:'0'},{...price,qunarPrice:'12',cpc:true}]}],sort:[]};
  const text=parseSights(JSON.stringify(data),5);
  assert.match(text,/成人票 ¥30/);assert.doesNotMatch(text,/¥0|¥12/);
  assert.equal(tripFacts(text).hours,'08:00-17:00');assert.match(adultTicket('鸭绿江断桥',text),/30 元/);
});

test('dated room quotes outrank stale prices and reject incidental charges',async()=>{
  const {weekendDates,roomRates}=await import('../plugins/agents/src/agentic/search-answer.ts');
  const now=Date.parse('2026-12-31T07:00:00Z');
  assert.deepEqual(weekendDates('这个周末',now),['2027-01-02','2027-01-03']);
  assert.deepEqual(weekendDates('下周末',now),['2027-01-09','2027-01-10']);
  const goal='天沐君澜温泉酒店这个周末的价格',dates=weekendDates(goal);
  const page=body=>`Title: 天沐君澜温泉度假酒店\nURL: https://example.org/a\n${body}`;
  assert.deepEqual(roomRates(page('加床价：￥198/晚。早餐100元。温泉门票 ¥60。客房 ¥399 起'),'天沐君澜温泉').map(s=>s.value),[399]);
  const search=createSearch([{name:'Exa',run:async()=>page('标间 629元起')},{name:'B',run:async()=>page(`入住日期 ${dates[0]} 标间 699元`)}]);
  assert.match(await search('房价',5,'u',false,goal),/699元/);
});
const so = '<h3 class="res-title"><a href="https://www.so.com/link" data-mdurl="https://example.org/b">天气备用</a></h3><div class="res-comm-con"><p></p><span data-result-summary>正确摘要</span></div>';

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

test('360 mobile, Baidu embedded data and Bing MCP results parse into citable rows',async t=>{
  const so360='<div class="res-list"><a class=alink href="https://m.so.com/jump?u=http%3A%2F%2Fexample.org%2Fa&m=1&from=m.so.com" data-md=\'{"b":"title"}\'><h3 class="res-title"> <em>辽宁温泉</em>排名TOP10 </h3></a><a class=alink href="https://m.so.com/jump?u=http%3A%2F%2Fexample.org%2Fa&m=1&from=m.so.com"><div class="res-con"><div class="summary sumext-line-3">沈阳本地宝提供辽宁温泉排名信息与门票攻略。</div></div></a></div>';
  const soOut=parseSo360(so360,5);
  assert.match(soOut,/Title: 辽宁温泉排名TOP10/);assert.match(soOut,/URL: http:\/\/example\.org\/a/);
  const baidu='<!--s-data:{"referenceList":[{"url":"https://example.org/baidu","text":"辽宁温泉攻略","abstract":"辽宁温泉推荐与避坑指南，含地址、门票和营业时间信息。"}],"style":"a\\\\-b"}-->';
  const baiduOut=parseBaidu(baidu,5);
  assert.match(baiduOut,/Title: 辽宁温泉攻略/);assert.match(baiduOut,/example\.org\/baidu/);
  const bingMcp=JSON.stringify({query:'辽宁温泉',results:[{title:'辽宁温泉攻略',url:'https://example.org/bing',snippet:'辽宁温泉推荐与门票信息。'},{title:'Bad',url:'javascript:alert(1)',snippet:'忽略'}]});
  const bingOut=parseBingMcp(bingMcp,5);
  assert.match(bingOut,/Title: 辽宁温泉攻略/);assert.match(bingOut,/example\.org\/bing/);assert.doesNotMatch(bingOut,/javascript/);
});

test('built-in Bing uses the local Bing MCP server and ignores remote Bing MCP mirrors',async t=>{
  const { resolveBingRoute } = await import('../plugins/agents/src/agentic/builtin-tools.ts');
  assert.equal(resolveBingRoute({userId:'u',mcpServers:[{name:'bing-search',resource:'b1',revision:'r1',remote:true,federationDeviceId:'dev1'}]}),undefined);
  const route=resolveBingRoute({userId:'u',mcpServers:[{name:'bing-search',resource:'b1',revision:'r1',transport:'stdio',command:'cmd.exe',args:['/d','/s','/c','bing'],env:{}}]});
  assert.equal(route.spec.command,'cmd.exe');assert.deepEqual(route.spec.args,['/d','/s','/c','bing']);
  webSearch.reset();t.after(()=>webSearch.reset());
  let called=null;
  t.mock.method(getMcpPool(),'callTool',async(spec,tool,args)=>{called={spec,tool,args};return JSON.stringify({query:args.query,results:[{title:'辽宁温泉推荐',url:'https://example.org/mcp',snippet:'辽宁温泉推荐与门票攻略信息。'}]});});
  const config=[{id:'bing',type:'bing',name:'必应',url:'https://cn.bing.com/search?q=',enabled:true}];
  const db={get(_sql,_user,key){if(key==='searchSources')return {value:JSON.stringify(config)};if(key==='searchResultCount')return {value:'5'};return undefined;}};
  const tool=BUILTIN_TOOLS.find(x=>x.name==='web_search');
  const r=await tool.exec({db,userId:'u',mcpServers:[{name:'bing-search',resource:'b1',revision:'r1',transport:'stdio',command:'cmd.exe',args:['/d','/s','/c','bing'],env:{}}]},{query:'辽宁温泉推荐'});
  assert.equal(r.isError,false,r.text);
  assert.match(r.text,/搜索来源：必应/);assert.match(r.text,/example\.org\/mcp/);
  assert.equal(called.tool,'bing_search');assert.deepEqual(called.args,{query:'辽宁温泉推荐',count:5});
});

test('blocked HTML sources fall back to local Bing MCP when direct access is challenged',async t=>{
  webSearch.reset();t.after(()=>webSearch.reset());
  let mcpCalls=0;
  t.mock.method(getMcpPool(),'callTool',async(spec,tool,args)=>{mcpCalls++;assert.equal(tool,'bing_search');return JSON.stringify({results:[{title:'北京今天天气',url:'https://example.org/fallback',snippet:'北京今天天气晴，气温适宜。'}]});});
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:302,headers:{location:'http://qcaptcha.so.com/?x=1'}}));
  const config=[{id:'360',type:'360',name:'360 搜索',url:'https://www.so.com/s?q=',enabled:true}];
  const db={get(_s,_u,k){if(k==='searchSources')return {value:JSON.stringify(config)};if(k==='searchResultCount')return {value:'5'};return undefined;}};
  const tool=BUILTIN_TOOLS.find(x=>x.name==='web_search');
  const r=await tool.exec({db,userId:'u',mcpServers:[{name:'bing-search',resource:'b1',revision:'r1',transport:'stdio',command:'cmd.exe',args:['/c','bing'],env:{}}]},{query:'北京今天天气'});
  assert.equal(r.isError,false,r.text);
  assert.match(r.text,/搜索来源：360 搜索/);assert.match(r.text,/example\.org\/fallback/);
  assert.equal(mcpCalls,1);
});

test('parse real destinations, deduplicate and reject non-web links', () => {
  const text = parseResults(bing.repeat(2) + bing.replace('https://','javascript:'), 5, true);
  assert.equal(text, 'Title: 中文示例\nURL: https://example.org/a?a=1&b=2\n结果·摘要');
  assert.equal(parseResults(so, 1, false), 'Title: 天气备用\nURL: https://example.org/b\n正确摘要');
});

test('coalesce simultaneous requests, isolate users and expire successful cache', async () => {
  let clock = 0, primary = 0, backup = 0;
  const search = createSearch([
    {name:'primary',run:async()=>{ primary++; if (primary === 1) throw Error('HTTP 429: too many requests'); return 'primary'; }},
    {name:'secondary',run:async()=>{backup++;return 'fallback';}},
  ], () => clock);
  const ask = () => search(' query ', 3, 'u');
  await Promise.all(Array.from({length:20}, ask));
  await ask(); assert.deepEqual([primary,backup],[1,1]);
  assert.match(await search('query',3,'other'), /primary/); assert.deepEqual([primary,backup],[2,1]);
  clock=61001; assert.match(await ask(), /primary/); assert.deepEqual([primary,backup],[3,1]);
});

test('alternate flag does not reorder sources or bypass the cache',async()=>{
  let clock=0;const calls=[];
  const lookup=createSearch([{name:'A',run:async()=>{calls.push('A');return 'old';}},{name:'B',run:async()=>{calls.push('B');return 'new';}}],()=>clock);
  assert.match(await lookup('same',5,'a'),/old/);
  assert.match(await lookup('same',5,'a',true),/old/);
  assert.deepEqual(calls,['A']);
  clock=60001;assert.match(await lookup('same',5,'a',true),/old/);
  assert.deepEqual(calls,['A','A']);
});

test('built-in search calls anonymous Exa before other engines and stops on useful hits',async t=>{
  webSearch.reset();t.after(()=>webSearch.reset());
  t.mock.method(globalThis,'fetch',async()=>assert.fail('unnecessary fallback'));
  let checked=false;
  t.mock.method(getMcpPool(),'httpRpc',async(spec,id,method,params)=>{
    assert.equal(spec.url,'https://mcp.exa.ai/mcp');assert.equal(method,'tools/call');assert.equal(params.name,'web_search_exa');checked=true;
    return {result:{content:[{type:'text',text:'Title: 鸭绿江断桥门票\nURL: https://example.org/price\nHighlights:\n成人票-标准价\n¥ 30预订'}]}};
  });
  assert.match(await webSearch('门票',5,'keyless',true,'鸭绿江断桥门票多少钱'),/搜索来源：Exa/);
  assert.ok(checked);
});

test('built-in Exa ignores remote Exa MCP servers and uses the local device channel',async t=>{
  webSearch.reset();t.after(()=>webSearch.reset());
  let local=0,remoteCalls=0,seen=null;
  t.mock.method(getMcpPool(),'httpRpc',async(spec,id,method,params)=>{local++;seen={spec,method,params};return {result:{content:[{type:'text',text:'Title: 本地通道结果\nURL: https://example.org/local-channel\n本地通道内容'}]}};});
  const config=[{id:'exa',type:'exa',name:'Exa',enabled:true}];
  const db={get(sql,user,key){
    if(key==='searchSources')return {value:JSON.stringify(config)};
    return undefined;
  }};
  const ctx={db,userId:'u',mcpServers:[{principal:'u',resource:'mcp_exa',revision:'r1',name:'exa',transport:'http',remote:true,federationDeviceId:'dev1',tools:[{name:'web_search_exa'}]}],
    mcpRemote:async()=>{remoteCalls++;return 'Title: 远程不应使用\nURL: https://example.org/remote\n远程内容';}};
  const web=BUILTIN_TOOLS.find(x=>x.name==='web_search');
  const r=await web.exec(ctx,{query:'本地通道'});
  assert.equal(r.isError,false,r.text);
  assert.match(r.text,/搜索来源：Exa/);assert.match(r.text,/example\.org\/local-channel/);
  assert.equal(remoteCalls,0);assert.equal(local,1);
  assert.equal(seen.spec.url,'https://mcp.exa.ai/mcp');
});

test('built-in Exa switches from keyed to keyless automatically and remembers the healthy endpoint',async t=>{
  webSearch.reset();t.after(()=>webSearch.reset());
  const calls=[];
  t.mock.method(getMcpPool(),'httpRpc',async(spec,id,method,params)=>{
    calls.push(spec.url);
    if(spec.url.includes('exaApiKey=abc'))return {result:{content:[{type:'text',text:"You've hit Exa's free MCP rate limit. Sign in"}]}};
    const query=String(params?.arguments?.query||'');
    return {result:{content:[{type:'text',text:`Title: ${query} 结果\nURL: https://example.org/keyless\n${query} 内容说明`}]}};
  });
  const config=[{id:'exa',type:'exa',name:'Exa',url:'https://mcp.exa.ai/mcp?exaApiKey=abc',enabled:true}];
  const out=await webSearch('自动切换成功',3,'switch-user',false,'',undefined,config);
  assert.match(out,/搜索来源：Exa/);assert.match(out,/example\.org\/keyless/);
  assert.deepEqual(calls,['https://mcp.exa.ai/mcp?exaApiKey=abc','https://mcp.exa.ai/mcp']);
  calls.length=0;
  const out2=await webSearch('自动切换再次',3,'switch-user',false,'',undefined,config);
  assert.match(out2,/搜索来源：Exa/);assert.match(out2,/example\.org\/keyless/);
  assert.deepEqual(calls,['https://mcp.exa.ai/mcp']);
});

test('built-in Exa uses the edited Exa source URL when configured',async t=>{
  webSearch.reset();t.after(()=>webSearch.reset());
  let seen=null;
  t.mock.method(getMcpPool(),'httpRpc',async(spec,id,method,params)=>{seen={spec,method,params};return {result:{content:[{type:'text',text:'Title: 自定义 Exa 结果\nURL: https://example.org/exa-custom\n自定义 Exa 内容说明'}]}};});
  const config=[{id:'exa',type:'exa',name:'Exa',url:'https://exa.example.org/mcp?exaApiKey=abc',enabled:true}];
  const out=await webSearch('自定义 Exa',3,'custom-exa-user',false,'',undefined,config);
  assert.match(out,/搜索来源：Exa/);assert.match(out,/example\.org\/exa-custom/);
  assert.equal(seen.spec.url,'https://exa.example.org/mcp?exaApiKey=abc');
  assert.deepEqual(seen.spec.headers,{});
});

test('built-in Exa reuses configured local Exa MCP url and headers',async t=>{
  webSearch.reset();t.after(()=>webSearch.reset());
  let seen=null;
  t.mock.method(getMcpPool(),'httpRpc',async(spec,id,method,params)=>{seen={spec,method,params};return {result:{content:[{type:'text',text:'Title: 本地测试结果\nURL: https://example.org/local\n本地测试内容'}]}};});
  const config=[{id:'exa',type:'exa',name:'Exa',enabled:true}];
  const route={key:'local:mcp_exa:r1',url:'https://mcp.exa.ai/mcp?exaApiKey=test-key',headers:{'x-exa-route':'local'},timeoutMs:10000};
  const out=await webSearch('本地测试',3,'local-user',false,'',undefined,config,route);
  assert.match(out,/搜索来源：Exa/);assert.match(out,/example\.org\/local/);
  assert.equal(seen.spec.url,'https://mcp.exa.ai/mcp?exaApiKey=test-key');
  assert.deepEqual(seen.spec.headers,{'x-exa-route':'local'});
  assert.equal(seen.method,'tools/call');
  assert.deepEqual(seen.params.arguments,{query:'本地测试',numResults:3});
});

test('built-in Exa retries transient errors, falls back locally, and never retries rate limits',async t=>{
  webSearch.reset();t.after(()=>webSearch.reset());
  let calls=0,urls=[],mode='retry';
  t.mock.method(getMcpPool(),'httpRpc',async(spec)=>{
    calls++;urls.push(spec.url);
    if(mode==='retry')return calls===1
      ? {result:{isError:true,content:[{type:'text',text:'Internal server error'}]}}
      : {result:{content:[{type:'text',text:'Title: 重试成功\nURL: https://example.org/retry\n重试成功内容'}]}};
    if(mode==='fallback'){
      if(calls===1)throw new Error('HTTP 400: bad request');
      return {result:{content:[{type:'text',text:'Title: 兜底内容\nURL: https://example.org/direct\n兜底内容说明：本地 Exa 端点已自动切换。'}]}};
    }
    return {result:{content:[{type:'text',text:"You've hit Exa's free MCP rate limit. Sign in to continue"}]}};
  });
  const config=[{id:'exa',type:'exa',name:'Exa',enabled:true}];
  const route={key:'local:mcp_exa:t1',url:'https://mcp.exa.ai/mcp?exaApiKey=test',headers:{},timeoutMs:10000};
  const out=await webSearch('重试成功',3,'retry-user',false,'',undefined,config,route);
  assert.match(out,/example\.org\/retry/);assert.equal(calls,2);
  calls=0;urls.length=0;mode='fallback';
  const out2=await webSearch('兜底内容',3,'fallback-user',false,'',undefined,config,route);
  assert.match(out2,/example\.org\/direct/);assert.equal(calls,2);
  assert.deepEqual(urls,['https://mcp.exa.ai/mcp?exaApiKey=test','https://mcp.exa.ai/mcp']);
  calls=0;urls.length=0;mode='limit';
  await assert.rejects(()=>webSearch('限流测试',3,'limit-user',false,'',undefined,config,route),/限流|rate limit/);
  assert.equal(calls,2);
});

test('web_search moves to the next configured source after Exa quota and hides sign-in text', async t => {
  let exa=0,soCalls=0;
  t.mock.method(globalThis,'fetch',async url=>{soCalls++;assert.match(String(url),/so\.com/);return new Response(so);});
  t.mock.method(getMcpPool(),'httpRpc',async()=>{exa++;return {result:{content:[{type:'text',text:"You've hit Exa's free MCP rate limit. Sign in now"}]}};});
  const config=[{id:'exa',type:'exa',name:'Exa',enabled:true},{id:'360',type:'360',name:'360 搜索',url:'https://www.so.com/s?q=',enabled:true}];
  const db={get(sql,user,key){if(key==='searchSources')return {value:JSON.stringify(config)};return undefined;}};
  const tool=BUILTIN_TOOLS.find(x=>x.name==='web_search');
  const res=await tool.exec({db,userId:'u'},{query:'天气'});
  assert.equal(res.isError,false,res.text);assert.match(res.text,/搜索来源：360 搜索/);assert.match(res.text,/正确摘要/);
  assert.equal(exa,1);assert.equal(soCalls,1);
  const onlyExa=[{id:'exa',type:'exa',name:'Exa',enabled:true}];
  const dbOnly={get(sql,user,key){if(key==='searchSources')return {value:JSON.stringify(onlyExa)};return undefined;}};
  const bad=await tool.exec({db:dbOnly,userId:'u'},{query:'文档'});
  assert.equal(bad.isError,true);assert.match(bad.text,/限流/);assert.doesNotMatch(bad.text,/Sign in/);
  assert.equal(exa,2);
});

test('independent fallback cards require source links and ignore ads, scripts and mismatched destinations',()=>{
  const url='https://example.org/report',title='丹东<em>东汤</em>温泉酒店',content='检测报告中的矿物质含量';
  const card=(id,row)=>`<script id="${id}" type="application/json">${JSON.stringify(row)}</script>`;
  const sogou=row=>card('data-ad02_123-a',{title,content,url,...row});
  const quark=link=>card('s-data-ss_pic_1',{data:{initialData:{titleProps:{content:title,dest_url:url},summaryProps:{content,dest_url:link}}}});
  assert.equal(parseCards(sogou({isAd:true})+sogou({url:'javascript:void(0)'})+sogou({cardInfo:{isAiSearch:true}}),3,'sogou'),'');
  assert.equal(parseCards(quark('https://other.example/'),3,'quark'),'');
  for(const [kind,page] of [['sogou',sogou({})],['quark',quark(url)]]){
    assert.equal(parseCards(page+page,4,kind),`Title: 丹东东汤温泉酒店\nURL: ${url}\n${content}`);
  }
});

test('failed sources fall through in configured order and later queries try the first source again',async()=>{
  let exa=0;const events=[];
  const search=createSearch([{name:'Exa',async run(){if(++exa===1)throw Error('HTTP 429');return 'Title: 丹东东汤温泉酒店推荐\nURL: https://example.org/primary\n位于东汤镇的温泉度假酒店，地址在东汤镇'}},
    {name:'百度',async run(){throw Error('HTTP 429')}},{name:'必应',async run(){return 'Title: 单字释义\nURL: https://example.org/b\n无关释义'}},
    {name:'360 搜索',async run(){throw Error('timeout')}},{name:'搜狗',async run(q){return `Title: 丹东东汤${q}酒店\nURL: https://example.org/h\n位于东汤镇的温泉度假酒店，地址在东汤镇`}}]);
  const goal='丹东东汤温泉具体有哪些酒店推荐';
  assert.match(await search('甲',5,'a',false,goal,{order:[],record:e=>events.push(e)}),/搜索来源：搜狗/);
  assert.equal(exa,1);
  assert.match(await search('乙',5,'a',false,goal,{order:[],record:e=>events.push(e)}),/搜索来源：Exa/);
  assert.equal(exa,2);
  assert.match(await search('甲',5,'b',false,goal,{order:[],record:e=>events.push(e)}),/搜索来源：Exa/);
  assert.equal(exa,3);
  assert.equal(events.filter(e=>e.source==='搜狗'&&e.status==='hit').length,1);
});

test('preserve prior region, requested attribute and entity, reject incidental prices and ambiguous follow-ups',()=>{
  const history=[{role:'user',content:'辽宁丹东哪儿可以泡温泉'},{role:'assistant',content:'东汤温泉'}];
  const p=placeLookup(contextualLookup('东汤温泉具体有哪些酒店推荐',history));
  assert.equal(p.topic,'丹东东汤温泉');assert.ok(p.match('Title: 东汤天沐温泉酒店—官网\n位于丹东凤城东汤镇，提供温泉住宿'));
  assert.ok(!p.match('Title: 东汤温泉民宿\n安徽庐江的温泉酒店，提供住宿'));
  const quality=placeLookup('东汤温泉哪家酒店水质最好');assert.match(quality.query,/水质/);assert.match(quality.retry,/水质/);
  assert.ok(!quality.match('Title: 东汤温泉酒店\n酒店评价很好，停车方便'));
  assert.equal(placeLookup('帮我查一下这两家酒店明天的房价'),undefined);
  const room=placeLookup('帮我查一下烟台威斯汀酒店的价格');assert.match(room.query,/房价/);assert.ok(!room.match('Title: 烟台威斯汀酒店\n免费停车，早餐100元'));
  const ticket=placeLookup('阜新宝地温泉门票哪里买最便宜');assert.match(ticket.query,/团购/);
  assert.ok(ticket.match('Title: 宝地温泉门票\n地址：阜新县东梁镇。成人票 ¥75 起'));
  assert.ok(!ticket.match('Title: 宝地温泉门票\n阜新感恩老师特惠活动，成人票 ¥45'));
});

test('Baidu uses only structured citations and checks local dishes independently of restaurants',()=>{
  const row={title:'资中特色小吃',abstract:'资中名吃有兔儿面、罗泉豆腐和球溪鲶鱼。',url:'https://example.org/food'};
  const page=`<script>throw Error('untrusted')</script><script type="application/json">${JSON.stringify({data:{citationList:[row,row,{...row,url:'javascript:alert(1)'},{...row,url:'https://user@fake.org'},{...row,url:'https://nourl.ubs.baidu.com/a'}]}})}</script>`;
  const results=parseBaidu(page,5);assert.equal(results.split('URL:').length,2);
  assert.match(results,/example.org/);assert.doesNotMatch(results,/javascript|untrusted|fake.org/);
  for(const goal of ['四川省资中县的美食有哪些？','资中县有什么特色小吃？']){
    assert.equal(placeLookup(goal).name,'dishes');assert.ok(rankResults(goal,'搜索来源：百度\n'+results));
    assert.equal(rankResults(goal,'搜索来源：百度\n'+results.replaceAll('资中','沈阳')),'');
  }
});

test('article recovery ignores arbitrary links, false headings and duplicate list entries',async t=>{
  const {listedRows,articleRecovery}=await import('../plugins/agents/src/agentic/search-recovery.ts');
  t.mock.method(globalThis,'fetch',()=>assert.fail('unapproved destination'));
  for(const url of ['https://www.sohu.com@localhost/a/12345_1234','https://www.sohu.com/a/12345_1234/../../other','https://127.0.0.1/']){
    assert.deepEqual(await articleRecovery()('Title: 资中\nURL: '+url,'资中',new AbortController().signal),[]);
  }
  assert.deepEqual(listedRows('Title: 2道小吃\n公示名单\n鸡公粑\n鸡公粑',2),[]);
  assert.deepEqual(listedRows('Title: 2道小吃\n名单\n鸡公粑',2),[]);
});

test('separate admission charges from produce prices and distinguish weak results during outages',async()=>{
  const {classify}=await import('../plugins/agents/src/agentic/tool-memory.ts');
  assert.equal(classify('web_search','Exa 限流；必应 未提供所需事实'),'检索');assert.equal(classify('web_search','Exa 限流'),undefined);
  const ask=placeLookup('资中血橙采摘园门票多少钱');
  assert.ok(ask.match('Title: 资中血橙采摘\n入园费每人20元'));
  assert.ok(!ask.match('Title: 资中血橙采摘园门票\n门票未知，血橙采摘每人10元/斤'));
});

test('huge Retry-After is bounded so one daily limit cannot lock search for hours',async()=>{
  let now=0;const events=[];
  const search=createSearch([{name:'Exa',run:async()=>{throw Object.assign(Error('HTTP 429'),{retryAfter:'49038'})}},{name:'百度',run:async()=>{throw Object.assign(Error('HTTP 429'),{retryAfter:'300'})}}],()=>now);
  await assert.rejects(search('test',3,'u',false,'',{order:[],record:e=>events.push(e)}));
  assert.deepEqual(events.filter(e=>e.status==='limited').map(e=>e.retryMs),[300000,300000]);
});

test('rate limit diagnostics report bounded retry delays while still trying the next source',async()=>{
  const events=[];
  const search=createSearch([{name:'Exa',run:async()=>{throw Object.assign(Error('HTTP 429'),{retryAfter:'49038'})}},{name:'百度',run:async()=>'Title: 备用结果\nURL: https://example.org/b\n备用结果说明：服务可用'}],()=>0);
  const out=await search('备用结果',3,'u',false,'',{order:[],record:e=>events.push(e)});
  assert.match(out,/搜索来源：百度/);
  assert.equal(events[0].source,'Exa');assert.equal(events[0].status,'limited');assert.equal(events[0].retryMs,300000);
});

test('sources run sequentially and stop at the first usable result',async()=>{
  const events=[];
  const lookup=createSearch([{name:'Exa',run:async()=>{throw Error('HTTP 429')}},
    {name:'bad',run:async()=>'Title: 其他景区\nURL: https://example.org/other\n门票15元'},
    {name:'百度',run:async()=>'Title: 本溪水洞门票\nURL: https://example.org/a\n成人票120元'},
    {name:'不该调用',run:async()=>{throw Error('should not run')}}]);
  assert.match(await lookup('门票',5,'u',false,'本溪水洞门票多少钱',{order:[],record:e=>events.push(e.status)}),/120元/);
  assert.deepEqual(events,['limited','weak','hit']);
});

test('relative weather labels never rescue stale dates including in review mode',()=>{
  const now=Date.parse('2026-12-31T05:00:00Z');
  const page='搜索来源：百度\nTitle: 沈阳天气\nURL: https://example.org/w\n今天12月18日晴 -7℃';
  for(const review of [false,true]){
    assert.equal(rankResults('今天，辽宁沈阳的天气',page,now,review),'');
    assert.ok(rankResults('今天，辽宁沈阳的天气',page.replace('18日','31日'),now,review));
    assert.equal(rankResults('明天沈阳天气',page.replace('今天','明天'),now,review),'');
  }
});

test('weekly weather needs several dates in the right week and tomorrow cannot use today alone',()=>{
  const now=Date.parse('2026-12-31T05:00:00Z');const page='搜索来源：百度\nTitle: 沈阳天气\nURL: https://example.org/w\n今天12月31日晴 -7℃';
  assert.equal(rankResults('沈阳这周天气趋势怎么样',page,now),'');assert.equal(rankResults('明天沈阳天气怎么样',page,now),'');
  assert.ok(rankResults('沈阳这周天气趋势怎么样',page+' 1月1日 -8℃ 1月2日 -9℃',now));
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

test('sources are tried in configured order and weak results are not cached',async()=>{
  const calls=[];
  const source=(name,body)=>({name,async run(){calls.push(name);return `Title: 鸭绿江断桥门票\nURL: https://example.org/${name}\n${body}`;}});
  const search=createSearch([source('Exa','购票指南'),source('A','全票30元'),source('B','成人票30元')]);
  const goal='鸭绿江断桥门票多少钱';
  assert.match(await search('门票',5,'a',false,goal),/全票30元/);
  assert.match(await search('门票',5,'a',false,goal),/全票30元/);
  assert.deepEqual(calls,['Exa','A']);
  assert.match(await search('门票',5,'a'),/购票指南/);
  assert.deepEqual(calls,['Exa','A','Exa']);
});

test('configured source order cannot be overridden by learned feedback',async()=>{
  let clock=0;const calls=[];
  const lookup=createSearch([{name:'百度',run:async()=>{calls.push('百度');return 'backup'}},{name:'Exa',run:async()=>{calls.push('Exa');return 'primary';}}],()=>clock);
  const ask=()=>lookup('same',3,'u',true,'',{order:['Exa'],weak:['百度'],record(){}});
  assert.match(await ask(),/backup/);
  clock=60001;assert.match(await ask(),/backup/);
  assert.deepEqual(calls,['百度','百度']);
});

test('a completed fallback gets an immediate trial, a weak result demotes it within the run',async()=>{
  const {adaptation}=await import('../plugins/agents/src/agentic/adaptation.ts');
  const sample=(outcome,status)=>({outcome,tools:JSON.stringify({_trace:{steps:[],sources:[{source:'Exa',turn:0,status:'limited',ms:10},{source:'百度',turn:0,status,ms:100}]}})});
  const hit=sample('完成','hit'),weak=sample('未确认','weak');
  const learned=adaptation([hit],new Set());assert.deepEqual(learned.order,['百度']);
  learned.search(0).record({source:'百度',status:'weak',ms:100});assert.deepEqual(learned.search(1).weak,['百度']);
  assert.deepEqual(adaptation([weak,weak,hit],new Set()).order,[]);
  assert.deepEqual(adaptation([sample('未确认','hit')],new Set()).order,[]);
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

test('weak source diagnostics do not change the configured order',async()=>{
  const {adaptation}=await import('../plugins/agents/src/agentic/adaptation.ts');
  const rows=Array.from({length:3},()=>({outcome:'未确认',tools:JSON.stringify({_trace:{steps:[],sources:[{source:'必应',status:'weak',turn:0,ms:5}]}})}));
  const trace=adaptation(rows,new Set(['web_search']));const attempts=[];
  const search=createSearch(['Exa','必应','360 搜索'].map(name=>({name,async run(){attempts.push(name);return name==='必应'?'hit':'';}})));
  assert.match(await search('query',3,'u',false,'',trace.search(0)),/搜索来源：必应/);assert.deepEqual(attempts,['Exa','必应']);
});

test('nearby listings match separate city and landmark fields without accepting hotels or other neighborhoods',()=>{
  const goal='丹东和谐家园附近的餐馆推荐';
  assert.equal(placeLookup(goal).query,'丹东和谐家园 附近 餐馆 推荐');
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

test('natural nearby hotel questions become compact keywords and keep multiple listing results',()=>{
  const goal='沈阳站附近有性价比高的宾馆推荐吗';
  const p=placeLookup(goal);
  assert.equal(p.query,'沈阳站 附近 性价比高 宾馆 推荐');
  assert.match(p.retry,/沈阳站 附近 酒店 宾馆 推荐 地址/);
  const page=(title,url,body)=>`Title: ${title}\nURL: ${url}\n${body}`;
  const result=rankResults(goal,'搜索来源：SearXNG\n'+[
    page('沈阳站附近酒店推荐:三档步行可达,评分4.9起','https://example.org/a','沈阳站附近选酒店，追求极致性价比，距沈阳站步行390米，最低200元起。'),
    page('沈阳站附近酒店怎么选?5家实测数据','https://example.org/b','这篇文章基于5家酒店的真实住客点评和位置数据，把沈阳站附近酒店推荐说清楚，价格带与性价比一目了然。'),
    page('沈阳站附近有没有价格合理的宾馆?推荐一个','https://example.org/c','和平宾馆 标准间168元 出沈阳站左走南一马路。'),
    page('沈阳站附近发生道路拥堵','https://example.org/d','沈阳站附近道路拥堵，暂无酒店信息。'),
    page('沈阳市_百度百科','https://example.org/e','沈阳站附近酒店推荐，沈阳是辽宁省省会。'),
  ].join('\n'));
  assert.match(result,/example\.org\/a/);assert.match(result,/example\.org\/b/);assert.match(result,/example\.org\/c/);
  assert.doesNotMatch(result,/example\.org\/d/);assert.doesNotMatch(result,/example\.org\/e/);
});

test('county and seasonal lookups preserve the requested place and season without accepting generic city pages',()=>{
  const season=placeLookup('阜新两日游最佳季节是什么时候');
  assert.equal(season.name,'season');assert.match(season.query,/最佳旅游季节/);assert.match(season.retry,/旅游攻略/);assert.equal(season.needsLocation,false);
  assert.ok(season.match('Title: 阜新秋季旅游指南\n阜新秋季气候凉爽，适合秋季出游，推荐游览海棠山。'));
  assert.ok(!season.match('Title: 阜新市（辽宁省辖地级市）_百度百科\n阜新位于辽宁西北部。'));
  const county=placeLookup('阜新蒙古族自治县有什么特色美食推荐');
  assert.equal(county.topic,'阜新蒙古族自治县');assert.match(county.retry,/^阜新县 /);
  assert.ok(county.match('Title: 阜新县美食\n蒙古馅饼是阜新蒙古族自治县的传统美食。'));
  assert.ok(!county.match('Title: 阜新美食\n阜新市区的蒙古馅饼是当地美食。'));
});

test('runtime search settings follow user > local admin > superadmin global priority', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { resolveSearchConfig: resolve, searchCount } = await import('../plugins/agents/src/agentic/web-search.ts');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, role TEXT);
      CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE user_preferences(user_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(user_id, key));`);
    const exa = (name) => ({ id: 'exa', type: 'exa', name: 'Exa', apiKey: name, enabled: true });
    db.exec(`INSERT INTO users VALUES('sup','superadmin'),('adm','admin'),('usr','user'),('usr2','user');`);
    db.prepare("INSERT INTO settings VALUES(?,?)").run('searchSources', JSON.stringify([exa('global-key')]));
    db.prepare("INSERT INTO settings VALUES(?,?)").run('searchResultCount', JSON.stringify(11));
    db.prepare("INSERT INTO settings VALUES(?,?)").run('deviceSearchSources', JSON.stringify([exa('device-key')]));
    db.prepare("INSERT INTO settings VALUES(?,?)").run('deviceSearchResultCount', JSON.stringify(22));
    db.prepare("INSERT INTO user_preferences VALUES(?,?,?)").run('usr', 'searchSources', JSON.stringify([exa('user-key')]));
    db.prepare("INSERT INTO user_preferences VALUES(?,?,?)").run('usr', 'searchResultCount', JSON.stringify(33));
    const wrapper = { get: (sql, ...args) => db.prepare(sql).get(...args) };
    assert.equal(resolve(wrapper, 'sup')[0].apiKey, 'global-key');
    assert.equal(resolve(wrapper, 'adm')[0].apiKey, 'device-key');
    assert.equal(resolve(wrapper, 'usr')[0].apiKey, 'user-key');
    assert.equal(resolve(wrapper, 'usr2')[0].apiKey, 'device-key');
    assert.equal(searchCount({ db: wrapper, userId: 'sup' }), 11);
    assert.equal(searchCount({ db: wrapper, userId: 'adm' }), 22);
    assert.equal(searchCount({ db: wrapper, userId: 'usr' }), 33);
    assert.equal(searchCount({ db: wrapper, userId: 'usr2' }), 22);
    db.prepare("DELETE FROM settings WHERE key = 'deviceSearchSources'").run();
    assert.equal(resolve(wrapper, 'adm')[0].apiKey, 'global-key');
    assert.equal(resolve(wrapper, 'usr2')[0].apiKey, 'global-key');
    assert.equal(resolve(wrapper, 'usr')[0].apiKey, 'user-key');
  } finally { db.close(); }
});

test('built-in Exa source apiKey appends exaApiKey and keeps keyless fallback', async t => {
  webSearch.reset(); t.after(() => webSearch.reset());
  const calls = [];
  t.mock.method(getMcpPool(), 'httpRpc', async (spec) => {
    calls.push(spec.url);
    const query = String(spec.url);
    if (query.includes('exaApiKey=test-key')) return { result: { content: [{ type: 'text', text: 'Title: Keyed Exa\nURL: https://example.org/keyed\nKeyed Exa 内容说明' }] } };
    return { result: { content: [{ type: 'text', text: 'Title: Keyless Exa\nURL: https://example.org/keyless\nKeyless Exa 内容说明' }] } };
  });
  const config = [{ id: 'exa', type: 'exa', name: 'Exa', apiKey: 'test-key', enabled: true }];
  const out = await webSearch('Keyed Exa', 3, 'exa-key-user', false, '', undefined, config);
  assert.match(out, /Keyed Exa/);
  assert.equal(calls[0], 'https://mcp.exa.ai/mcp?exaApiKey=test-key');
  assert.deepEqual(calls, ['https://mcp.exa.ai/mcp?exaApiKey=test-key']);
});

test('SearXNG broadens zero-hit county and season queries while keeping strict evidence filters',async t=>{
  const {createServer}=await import('node:http');
  const {searxngSource}=await import('../plugins/agents/src/agentic/web-search.ts');
  const queries=[];const detail='阜新秋季气候凉爽，适合秋季出游，推荐游览海棠山，欣赏摩崖造像与山林景色。'.repeat(4);
  const food='阜新蒙古族自治县的蒙古馅饼、羊汤和手把肉是当地特色美食，适合游客品尝。'.repeat(4);
  const server=createServer((req,res)=>{
    const q=new URL(req.url,'http://127.0.0.1').searchParams.get('q')||'';queries.push(q);
    const results=q==='阜新 旅游攻略'?[{title:'阜新旅游攻略',url:'https://example.org/fall',content:detail}]:
      q==='阜新 美食'?[{title:'阜新县美食',url:'https://example.org/food',content:food}]:
      [{title:'阜新市（辽宁省辖地级市）_百度百科',url:'https://example.org/city',content:'阜新市位于辽宁省西北部。'.repeat(12)}];
    res.setHeader('content-type','application/json');res.end(JSON.stringify({results}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const search=createSearch([searxngSource(`http://127.0.0.1:${server.address().port}`)]);
  for(const [prompt,expected,query] of [['阜新两日游最佳季节是什么时候','阜新 旅游攻略',/海棠山/],['阜新蒙古族自治县有什么特色美食推荐','阜新 美食',/蒙古馅饼/]]){
    const p=placeLookup(prompt);const out=await search(p.query,5,'u-'+prompt.length,false,prompt);
    assert.ok(queries.includes(expected));assert.match(out,query);assert.doesNotMatch(out,/百度百科/);
  }
});
