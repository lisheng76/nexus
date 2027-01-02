import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgenticLoop } from '../plugins/agents/src/agentic/loop.ts';
import { BUILTIN_TOOLS, execMcpTool,loadMcpToolBindings } from '../plugins/agents/src/agentic/builtin-tools.ts';
import { getMcpPool } from '../plugins/agents/src/agentic/mcp-client.ts';
import { toolMemory } from '../plugins/agents/src/agentic/tool-memory.ts';
import { LiveInput } from '../plugins/agents/src/adapters.ts';
import { bulletinDate,quickLookup,rankResults } from '../plugins/agents/src/agentic/lookup.ts';

const tool = (name, args) => ({type:'function',function:{name,arguments:JSON.stringify(args)}});
const message = (content, ...tool_calls) => Response.json({choices:[{message:{content,tool_calls}}]});
import {searchCoverage} from '../plugins/agents/src/agentic/search-coverage.ts';
const sourced=(body,title='阜新天气预报',host='www.nmc.cn')=>`搜索来源：测试\nTitle: ${title}\nURL: https://${host}/info\n${body}`;

test('a multi-fact request queries only the missing field, retaining the successful fields without a model turn',async t=>{
  const {run}=await fixture(t,()=>assert.fail('no model needed'));
  const queries=[];
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async(ctx,args)=>{
    queries.push(args.query);
    return {isError:false,text:sourced(queries.length===1?'地址：沈阳市和平区文化路12号。开放时间：09:00-17:00':'联系电话：024-12345678','北方博物馆','museum.example')};
  });
  const r=await run({prompt:'查一下北方博物馆的地址、开放时间和电话'});
  assert.equal(queries.length,2);assert.match(queries[1],/电话/);assert.doesNotMatch(queries[1],/地址|开放时间/);
  assert.match(r.text,/文化路12号/);assert.match(r.text,/09:00-17:00/);assert.match(r.text,/024-12345678/);
});

test('multi-field lookup rejects wrong entities and reports unresolved conflicts',async()=>{
  const {factChecklist}=await import('../plugins/agents/src/agentic/fact-checklist.ts');
  const plan=factChecklist('北方博物馆门票和开放时间');
  plan.collect(sourced('成人票30元。开放时间 08:00-17:00','别家博物馆'),false);
  assert.equal(plan.missing().length,2);
  plan.collect(sourced('成人票30元。开放时间 08:00-17:00','北方博物馆'),false);
  plan.collect(sourced('门票50元','北方博物馆','example.org'),false);
  assert.deepEqual(plan.missing(),['门票']);assert.match(plan.result(),/来源不一致/);
  assert.equal(factChecklist('北方博物馆门票和开放时间并且保存文件'),undefined);
  const same=factChecklist('北方博物院地址和电话');
  same.collect(sourced('地址为沈阳市文化路157号。电话：（024）23205102-5100。地址：辽宁省沈阳市文化路157号','北方博物院'),false);
  assert.deepEqual(same.missing(),[]);assert.match(same.result(),/23205102-5100/);assert.doesNotMatch(same.result(),/为沈阳/);
});

test('forecast rows cross years, ignore stale dates and prefer official tables over conflicting snippets',()=>{
  const now=Date.parse('2026-12-31T17:00Z');
  const plan=searchCoverage('阜新这周末天气怎么样',now);
  const sat=sourced('发布时间：01-01 08:00 01/02 周六 多云 -8℃ -19℃');
  const sun=sourced('01/03 周日 晴 -3℃ -18℃');
  assert.match(plan.gap(sat),/01-03/);
  assert.ok(plan.gap(sat+'\n'+sourced('2026年1月3日 晴 8℃ 9℃')));
  const evidence=[sourced('01/03 周日 阴 2℃ 5℃','阜新天气','other.example'),sat,sun].join('\n');
  assert.equal(plan.gap(evidence),'');assert.match(plan.forecast.answer(evidence),/晴，-18～-3℃.*nmc.cn/s);
  assert.ok(plan.forecast.conflict(evidence));
});

test('tomorrow keeps its date despite prior context and joins two partial weekend searches',async t=>{
  const {run}=await fixture(t,()=>assert.fail('no model needed'));
  const queries=[];let dates;
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async(ctx,args)=>{
    queries.push(args.query);dates=searchCoverage(ctx.searchGoal).forecast.dates;
    return {isError:true,text:'[未核实线索]\n'+sourced(`${dates[queries.length-1]} 晴 -3℃ -18℃`)};
  });
  const r=await run({prompt:'阜新明天天气怎么样',history:[{role:'user',content:'今天阜新的天气'}]});
  assert.equal(queries.length,1);assert.ok(queries[0].includes(dates[0]));assert.match(r.text,/晴/);
  queries.length=0;const w=await run({prompt:'阜新周末有雪吗'});
  assert.equal(queries.length,2);assert.ok(queries[1].includes(dates[1]));assert.equal(w.text.match(/未显示降雪/g).length,2);
});

test('one online starting price cannot end an onsite search or prove a named ticket is available',async t=>{
  const {run}=await fixture(t,()=>assert.fail('no fabricated conclusion'));
  const queries=[];
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async(ctx,args)=>{
    queries.push(args.query);return {text:sourced('门票¥65起。成人票可订今日 ¥120','宝地温泉门票','you.ctrip.com')};
  });
  const prompt='宝地温泉今天现场门票多少钱？';
  const r=await run({prompt});assert.equal(new Set(queries).size,2);assert.match(r.text,/尚未核实现场/);
  queries.length=0;const f=await run({prompt:'携程65元票今天还能买吗？',history:[{role:'user',content:prompt}]});
  assert.equal(new Set(queries).size,2);assert.ok(queries.every(q=>q.includes('宝地温泉')));assert.match(f.text,/尚未核实携程65/);
});

test('matching service, channel, site and ticket are required together',()=>{
  const coach=searchCoverage('阜新滑雪需要请教练吗，教练多少钱');
  assert.ok(coach.gap(sourced('门票80元。教练五日班1500元','阜新滑雪')));
  assert.equal(coach.gap(sourced('教练每小时200元','阜新滑雪')),'');
  assert.ok(searchCoverage('阜新温泉滑雪联票在哪里买').gap(sourced('单板教学套票立即购买','阜新滑雪')));
  const offer=searchCoverage('宝地温泉携程65元票今天还能买吗');
  const item='夜场温泉票 ¥65 今日可订';
  assert.ok(offer.gap(sourced(item,'宝地温泉','other.example')));
  assert.equal(offer.gap(sourced(item,'宝地温泉','you.ctrip.com')),'');
});
async function fixture(t, reply) {
  const workspace = await mkdtemp(join(tmpdir(),'li-test-'));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  const events=[];
  t.mock.method(globalThis,'fetch',async (_, init)=>reply(JSON.parse(init.body),init.signal));
  const run = (extra={}) => runAgenticLoop({baseUrl:'https://example.invalid',apiKey:'',model:'test',
    prompt:'test',history:[],systemPrompt:'',ctx:{workspace},timeoutMs:10000,maxIterations:5,
    onTextDelta(){},onThinkingDelta(){},onToolStart(){},onToolEnd(...args){events.push(args)},...extra});
  return {workspace,events,run};
}

test('follow-ups carry user subjects through adjacent field and date changes only',async()=>{
  const {followUp}=await import('../plugins/agents/src/agentic/follow-up.ts');
  const turns=(...qs)=>qs.flatMap(content=>[{role:'user',content},{role:'assistant',content:'另一个地方的博物馆'}]);
  assert.equal(followUp('那后天呢？',turns('今天辽宁阜新的天气。','明天呢'))?.query,'辽宁阜新后天天气');
  assert.equal(followUp('地址呢？',turns('阜新博物馆','开放时间呢'))?.query,'阜新博物馆地址');
  for(const prior of ['阜新博物馆和沈阳博物馆','不用联网，阜新博物馆','换个话题','我的酒店'])assert.equal(followUp('地址呢？',turns('阜新博物馆',prior)),undefined);
  assert.equal(followUp('那明天呢？',turns('丹东天气','讲一个故事')),undefined);
  const work=turns('MATLAB绘制曲线，保存为图片文件','加上图例');
  assert.equal(followUp('再改成蓝色',work)?.method,'MATLAB');
  for(const q of ['不用原方法，改成蓝色','换用Python','改成PDF','把另一份文档改成红色','今天的新闻'])assert.ok(!followUp(q,work)?.method);
});

test('acknowledgements avoid research while pending questions and instructions remain actionable',async t=>{
  let models=0;const {run,events}=await fixture(t,()=>{models++;return message('继续核对');});
  const history=[{role:'user',content:'哪里有温泉'},{role:'assistant',content:'出行前请核对是否临时检修。'}];
  assert.equal((await run({history,prompt:'嗯是。'})).text,'好的。');assert.equal(models,0);assert.equal(events.length,0);
  history[1].content='是否继续核对票价？';await run({history,prompt:'好的'});assert.equal(models,1);
  await run({history,prompt:'继续核对'});assert.equal(models,2);
});

test('text-only reformats retain the last response without sending tools or earlier topics',async t=>{
  const {run}=await fixture(t,({tools,messages})=>{assert.ok(!tools);assert.ok(!JSON.stringify(messages).includes('older topic'));assert.ok(JSON.stringify(messages).includes('prior response'));return message('short');});
  const history=[{role:'user',content:'older topic'},{role:'user',content:'explain'},{role:'assistant',content:'prior response'}];
  assert.equal((await run({history,prompt:'简短一点'})).text,'short');
});

test('chat carries checked outputs and change-detectable sources without replaying commands',async t=>{
  const {ChatService}=await import('../plugins/chat/src/index.ts');
  const {followUp}=await import('../plugins/agents/src/agentic/follow-up.ts');
  const {renderPlan,freshDestination}=await import('../plugins/agents/src/agentic/render-plan.ts');
  const {workspace}=await fixture(t,()=>assert.fail());
  const source='lines.geojson',file='lines.png',prompt='QGIS绘制多段线，保存为图片文件';
  const blocks=[{type:'text',text:'三条线'},...[source,file].map(path=>({type:'file',id:'ws:'+path,path})),
    {type:'toolCall',name:'write_file',args:{path:source,content:'source data'},isError:false},
    {type:'toolCall',name:'run_command',args:{command:'never_replay lines.geojson lines.png',outputs:[file]},output:'[结构校验通过] lines.png png ok',isError:false}];
  const chat={db:{all:()=>[{role:'assistant',user_id:'u',status:'done',agent_id:'li',content_json:JSON.stringify(blocks)},{role:'user',content_json:JSON.stringify([{type:'text',text:prompt}])}]}};
  const history=u=>ChatService.prototype.buildHistory.call(chat,'s','m',u);
  assert.equal(history('other')[1].turnFiles,undefined);
  const h=history('u'),q='把多段线的颜色改成红色',edit=followUp(q,h);
  assert.ok(!JSON.stringify(h).includes('never_replay'));assert.deepEqual(edit.files.checked,[file]);assert.equal(edit.files.sources[0].usedFor,file);
  const driver={name:'QGIS',prefix:String.raw`"D:\Program Files\QGIS 4.4.0\bin\python-qgis.bat" "D:\lisheng\software\nexus\data\li-drivers\gis_job.py"`};
  await writeFile(join(workspace,source),'source data');await writeFile(join(workspace,file),'old');
  const args={command:driver.prefix+' lines.geojson lines.png',outputs:[file]};
  if(process.platform==='win32'){
    assert.match(renderPlan(workspace,q,driver,'',edit).args.command,/lines.geojson render_.*png #ff0000$/);
    assert.notEqual(freshDestination(workspace,prompt,driver.prefix,args).outputs[0],file);
  }
  assert.equal(freshDestination(workspace,prompt+'指定保存为 lines.png',driver.prefix,args),undefined);
  assert.equal(freshDestination(workspace,prompt,driver.prefix,{...args,command:args.command+' && echo no'}),undefined);
  await writeFile(join(workspace,source),'changed');assert.equal(renderPlan(workspace,q,driver,'',edit).args,undefined);
  blocks.at(-1).isError=true;assert.deepEqual(history('u')[1].turnFiles.checked,[]);
});

test('latency advice needs matching independent tasks and retires after recovery',async()=>{
  const {transfer}=await import('../plugins/agents/src/agentic/transfer.ts');
  const {device}=await import('../plugins/agents/src/agentic/experience.ts');
  function row(outcome='未确认',id=device,goal=''){
    return {kind:'general',ms:50000,outcome,tools:JSON.stringify({_trace:{transfer:{device:id,goal,events:[]},resources:{cycles:{repeated:0},toolBatchMs:42000}}})};
  }
  const advise=rows=>transfer(()=>rows,new Set(),'general','task',{recommendations:[]}).start();
  assert.equal(advise([row(),row(),row('未确认','other'),row('未确认',device,'image')]),'');
  assert.match(advise([row(),row(),row()]),/工具等待/);
  assert.equal(advise([row('完成'),row('完成'),row(),row(),row()]),'');
});

test('progress distinguishes new evidence, repeated checks, new goals and deliberate waits',async()=>{
  const {taskProgress}=await import('../plugins/agents/src/agentic/progress.ts');
  const next=taskProgress();
  assert.ok(next(['1'],['a'],50000).gained);
  assert.ok(next(['1'],['a'],100).pivot);
  assert.ok(!next([],[],100).stuck);
  assert.ok(next(['1'],['a'],100).stuck);
  assert.ok(!next(['1'],['b'],30000).stuck);
  assert.ok(next(['1','2'],['a'],30000).gained);
  assert.ok(!next([],['a'],30000,true).repeated);
  assert.ok(next([],['c'],30000).review);
  assert.ok(!next([],['d'],30000).review);
});

test('identical parallel reads collapse but writes invalidate the following read',async t=>{
  let calls=0;
  const read=()=>tool('read_file',{path:'x.txt'});
  const {run,events,workspace}=await fixture(t,()=>calls++?message('done'):message('',read(),read(),tool('write_file',{path:'x.txt',content:'new'}),read()));
  await writeFile(join(workspace,'x.txt'),'old');
  await run();const reads=events.filter(e=>e[1]==='read_file');
  assert.equal(reads.length,2);assert.match(reads[0][2],/old/);assert.match(reads[1][2],/new/);
});

test('script edits cannot sustain an infinite loop of identical observations',async t=>{
  let n=0,pivot=false;
  const {run,workspace}=await fixture(t,({messages,tools})=>{
    pivot ||= messages[0].content.includes('再次得到相同证据');
    return tools?message('',tool('write_file',{path:'job.txt',content:String(++n)}),tool('run_command',{command:'node -v'})):message('done');
  });
  await run({ctx:{workspace,userRole:'superadmin'},maxIterations:12});
  assert.equal(n,3);assert.ok(pivot);
});

test('degenerate output cannot become a successful answer and an unstreamed reply can recover',async t=>{
  let count=0;const {run}=await fixture(t,()=>message(++count===1?'foundations '.repeat(60):'恢复正常'));
  const result=await run();assert.equal(result.text,'恢复正常');assert.equal(count,2);
});

test('recover actual hotel prices and synthesize an itinerary from facilities without more requests',async t=>{
  const {run,events}=await fixture(t,()=>assert.fail('no summary needed'));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async(_,args)=>{
    const room=args.query.includes('君澜');
    if(room)assert.match(args.query,/丹东 天沐君澜温泉酒店/);
    return {isError:false,text:'搜索来源：搜狗\n'+(room?'Title: 丹东天沐君澜温泉度假酒店\nURL: https://example.org/h\n￥ 399 起\n加床价：￥198/晚':'Title: 鸿河谷温泉\nURL: https://example.org/s\n建议游玩3-5小时。室外温泉、游泳馆、儿童水寨。')};
  });
  const history=[{role:'user',content:'辽宁省丹东市哪儿可以泡温泉'},{role:'assistant',content:'天沐君澜温泉度假酒店'}];
  const hotel=await run({prompt:'天沐君澜温泉酒店多少钱一晚',history});
  assert.match(hotel.text,/399 元起/);assert.doesNotMatch(hotel.text,/198/);
  for(const prompt of ['鸿河谷温泉一日游怎么安排比较好','鸿河谷温泉一日游行程怎么安排']){
    const answer=await run({prompt});assert.match(answer.text,/3-5小时[\s\S]*上午[\s\S]*游泳馆[\s\S]*下午[\s\S]*example.org/);
  }
  assert.equal(events.length,3);
});

test('weekend follow-up uses at most two searches and retains the resolved dates',async t=>{
  const {weekendDates}=await import('../plugins/agents/src/agentic/search-answer.ts');
  const {run,events}=await fixture(t,()=>assert.fail('no guess'));
  const prompt='帮我查一下天沐君澜这个周末的价格';
  const history=[{role:'user',content:'天沐君澜温泉酒店怎么预订'},{role:'assistant',content:'天沐君澜温泉酒店'}];
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({isError:true,text:'[未核实线索]\nTitle: 天沐君澜温泉酒店\nURL: https://example.org/h\n加床198元'}));
  const r=await run({prompt,history});assert.equal(events.length,2);assert.doesNotMatch(r.text,/198/);
  for(const d of weekendDates(prompt))assert.ok(r.text.includes(d));
});

test('follow-up context keeps the city and cooled searches reuse prior conversation evidence with a clear limit',async t=>{
  const queries=[];
  const {run,events}=await fixture(t,({messages})=>messages.at(-1).content.includes('停止调用工具')?message('根据之前查到的资料，丹东月亮岛位于振兴区，适合游玩。'):message('',tool('web_search',{query:'月亮岛附近住宿'})));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async ctx=>{
    queries.push(ctx.searchGoal);
    for(const source of ['Exa','360 搜索','搜狗','夸克','百度','必应'])ctx.searchFeedback.record({source,status:'skipped',ms:0,retryMs:50000});
    return {isError:true,text:'各来源均处于冷却'};
  });
  const history=[{role:'user',content:'丹东月亮岛自驾怎么走'},{role:'assistant',content:'丹东月亮岛位于丹东市振兴区，江心岛免费开放，适合看江景，建议傍晚前往并预留返程时间。'}];
  const r=await run({prompt:'月亮岛附近有什么住宿推荐',history});
  assert.ok(queries.every(q=>q.includes('丹东月亮岛')));
  assert.match(r.text,/丹东月亮岛/);assert.match(r.text,/未重新联网核实|尚未核实/);
  assert.equal(events.length,1);
});

test('unsupported distance and amount cannot be streamed or retained after revision',async t=>{
  let shown='',calls=0;
  const {run}=await fixture(t,()=>++calls===1?message('',tool('web_search',{query:'朝阳庵村 交通'})):message('可从镇上前往。\n距离20公里，包车300元。'));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({isError:false,text:'搜索来源：测试\nTitle: 朝阳庵村交通\nURL: https://example.org/x\n可从镇上前往。'}));
  const r=await run({prompt:'朝阳庵村合并后现在怎么过去',onTextDelta:s=>shown+=s});
  assert.equal(calls,3);assert.equal(r.text,shown);assert.doesNotMatch(r.text,/20公里|300元/);assert.match(r.text,/镇上/);
});

test('host snapshots avoid model calls, remain private and leave complex requests to planning',async t=>{
  const {run,events,workspace}=await fixture(t,({tools})=>{assert.ok(!tools.some(t=>t.function.name==='host_info'));return message('no host access');});
  const prompt='当前系统内存使用情况。';
  const r=await run({prompt,ctx:{workspace,userRole:'superadmin'}});assert.match(r.text,/GiB/);assert.equal(events.length,1);
  assert.equal((await run({prompt,ctx:{workspace,userRole:'superadmin',shared:true}})).text,'no host access');
  const {simpleHostRequest,beijingDay}=await import('../plugins/agents/src/agentic/result-checks.ts');
  assert.equal(simpleHostRequest('本机硬件信息并且检查硬盘'),false);
  assert.equal(beijingDay(Date.parse('2026-12-30T16:00:01Z')),'2026-12-31');
});

test('only a verified file-only request can skip the summary round',async t=>{
  let calls=0;
  const {run}=await fixture(t,()=>++calls===1?message('',tool('write_file',{path:'data.json',content:'{"a":1}',finalOutput:true})):message('解释结果'));
  const r=await run({prompt:'生成 JSON 文件'});assert.equal(calls,1);assert.match(r.text,/data.json/);
  calls=0;assert.equal((await run({prompt:'生成 data.json 并解释结果'})).text,'解释结果');assert.equal(calls,2);
});

test('independent verification binds only to files changed by this operation',async t=>{
  const {delivery}=await import('../plugins/agents/src/agentic/delivery.ts');
  const {workspace}=await fixture(t,()=>assert.fail());const plan=delivery(workspace,'生成 JSON 文件');
  await writeFile(join(workspace,'old.json'),'{}');
  await plan.execute('run_command',{command:'build'},false,async()=>{
    for(const file of ['a.json','b.json'])await writeFile(join(workspace,file),'{}');
    return {text:'ok',isError:false};
  },()=>assert.fail());
  assert.equal(plan.confirm('old.json',false),false);
  await writeFile(join(workspace,'a.json'),'[1]');assert.equal(plan.confirm('a.json',false),false);
  assert.equal(plan.pending().length,1);assert.ok(plan.confirm('b.json',false));assert.deepEqual(plan.pending(),[]);
});

test('different probes and script changes do not reset the budget for verified progress',async()=>{
  const {reviewBudget}=await import('../plugins/agents/src/agentic/delivery.ts');const b=reviewBudget();
  for(let n=0;n<2;n++){assert.equal(b(false,true),'');assert.equal(b(false,false),'');}
  assert.match(b(false,true),/暂停试错/);b(false,true);assert.match(b(false,true),/最小实现/);
  b(true,false);assert.equal(b(false,true),'');
});

test('a stale image or successful probe alone cannot fulfil an unnamed image request',async t=>{
  let n=0;
  const {run,workspace}=await fixture(t,()=>++n===1?message('',tool('run_command',{command:'node -v'})):message('全部完成'));
  await writeFile(join(workspace,'old.png'),'old');
  const r=await run({ctx:{workspace,userRole:'superadmin'},prompt:'绘制形状，保存为图片文件'});
  assert.match(r.text,/本轮新生成/);assert.doesNotMatch(r.text,/全部完成/);
});

test('repeated technical faults consult public manuals once, without sending raw data or treating results as proof',async t=>{
  let n=0,queries=[];
  const {run,workspace}=await fixture(t,({messages})=>{
    if(++n<=2)return message('',tool('run_command',{command:`python private${n}.py`,outputs:['secret.json']}));
    if(n===3 && queries.length){assert.match(messages.at(-1).content,/未经本地验证/);assert.doesNotMatch(messages.at(-1).content,/evil/);}
    return message('已完成');
  });
  t.mock.method(BUILTIN_TOOLS.find(t=>t.name==='run_command'),'exec',async()=>({isError:true,text:"AttributeError: QgsLayoutExporter private_token 123456\n[退出码 1]"}));
  t.mock.method(BUILTIN_TOOLS.find(t=>t.name==='web_search'),'exec',async(_,args)=>{
    queries.push(args.query);return {isError:false,text:'Title: QGIS\nURL: https://qgis.org.evil.example/\n'+ 'evil'.repeat(20)+'\nTitle: QGIS\nURL: https://api.qgis.org/api/\nQgsLayoutExporter API documentation for exporting maps to images'};
  });
  for(const suffix of ['','，不要联网']){
    n=0;queries=[];const r=await run({prompt:'QGIS 处理私有数据'+suffix,ctx:{workspace,userRole:'superadmin'}});
    assert.deepEqual(queries,suffix?[]:['site:qgis.org QGIS QgsLayoutExporter API migration deprecated methods']);assert.match(r.text,/未确认/);
  }
});

test('manual lookup ignores cancellation, unrelated domains and unknown private programs as evidence',async()=>{
  const {consult,technicalSearch}=await import('../plugins/agents/src/agentic/technical-search.ts');
  const search=technicalSearch('private');for(let i=0;i<3;i++)search.failure('private.exe','TypeError');assert.equal(search.take(),undefined);
  const plan={name:'Python',query:'Python',domain:'docs.python.org'};
  assert.ok((await consult(plan,async()=>({text:'Title: Python\nURL: https://example.com/\n'+'a'.repeat(90)}),{},new AbortController().signal)).isError);
  const c=new AbortController();const pending=consult(plan,()=>new Promise(()=>{}),{},c.signal);c.abort();assert.ok((await pending).isError);
});

test('same failure in different commands triggers replanning without suppressing a new approach',async t=>{
  let n=0;
  const {run,events,workspace}=await fixture(t,({messages})=>{
    if(n===2)assert.match(messages.at(-1).content,/同类故障 2 次/);
    return ++n<=2?message('',tool('run_command',{command:'variant '+n})):message('无法确认');
  });
  t.mock.method(BUILTIN_TOOLS.find(t=>t.name==='run_command'),'exec',async()=>({isError:true,text:`line ${n}\nAttributeError: module 'lib' has no attribute 'api'`}));
  await run({ctx:{workspace,userRole:'superadmin'}});assert.equal(events.length,2);
});

test('hourly table catches contradictory numbers before they stream and does not retry the search',async t=>{
  let n=0,shown='';
  const {run,events}=await fixture(t,({tools})=>{
    if(tools && n===0){n++;return message('',tool('web_search',{query:'hourly'}));}
    return message(n++===1?'最高温 -1.1℃':'最高温 -10℃');
  });
  t.mock.method(BUILTIN_TOOLS.find(t=>t.name==='web_search'),'exec',async()=>({isError:false,text:Array.from({length:24},(_,i)=>`| ${i}:00 | 14°F |`).join('\n')}));
  const r=await run({prompt:'分析温度记录',onTextDelta:d=>shown+=d});assert.equal(r.text,shown);assert.equal(shown,'最高温 -10℃');assert.equal(events.length,1);
});

test('verification rejects stale, empty and malformed files and does not repeat the command',async t=>{
  const {workspace}=await fixture(t,()=>message('ok'));
  const ctx={workspace,userRole:'superadmin'};
  const exec=(name,args)=>BUILTIN_TOOLS.find(t=>t.name===name).exec(ctx,args);
  for(const [path,data] of [['a.shp',Buffer.alloc(100)],['bad.png','not png'],['empty.geojson','{"type":"FeatureCollection","features":[]}'],['a.csv','header\n']]){
    await writeFile(join(workspace,path),data);assert.ok((await exec('verify_artifact',{path})).isError);
  }
  await writeFile(join(workspace,'result.json'),'[12]');
  assert.equal((await exec('run_command',{command:'node -v',outputs:['result.json']})).unchecked,true);
  assert.equal((await exec('verify_artifact',{path:'../other.json'})).isError,true);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  await writeFile(join(workspace,'ok.png'),png);assert.match((await exec('verify_artifact',{path:'ok.png'})).text,/1×1/);
  const denied=await exec('run_command',{command:'if exist inspect.py (ren inspect.py old.py)'});assert.match(denied.text,/不能为修复/);
});

test('default budget continues after a new verified milestone with work remaining',async t=>{
  let n=0;
  const {run}=await fixture(t,({tools})=>{
    n++;
    if(n<=38)return message('',tool('write_file',{path:`tmp${n}`,content:String(n)}));
    if(n===39)return message('',tool('write_file',{path:'first.json',content:'[1]'}));
    if(n===40){assert.ok(tools?.length);return message('',tool('write_file',{path:'second.json',content:'[2]'}));}
    return message('已完成');
  });
  assert.equal((await run({maxIterations:undefined,prompt:'生成 first.json 和 second.json'})).text,'已完成');assert.equal(n,41);
});

test('a checked output survives the failure and subsequent repair of a sibling',async t=>{
  let n=0;
  const {run,workspace}=await fixture(t,()=>{
    if(++n===1)return message('',tool('run_command',{command:`node -e "require('fs').writeFileSync('first.json','[1]')"`,outputs:['first.json','second.json']}));
    if(n===2)return message('',tool('run_command',{command:`node -e "require('fs').writeFileSync('second.json','[2]')"`,outputs:['second.json']}));
    return message('已完成');
  });
  assert.equal((await run({ctx:{workspace,userRole:'superadmin'},prompt:'生成 first.json 和 second.json'})).text,'已完成');assert.equal(n,3);
});

test('a requested runtime cannot be replaced by a guessed answer or an unrelated command',async t=>{
  let n=0,shown='';
  const {run,workspace}=await fixture(t,()=>++n===1?message('运行成功，猜测答案'):n===2?message('',tool('run_command',{command:'echo node'})):message('运行成功'));
  const result=await run({prompt:'用node计算 3+4',ctx:{workspace,userRole:'superadmin'},onTextDelta:t=>shown+=t});
  assert.equal(result.text,shown);assert.match(shown,/指定方法 node/);assert.doesNotMatch(shown,/运行成功|猜测答案/);
});

test('learn a verified repair before the next decision in the same task',async t=>{
  let n=0;
  const {run,workspace}=await fixture(t,({messages})=>{
    const prompt=messages[0].content;
    if(++n===1)return message('',tool('run_command',{command:'node -e "process.exit(1)"',outputs:['private.json']}));
    if(n===2){assert.match(prompt,/当前故障/);return message('',tool('run_command',{command:`node -e "require('fs').writeFileSync('private.json','[1]')"`,outputs:['private.json']}));}
    assert.match(prompt,/本轮经验.*同一目标验证恢复/);assert.doesNotMatch(prompt,/private\.json|process\.exit|当前故障/);
    return message('已完成');
  });
  assert.equal((await run({ctx:{workspace,userRole:'superadmin'}})).text,'已完成');assert.equal(n,3);
});

test('failed edit reads the actual target before replanning and requires a successful correction',async t=>{
  let round=0;
  const {run,workspace,events}=await fixture(t,({messages})=>{
    if(++round===1)return message('',tool('edit_file',{path:'a.txt',oldString:'stale',newString:'new'}));
    if(round===2){assert.match(messages.at(-1).content,/只读诊断[\s\S]+current/);return message('',tool('edit_file',{path:'a.txt',oldString:'current',newString:'new'}));}
    assert.match(messages[0].content,/编辑已在原目标成功/);assert.doesNotMatch(messages[0].content,/当前故障/);return message('修正成功');
  });
  await writeFile(join(workspace,'a.txt'),'current');
  assert.equal((await run()).text,'修正成功');assert.equal(await readFile(join(workspace,'a.txt'),'utf8'),'new');
  assert.deepEqual(events.map(e=>e[1]),['edit_file','read_file','edit_file']);
});

test('failed input edits stop dependent execution in the batch but leave independent work intact',async t=>{
  let n=0;const {run,workspace}=await fixture(t,()=>++n===1?message('',tool('edit_file',{path:'x.cjs',oldString:'bad',newString:'ok'}),tool('run_command',{command:'node x.cjs'}),tool('write_file',{path:'other.txt',content:'ok'})):message('未完成'));
  await writeFile(join(workspace,'x.cjs'),`require('fs').writeFileSync('ran.txt','old')`);
  await run({ctx:{workspace,userRole:'superadmin'}});assert.ok(!(await readdir(workspace)).includes('ran.txt'));assert.equal(await readFile(join(workspace,'other.txt'),'utf8'),'ok');
});

test('unsupported auxiliary files cannot erase a checked target or satisfy an explicit extra delivery',async t=>{
  const {delivery}=await import('../plugins/agents/src/agentic/delivery.ts');const {workspace}=await fixture(t,()=>assert.fail());
  const tool=BUILTIN_TOOLS.find(t=>t.name==='run_command');await writeFile(join(workspace,'job.cjs'),`require('fs').writeFileSync('data.json','[1]')`);
  for(const extra of [false,true]){
    const plan=delivery(workspace,'生成 JSON 文件'+(extra?'，另交付 job.cjs':''));const args={command:'node job.cjs',outputs:['data.json','job.cjs']};
    const r=await plan.execute('run_command',args,false,()=>tool.exec({workspace,userRole:'superadmin'},args),()=>assert.fail());
    assert.equal(r.unchecked,extra);assert.deepEqual(r.checkedPaths,['data.json']);assert.match(r.text,/未做结构检查/);
  }
});

test('vendor launchers isolate the import path without transforming compound shells',async()=>{
  const {isolatedLauncher}=await import('../plugins/agents/src/agentic/command-plan.ts');
  const cmd='"D:\\Vendor Tools\\python-app.bat" draw.py input.tif map.png';
  assert.match(isolatedLauncher(cmd),/sys.path.*runpy.*draw.py input.tif map.png/);
  assert.match(isolatedLauncher(cmd+' 2>&1'),/sys.path.*runpy.*map.png 2>&1$/);
  assert.equal(isolatedLauncher(cmd+' && echo ok'),cmd+' && echo ok');
  assert.equal(isolatedLauncher('python draw.py'),'python draw.py');
});

test('a checked image in a child directory counts only when changed, stderr merge preserves the real driver',async t=>{
  const {workspace}=await fixture(t,()=>assert.fail());
  const {mkdir}=await import('node:fs/promises');await mkdir(join(workspace,'maps'));
  const {delivery}=await import('../plugins/agents/src/agentic/delivery.ts');
  const driver=delivery(workspace,'QGIS绘制地图',{name:'QGIS',prefix:'python gis.py'});
  assert.equal(driver.matches('python gis.py x map.png 2>&1'),true);
  assert.equal(driver.matches('python gis.py x map.png && echo done 2>&1'),false);
  const plan=delivery(workspace,'绘制辽宁温度分布图，标注主要城市');
  const run=write=>plan.execute('run_command',{command:'cd maps && python draw.py'},false,async()=>{
    if(write)await writeFile(join(workspace,'maps','气温.png'),'test');return {text:'ok',isError:false};
  },async path=>({text:path,isError:false,verified:['png']}));
  assert.deepEqual((await run(true)).checkedPaths,['maps/气温.png']);assert.equal((await run(false)).checkedPaths,undefined);
});

test('read-only network preflight preserves explicit waits and avoids repeated warnings',async()=>{
  const {boundedLookup,retrievalBudget}=await import('../plugins/agents/src/agentic/command-plan.ts');
  const get='curl -s "https://example.org/q?a=1&b=2"';
  assert.match(boundedLookup(get,'绘制温度曲线'),/--max-time 10/);
  for(const q of [get+' -o file',get+' && echo ok','curl -X POST "https://example.org"'])assert.equal(boundedLookup(q,''),q);
  const plan=retrievalBudget('绘制地图');plan.save('map/fetch.py','urlopen(url,timeout=90)');
  assert.equal(plan.review('python render.py',300),'');assert.ok(plan.review('cd map && python fetch.py',300));assert.equal(plan.review('cd map && python fetch.py',300),'');
});

test('weather and admission follow-ups preserve the place, not assistant prose',async()=>{
  const {contextualLookup}=await import('../plugins/agents/src/agentic/lookup.ts');
  const {forecastPlan,searchCoverage}=await import('../plugins/agents/src/agentic/search-coverage.ts');
  assert.equal(forecastPlan('辽宁今天丹东的天气').topic,'丹东');
  const history=[{role:'user',content:'辽宁阜新瑞应寺'},{role:'assistant',content:'可加宝地温泉'}];
  assert.equal(contextualLookup('宝地温泉现在门票多少钱？',history),'宝地温泉现在门票多少钱？');
  assert.match(contextualLookup('门票现在到底多少钱？',history),/瑞应寺/);
  assert.match(searchCoverage(contextualLookup('那30元是现在的票价吗？',history)).first,/瑞应寺.*30元/);
});

test('rendering skips extra rounds only with matching input, feature count and labels',async t=>{
  const {renderPlan,renderReceipt}=await import('../plugins/agents/src/agentic/render-plan.ts');
  const {workspace}=await fixture(t,()=>assert.fail());
  const driver={name:'QGIS',prefix:'invalid gis_job.py'};
  const request='QGIS绘制5米等高线并标注高程，保存为图片文件';
  await writeFile(join(workspace,'dem.tif'),'data');assert.equal(renderPlan(workspace,request,driver).args,undefined);
  await writeFile(join(workspace,'dem2.tif'),'other');
  driver.prefix=String.raw`"D:\Program Files\QGIS 4.4.0\bin\python-qgis.bat" "D:\lisheng\software\nexus\data\li-drivers\gis_job.py"`;
  assert.equal(renderPlan(workspace,request,driver).args,undefined);
  const output='DEM range 1 100 interval 5.0 contours 19\nQGIS 4.4.0 features 19 type 1 size 1133 850 nonuniform';
  const receipt=(q,s)=>renderReceipt(q,'QGIS','gis_job.py dem.tif map.png #2266aa 5 --labels',['map.png'],s);
  assert.equal(receipt(request,output),'');assert.match(receipt(request,output+'\nverified elevation labels'),/map.png/);
  assert.equal(receipt('QGIS绘制辽宁地图，保存为图片文件',output),'');assert.equal(receipt('QGIS绘制5条多段线，保存为图片文件',output),'');
});

test('workspace refresh mirrors updates, prunes stale files and preserves session isolation',async t=>{
  const {FilesService}=await import('../plugins/files/src/index.ts');const {mkdir}=await import('node:fs/promises');
  const {workspace}=await fixture(t,()=>assert.fail());const service=Object.create(FilesService.prototype);
  Object.defineProperty(service,'db',{value:{dataDir:workspace,workspaceDir:u=>join(workspace,u)}});
  const owner=join(workspace,'owner');await mkdir(owner);
  for(let i=0;i<23;i++)await writeFile(join(owner,i+'.txt'),'orig');
  const {root}=await service.ensureSessionWorkspace('owner','s');
  await writeFile(join(root,'3.txt'),'local only');assert.equal(await readFile(join(owner,'3.txt'),'utf8'),'orig');
  await rm(join(owner,'2.txt'));await writeFile(join(owner,'4.txt'),'owner change');
  await service.ensureSessionWorkspace('owner','s');const files=await service.scanWorkspaceStateByRoot(root);
  assert.equal(files.size,22);assert.ok(!files.has('2.txt'));assert.equal(await readFile(join(root,'4.txt'),'utf8'),'owner change');
});

test('matching replacement output repairs a failed command, a different output cannot clear it',async t=>{
  let index=0,same=true;
  const {run,workspace}=await fixture(t,()=>{
    if(++index===1)return message('',tool('run_command',{command:'node -e "process.exit(1)"',outputs:['a.json']}));
    if(index===2)return message('',tool('run_command',{command:`node -e "require('fs').writeFileSync('${same?'a':'b'}.json','[1]')"`}));
    return message('已完成');
  });
  const ctx={workspace,userRole:'superadmin'};
  assert.equal((await run({ctx})).text,'已完成');index=0;same=false;
  assert.match((await run({ctx})).text,/未确认/);
});

test('temperature extrema are checked even when the number falls inside the range',async()=>{
  const {checkSeries}=await import('../plugins/agents/src/agentic/result-checks.ts');
  const series=Array.from({length:24},(_,i)=>i-10);
  assert.match(checkSeries('最高气温为 5℃，最低温 -4℃',series),/最高5℃、最低-4℃/);
  assert.equal(checkSeries('最高气温为 13℃，最低温 -10℃，当前 5℃',series),'');
});

test('explicit file requests are checked even without a model checklist',async t=>{
  let n=0,shown='';
  const {run,workspace}=await fixture(t,()=>{
    n++;if(n===1)return message('已保存');
    if(n===2)return message('',tool('write_file',{path:'data.json',content:'[1,2]'}));
    return message('完成');
  });
  const r=await run({prompt:'将数据保存为 data.json',onTextDelta:d=>shown+=d});
  assert.equal(r.text,shown);assert.equal(shown,'完成');assert.equal(await readFile(join(workspace,'data.json'),'utf8'),'[1,2]');
});

test('CCTV daily bulletin uses one dated authoritative request, no model or shell',async t=>{
  const midnight=Date.parse('2026-12-31T16:01:00Z');
  assert.equal(bulletinDate('今天新闻联播的内容',midnight),'20270101');
  assert.equal(bulletinDate('昨日新闻联播',midnight),'20261231');
  assert.equal(rankResults('今天新闻联播的内容','来源\nTitle: 12月31日《新闻联播》主要内容\nURL: https://example.org/old\n1 天前 · 今天《新闻联播》主要内容有',midnight),'');
  assert.equal(rankResults('今天新闻联播的内容','来源\nTitle: 《新闻联播》主要内容\nURL: https://example.org/old\n2 天之前 · 今天《新闻联播》主要内容有',midnight),'');
  const {run,events}=await fixture(t,()=>assert.fail('unexpected inference'));
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'https://tv.cctv.com/lm/xwlb/day/20261230.shtml');
    const tag=(day,title)=>`<a href="https://tv.cctv.com/2026/12/${day}/VIDE123.shtml" title="${title}">`;
    return new Response(tag(30,'《新闻联播》 20261230 19:00')+tag(29,'[视频]旧闻')+tag(30,'[视频]政策发布').repeat(2));
  });
  const result=await run({prompt:'2026年12月30日新闻联播的内容'});
  assert.equal(events.length,1);assert.equal(result.text.match(/政策发布/g).length,1);assert.doesNotMatch(result.text,/旧闻/);
});

test('explicit user depth overrides personal default but a model guess cannot override it',async t=>{
  const args=[];
  const {run}=await fixture(t,({messages})=>messages.some(m=>m.role==='tool')?message('done'):message('',tool('web_search',{query:'asyncio timeout',numResults:5})));
  t.mock.method(BUILTIN_TOOLS.find(t=>t.name==='web_search'),'exec',async(_,a)=>{args.push(a);return {isError:false,text:'搜索来源：测试\nTitle: asyncio timeout\nURL: https://example.org/a\nThis is a Python reference.'};});
  await run({prompt:'asyncio timeout'});await run({prompt:'asyncio timeout 返回 8 条'});
  await run({prompt:'帮我从大众点评搜一下阜新美食排行榜'});
  assert.deepEqual(args.map(a=>a.numResults),[20,8,20]);assert.equal(args[2].query,'阜新 美食 排行榜 site:dianping.com');
});

test('a single venue price question cannot keep searching or delegate after an evidence gap',async t=>{
  const {run,events}=await fixture(t,({tools})=>tools?message('',tool('web_search',{query:'another query'})):message('未核实'));
  t.mock.method(BUILTIN_TOOLS.find(t=>t.name==='web_search'),'exec',async()=>({isError:true,text:'无可靠人均资料'}));
  await run({prompt:'红玛瑙夜市人均消费大概多少钱',history:[{role:'user',content:'阜新红玛瑙夜市有哪些必吃小吃'}]});
  assert.deepEqual(events.map(e=>e[1]),['web_search']);
});

test('one search for repeated keywords in a batch, default count visible to model and tool',async t=>{
  let rounds=0;
  const {run,events}=await fixture(t,({messages})=>{
    if(!rounds++)return message('',tool('web_search',{query:'Python asyncio timeout'}),tool('web_search',{query:' python  asyncio Timeout '}));
    const calls=messages.find(m=>m.tool_calls)?.tool_calls;
    assert.equal(calls.length,1);
    assert.equal(JSON.parse(calls[0].function.arguments).numResults,20);
    return message('ok');
  });
  const args=[];
  t.mock.method(BUILTIN_TOOLS.find(t=>t.name==='web_search'),'exec',async(_,a)=>{args.push(a.numResults);return {isError:false,text:'Python asyncio timeout documentation'};});
  await run();assert.deepEqual(args,[20]);assert.equal(events.length,1);assert.equal(rounds,2);
});

test('quick lookup uses one good search, rejects side effects, retries only stale evidence',async t=>{
  const web=BUILTIN_TOOLS.find(v=>v.name==='web_search');let calls=0,stale=false;
  const hit=day=>`搜索来源：测试\nTitle: 航天新闻\nURL: https://example.org/${day}\n${day} 火箭发射`;
  t.mock.method(web,'exec',async()=>({isError:false,text:hit(stale && ++calls===1?'2025-12-30':'2026-12-30')}));
  const {run,events,workspace}=await fixture(t,({tools,messages})=>{
    if (!tools) {assert.match(messages.at(-2).content,/2026-12-30/);return message('ok');}
    assert.deepEqual(tools.map(t=>t.function.name),['web_search']);
    return message('',tool('run_command',{command:'echo no'}),tool('web_search',{query:'航天'+messages.length}),tool('web_search',{query:'extra'}));
  });
  const task={prompt:'搜索2026年12月30日的航天新闻',ctx:{workspace,userRole:'superadmin'}};
  assert.equal((await run(task)).text,'ok');assert.equal(events.length,1);
  stale=true;assert.equal((await run(task)).text,'ok');assert.equal(events.length,3);
  assert.equal(rankResults('搜索航天新闻',hit('2026-12-30').replace('航天新闻','篮球')),'');
  for(const request of ['搜索新闻并保存文件','搜索新闻并对比多家报道','查一下我的记忆','搜索工作区文件','编写新闻脚本']) assert.equal(quickLookup(request),false);
});

test('recover a named list from the original article, never infer count from the title',async t=>{
  const {run}=await fixture(t,()=>assert.fail('no synthesis needed'));
  const queries=[];
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async(_,args)=>{
    queries.push(args.query);return {isError:true,text:`搜索失败：Exa 限流\n[未核实线索]\nTitle: 资中特色名小吃评选结果\nURL: https://www.sohu.com/a/12345_1234?ignore=1\n名单里包括双椒干拌面`};
  });
  let reads=0;
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    reads++;assert.equal(url,'https://www.sohu.com/a/12345_1234');assert.equal(opts.redirect,'error');
    return new Response('<title>资中特色名小吃评选</title><article><p>公示名单</p><script>bad()</script><p>一、面食类</p><p>双椒干拌面</p><p>罗泉豆腐</p></article>',{headers:{'Content-Type':'text/html'}});
  });
  const ok=await run({prompt:'资中2道名小吃具体有哪些'});assert.match(ok.text,/1\. 双椒干拌面\n2\. 罗泉豆腐/);assert.doesNotMatch(ok.text,/bad|ignore/);
  const partial=await run({prompt:'资中25道名小吃具体有哪些'});assert.match(partial.text,/尚未逐条核实/);assert.equal(reads,2);assert.equal(queries.length,4);
});

test('a single local dish triggers a new query and an excluded dish cannot satisfy the request',async t=>{
  const {run}=await fixture(t,()=>message('罗泉豆腐、球溪鲶鱼'));
  const queries=[];
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async(_,args)=>{
    queries.push(args.query);return {isError:false,text:'搜索来源：测试\nTitle: 资中名小吃\nURL: https://example.org/d\n'+(queries.length%2?'资中兔子面':'罗泉豆腐、球溪鲶鱼')};
  });
  for(const prompt of ['四川省资中县的美食有哪些？','资中兔子面除了兔子面还有什么好吃的'])assert.match((await run({prompt})).text,/罗泉豆腐/);
  assert.equal(queries.length,4);assert.ok(queries.every(q=>!q.includes('餐厅')));
});

test('a premature model answer cannot skip an unused recovery query after weak search results',async t=>{
  const {run}=await fixture(t,({tools})=>tools?message('',tool('web_search',{query:'古镇票务'})):message('成人票30元'));
  const queries=[];
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async(_,args)=>{
    queries.push(args.query);
    if(queries.length===3)return {isError:false,text:'搜索来源：测试\nTitle: 罗泉古镇门票\nURL: https://example.org/price\n成人票30元'};
    return {isError:true,text:'Exa 限流\n[未核实线索]\nTitle: 罗泉古镇介绍\nURL: https://example.org/info\n当地建筑历史悠久'};
  });
  const answer=await run({prompt:'罗泉古镇门票多少钱'});
  assert.match(answer.text,/成人票30元/);assert.equal(new Set(queries).size,3);
});

test('a rewritten hotel query cannot silently switch districts or approve unrelated leads',async t=>{
  const {run}=await fixture(t,()=>message('',tool('web_search',{query:'济南起步区酒店',evidenceGoal:'济南起步区酒店有哪些'})));
  const queries=[];
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async(_,args)=>{
    queries.push(args.query);return {isError:true,text:'[未核实线索]\nTitle: 济南起步区新区酒店\nURL: https://example.org/a\n示例酒店 地址：济南市示例路1号'};
  });
  const r=await run({prompt:'山东新区有哪些宾馆？'});
  assert.equal(queries.length,2);assert.ok(queries.every(q=>q.includes('山东新区')));assert.match(r.text,/所在城市/);assert.doesNotMatch(r.text,/济南/);
});

test('a recovered ticket page supports a quote but cannot prove the lowest price',async t=>{
  const {run}=await fixture(t,()=>message('成人票75元。\n这里全网最低。'));
  const url='https://touch.piao.qunar.com/touch/detail_518191.html';
  const real=globalThis.fetch;let reads=0,searches=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    if(!String(u).includes('qunar.com'))return real(u,o);
    reads++;assert.equal(u,url);assert.equal(o.redirect,'error');
    return new Response('<title>宝地温泉门票</title>阜新县 成人票 &yen; 75 起 <div class="mp-recommend">其他景区成人票 ¥15</div>',{headers:{'content-type':'text/html'}});
  });
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>{
    searches++;return {isError:true,text:`Exa 限流\n[未核实线索]\nTitle: 宝地温泉门票\nURL: ${url}?tracking=1\n价格待查`};
  });
  const answer=await run({prompt:'阜新宝地温泉门票哪里买最便宜'});
  assert.equal(reads,1);assert.equal(searches,2);assert.match(answer.text,/尚不能确认/);assert.match(answer.text,/75/);assert.doesNotMatch(answer.text,/全网最低|15元/);
});

test('a fully cooled pool ends a quick lookup immediately without a model guess',async t=>{
  const {run,events}=await fixture(t,()=>assert.fail('no model required'));
  t.mock.method(BUILTIN_TOOLS.find(v=>v.name==='web_search'),'exec',async ctx=>{
    for(const source of ['Exa','百度','360 搜索','必应'])ctx.searchFeedback.record({source,status:'skipped',ms:0,retryMs:50000});
    return {isError:true,text:'各来源均限流'};
  });
  assert.match((await run({prompt:'本溪水洞门票多少钱'})).text,/未能核实/);assert.equal(events.length,1);
});

test('place lookup retries weak evidence with a new query before summarizing, never guesses if both attempts fail',async t=>{
  let answers=0,valid=true;
  const {run,events}=await fixture(t,({tools,messages})=>{
    answers++;assert.equal(tools,undefined);assert.match(messages.at(-2).content,/30元/);return message('成人票30元');
  });
  const queries=[];
  t.mock.method(BUILTIN_TOOLS.find(v=>v.name==='web_search'),'exec',async(ctx,args)=>{
    queries.push(args.query);
    const body=valid && queries.length===2?'鸭绿江断桥门票成人票30元':'仅提供订票服务';
    return {text:`搜索来源：test\nTitle: 鸭绿江断桥门票\nURL: https://example.org/ticket\n${body}`,isError:false};
  });
  const prompt='鸭绿江断桥门票多少钱';
  assert.match((await run({prompt})).text,/成人票30元[\s\S]*example.org\/ticket/);assert.notEqual(queries[0],queries[1]);
  assert.deepEqual(events.map(e=>e[3]),[true,false]);valid=false;
  assert.match((await run({prompt})).text,/未能核实/);assert.equal(answers,1);assert.equal(queries.length,4);
});

test('a mismatched citation gets one synthesis repair without repeating searches or leaking the draft',async t=>{
  let n=0,shown='';const {run,events}=await fixture(t,()=>message(++n===1?'链接 https://wrong.example/':'成人票30元'));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({text:'搜索来源：测试\nTitle: 某某公园门票\nURL: https://example.org/ticket\n成人票 ¥ 30',isError:false}));
  const r=await run({prompt:'某某公园门票多少钱',onTextDelta:d=>shown+=d});
  assert.equal(r.text,shown);assert.match(shown,/成人票30元[\s\S]*example.org/);assert.doesNotMatch(shown,/wrong/);assert.equal(events.length,1);
});

test('unsubstantiated ticket prices are replaced with retrieved evidence',async t=>{
  const {run}=await fixture(t,()=>message('成人票130元'));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({text:'搜索来源：测试\nTitle: 鸭绿江断桥门票\nURL: https://example.org/ticket\n成人票 ¥ 30',isError:false}));
  const r=await run({prompt:'鸭绿江断桥门票多少钱'});
  assert.doesNotMatch(r.text,/130元/);assert.match(r.text,/¥ 30/);
});

test('an unsupported link is stripped while the verified answer remains',async t=>{
  const {run}=await fixture(t,()=>message('成人票30元，购票请看 https://wrong.example/ticket。\n开放时间：8:00-17:00。'));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({text:'搜索来源：测试\nTitle: 鸭绿江断桥门票\nURL: https://example.org/ticket\n成人票 ¥ 30，开放时间 8:00-17:00',isError:false}));
  const r=await run({prompt:'鸭绿江断桥门票多少钱'});
  assert.match(r.text,/成人票30元/);assert.match(r.text,/开放时间：8:00-17:00/);assert.match(r.text,/example\.org\/ticket/);
  assert.doesNotMatch(r.text,/wrong\.example/);assert.match(r.text,/已省略/);
});

test('normalized source links are accepted without a false citation warning',async t=>{
  const {run}=await fixture(t,()=>message('成人票30元，详见 https://www.example.org/ticket/?utm_source=share。'));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({text:'搜索来源：测试\nTitle: 鸭绿江断桥门票\nURL: https://example.org/ticket\n成人票 ¥ 30',isError:false}));
  const r=await run({prompt:'鸭绿江断桥门票多少钱'});
  assert.match(r.text,/www\.example\.org\/ticket\/\?utm_source=share/);
  assert.doesNotMatch(r.text,/未能与检索记录对应/);assert.doesNotMatch(r.text,/已省略/);
});

test('only the line with an unsupported amount is removed from the answer',async t=>{
  const {run}=await fixture(t,()=>message('成人票30元。\n儿童票130元。'));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({text:'搜索来源：测试\nTitle: 鸭绿江断桥门票\nURL: https://example.org/ticket\n成人票 ¥ 30',isError:false}));
  const r=await run({prompt:'鸭绿江断桥门票多少钱'});
  assert.match(r.text,/成人票30元/);assert.doesNotMatch(r.text,/130元/);assert.match(r.text,/已省略/);
  assert.match(r.text,/参考资料：https:\/\/example\.org\/ticket/);
});

test('weak search results reach the model for replanning even when Exa is rate limited',async t=>{
  let n=0;
  const {run,events}=await fixture(t,({tools,messages})=>{
    if(messages.at(-1).content.includes('仅有子问题证据')){assert.ok(tools);return message('据资料建议游览当地古镇');}
    assert.match(messages.at(-1).content,/古镇线索/);
    return message('',tool('web_search',{query:'资中县 旅游 景点',evidenceGoal:'资中县旅游景点有哪些'}));
  });
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async(ctx,args)=>{
    if(!n++)return {isError:true,text:'Exa 限流\n[未核实线索，仅用于调整查询]\nTitle: 古镇线索\nURL: https://example.org/a'};
    assert.equal(ctx.searchGoal,'资中县旅游景点有哪些');
    return {isError:false,text:'搜索来源：测试\nTitle: 资中县旅游景点\nURL: https://example.org/b\n资中县罗泉古镇'};
  });
  const r=await run({prompt:'资中县两日游怎么安排行程'});assert.equal(events.length,2);assert.match(r.text,/古镇/);assert.match(r.text,/尚未核实/);
});

test('a premature summary is withheld until every declared deliverable has tool evidence',async t=>{
  let round=0,shown='';
  const {run,workspace,events}=await fixture(t,({messages})=>{
    round++;
    if(round===1)return message('',tool('write_file',{taskItems:['first','second'],taskItem:1,path:'one',content:'A'}));
    if(round===2)return message('premature');
    if(round===3){assert.match(messages[0].content,/还有 1 项/);return message('',tool('write_file',{taskItem:2,path:'two',content:'B'}));}
    return message('both delivered');
  });
  const r=await run({prompt:'写入两个文件',onTextDelta:d=>shown+=d});
  assert.equal(r.text,'both delivered');assert.equal(r.text,shown);assert.equal(events.length,2);
  assert.equal(await readFile(join(workspace,'two'),'utf8'),'B');
});

test('unresolved checklist preserves partial results, flags missing work and avoids replay',async t=>{
  const {run,events}=await fixture(t,({messages})=>messages.length===2?message('',tool('write_file',{path:'a',content:'A',taskItems:['文件一','文件二'],taskItem:1})):message('第一项有结果'));
  const r=await run({prompt:'创建两个文件'});assert.equal(events.length,1);assert.match(r.text,/第一项有结果/);assert.match(r.text,/尚未核实[\s\S]*文件二/);
});

test('review recovers only literal evidence across search rounds and never streams model picks',async t=>{
  let n=0,shown='';
  const {run}=await fixture(t,({tools,messages})=>{
    if(tools)return message('',tool('web_search',{query:'航天'+n}));
    assert.match(messages.at(-1).content,/首颗卫星已入轨/);
    return message(JSON.stringify([{id:1,quote:'首颗卫星已入轨'},{id:2,quote:'编造的发射日期'}]));
  });
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({isError:true,text:`[未核实线索]\nTitle: 航天进展\nURL: https://example.org/${++n}\nPublished: N/A\nHighlights:\n${n===1?'首颗卫星已入轨':'尚无其他数据'}`}));
  const r=await run({prompt:'搜索航天新闻',onTextDelta:d=>shown+=d});
  assert.equal(shown,r.text);assert.match(shown,/example.org\/1[\s\S]*首颗卫星已入轨/);assert.doesNotMatch(shown,/编造|quote/);
});

test('a stalled sequence can pivot and recover the missing item without repeating writes',async t=>{
  let round=0;
  const {run,events}=await fixture(t,({messages,tools})=>{
    round++;
    if(round<=3)return message('',tool('write_file',{path:'one',content:'A',taskItems:['first','second'],taskItem:1}));
    if(round===4){assert.ok(tools);assert.match(messages[0].content,/还有 1 项/);return message('',tool('write_file',{path:'two',content:'B',taskItem:2}));}
    return message('both delivered');
  });
  const r=await run({prompt:'写入两个文件',maxIterations:7});assert.equal(r.text,'both delivered');assert.equal(events.filter(e=>e[2].includes('已跳过')).length,2);
});

test('simple reads finish immediately, changed search keywords without new links do not extend the loop',async t=>{
  let n=0;
  const {run,events,workspace}=await fixture(t,({tools})=>{
    if(!tools)return message('answer');
    if(tools.length===1)return message('',tool('read_file',{path:'a.txt'}));
    return message('',tool('web_search',{query:'query'+(++n)}));
  });
  t.mock.method(BUILTIN_TOOLS.find(v=>v.name==='web_search'),'exec',async()=>({isError:false,text:`Title: ${n}\nURL: https://example.org/shared`}));
  await writeFile(join(workspace,'a.txt'),'test');
  assert.equal((await run({prompt:'读取 a.txt'})).text,'```text\ntest\n```');assert.equal(events.length,1);
  assert.equal((await run({prompt:'对比不同来源'})).text,'answer');assert.equal(n,3);
});

test('unconfirmed writes cannot stream a success claim, verified corrections clear the warning',async t=>{
  let fix=false,shown='';
  const {run,workspace}=await fixture(t,({messages})=>{
    if(messages.length===2)return message('',tool('write_file',{path:'a'}));
    if(fix && messages.length===4)return message('',tool('write_file',{path:'a',content:'修改后'}));
    return message('已写入');
  });
  const r=await run({onTextDelta:d=>shown+=d});assert.equal(shown,r.text);assert.doesNotMatch(shown,/已写入/);assert.match(shown,/未确认/);
  fix=true;assert.equal((await run()).text,'已写入');assert.equal(await readFile(join(workspace,'a'),'utf8'),'修改后');
});

test('simple reads preserve fenced text and report incomplete coverage and unsafe edits',async t=>{
  const {workspace,run}=await fixture(t,()=>assert.fail('no inference'));
  const call=(name,args)=>BUILTIN_TOOLS.find(b=>b.name===name).exec({workspace},args);
  await writeFile(join(workspace,'a.txt'),'```\n'+('line\n'.repeat(2100)));
  assert.match((await run({prompt:'读取 a.txt'})).text,/^````text[\s\S]*部分内容.*offset=2001/);
  assert.ok((await call('read_file',{path:'a.txt',offset:9999})).isError);
  await writeFile(join(workspace,'b.txt'),'aaa');assert.ok((await call('edit_file',{path:'b.txt',oldString:'aa',newString:'x'})).isError);
  await writeFile(join(workspace,'b.txt'),Buffer.from([255,65]));assert.ok((await call('edit_file',{path:'b.txt',oldString:'A',newString:'B'})).isError);
  assert.deepEqual(await readFile(join(workspace,'b.txt')),Buffer.from([255,65]));
  for(let i=0;i<500;i+=25)await Promise.all(Array.from({length:25},(_,j)=>writeFile(join(workspace,`entry-${i+j}`),'')));
  assert.match((await call('list_dir',{})).text,/下页 offset=501/);
  assert.match((await call('list_dir',{offset:501})).text,/501~502/);
});

test('MCP checks structured failures, absent responses and structured-only data',async t=>{
  const pool=getMcpPool();let result;
  t.mock.method(pool,'httpRpc',async()=>({result}));
  const call=()=>pool.callTool({transport:'http'},'test',{});
  await assert.rejects(call(),/状态未知/);
  result={content:[{type:'text',text:'ok'}],structuredContent:{success:false,message:'rejected'}};await assert.rejects(call(),/rejected/);
  result={content:[],structuredContent:{count:3}};assert.equal(await call(),'{"count":3}');
});

test('quick search cannot skip retrieval or stream an invented source',async t=>{
  const {run,events}=await fixture(t,()=>message('参考 https://invented.example/news'));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({text:'搜索来源：测试\nTitle: 航天新闻\nURL: https://example.org/source\n航天新闻 火箭发射',isError:false}));
  let shown='';const r=await run({prompt:'搜索航天新闻',onTextDelta:d=>shown+=d});
  assert.equal(events.length,1);assert.equal(shown,r.text);assert.doesNotMatch(shown,/invented/);assert.match(shown,/example.org/);
});

test('two workers overlap, edit copies, run real code and preserve parent and result order',async t=>{
  let active=0, peak=0, reports, schemas=[];
  const {workspace,run,events}=await fixture(t,async ({messages,tools})=>{
    const names=tools.map(t=>t.function.name);
    const results=messages.filter(m=>m.role==='tool');
    if(names.includes('delegate')) {
      if(!results.length) return message('',...['left','right'].map(task=>tool('delegate',{mode:'run',task,files:['input.js']})));
      reports=results; return message('done');
    }
    schemas.push(names);
    if(results.length) return message(results.at(-1).content);
    peak=Math.max(peak,++active);
    await new Promise(r=>setTimeout(r,30)); active--;
    const label=messages[1].content.split('\n')[0];
    return message('',tool('read_file',{path:'input.js'}),tool('edit_file',{path:'input.js',oldString:'original',newString:label}),
      tool('write_file',{path:'main.js',content:'require("./input.js")'}),tool('run_command',{command:'node main.js'}));
  });
  await writeFile(join(workspace,'input.js'),'console.log("original")');
  const result=await run({ctx:{workspace,userRole:'superadmin'}});
  assert.equal(result.stopReason,'stop');assert.equal(peak,2);
  assert.deepEqual(events.filter(e=>e[3]),[]);
  assert.equal(new Set(events.map(e=>e[0])).size,10);
  assert.ok(schemas.every(s=>!s.includes('memory_save')&&!s.includes('delegate')&&!s.includes('web_search')));
  assert.match(reports[0].content,/left/);assert.match(reports[1].content,/right/);
  assert.equal(await readFile(join(workspace,'input.js'),'utf8'),'console.log("original")');
  assert.equal((await readdir(workspace)).length,3);
});

test('no permission escalation or recursive tools even for fabricated calls',async t=>{
  const {run,events}=await fixture(t,({messages,tools})=>{
    if(messages.length>2) return message('checked');
    if(tools.some(t=>t.function.name==='delegate')) return message('',tool('delegate',{task:'run',mode:'run'}),tool('delegate',{task:'edit',mode:'work'}),tool('delegate',{task:'copy',mode:'work',files:['../outside']}));
    return message('',tool('run_command',{command:'echo forbidden'}),tool('delegate',{task:'nested'}),tool('write_file',{path:'../bad',content:'bad'}));
  });
  await run();assert.equal(events.filter(e=>e[3]).length,5);
});

test('invalid writes never erase data, nonzero command exit is a failure and IDs match',async t=>{
  let followup;
  const {workspace,run,events}=await fixture(t,({messages})=>{
    if(messages.length===2) return message('',tool('write_file',{path:'a'}),tool('run_command',{command:'node -e "process.exit(3)"'}));
    followup=messages;return message('failed safely');
  });
  await writeFile(join(workspace,'a'),'keep');await run({ctx:{workspace,userRole:'superadmin'}});
  assert.equal(await readFile(join(workspace,'a'),'utf8'),'keep');
  assert.deepEqual(events.map(e=>e[3]),[true,true]);
  assert.deepEqual(followup[2].tool_calls.map(c=>c.id),followup.slice(3).map(m=>m.tool_call_id));
  assert.ok(followup.slice(3).every(m=>m.content.includes('工具失败')));
});

test('retry transient failure with tools intact, never replay partial streamed text',async t=>{
  let count=0;
  const {run}=await fixture(t,({tools})=>{
    count++;if(count===1)return new Response('',{status:503});
    if(!tools?.length) return message('unexpected');
    return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  });
  assert.equal((await run()).stopReason,'error');assert.equal(count,2);
});

test('failed endpoints cannot be cited as retrieved data without later evidence',async()=>{
  const {sourceChecks}=await import('../plugins/agents/src/agentic/result-checks.ts');
  const c=sourceChecks(),line='数据来源 https://example.org/api';
  c.observe('run_command',true,'timeout','curl https://example.org/api?q=1');
  assert.ok(c.unsupported(line));assert.ok(!c.unsupported(line+' 请求失败'));
  c.observe('web_search',false,'URL: https://example.org/api');assert.ok(!c.unsupported(line));
});

test('live additions retain missing output checks for both requests',async t=>{
  const live=new LiveInput('u');live.offer('u',async()=>({text:'再保存为 new.txt'}));
  const {run}=await fixture(t,()=>message('已全部完成'));
  const r=await run({live,prompt:'保存为 old.txt'});
  assert.match(r.text,/old.txt/);assert.match(r.text,/new.txt/);assert.doesNotMatch(r.text,/已全部完成/);
});

test('live input preserves completed tools, skips stale actions and drains in order',async t=>{
  const live=new LiveInput('u');let rounds=0;
  const {run,workspace}=await fixture(t,({messages})=>{
    if (++rounds===1) return message('',tool('write_file',{path:'first',content:'keep'}),tool('write_file',{path:'obsolete',content:'skip'}));
    assert.deepEqual(messages.slice(-2).map(m=>m.content),['second','third']);
    assert.equal(messages.filter(m=>m.role==='tool').length,2);
    return message('done');
  });
  const r=await run({live,onToolStart(){
    assert.equal(live.offer('other',async()=>({text:'wrong'})),false);
    for(const text of ['second','third'])live.offer('u',async()=>({text}));
  }});
  assert.equal(r.text,'done');assert.deepEqual(await readdir(workspace),['first']);
  assert.equal(live.offer('u',async()=>({text:'late'})),false);
});

test('stalled successful writes end in one tool-free answer, verified work runs only once',async t=>{
  let n=0;
  const {run,events}=await fixture(t,({tools})=>{
    n++;return tools?message('',tool('write_file',{path:'result',content:'ok'})):message('done');
  });
  assert.equal((await run()).text,'done');assert.equal(n,4);
  assert.equal(events.filter(e=>e[2].includes('已跳过')).length,2);
});

test('save once, identify conflicts and reuse the verified correction',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE memories(id,title,content,tags_json,scope,owner_user_id,enabled,created_at,updated_at);CREATE TABLE resource_grants(resource_type,resource_id,user_id,granted)');
  const ctx={userId:'a',db:Object.fromEntries(['get','run','all'].map(k=>[k,(q,...args)=>db.prepare(q)[k](...args)]))};
  const call=(name,args)=>BUILTIN_TOOLS.find(t=>t.name===name).exec(ctx,args);
  const args={title:'editor',content:'one'};
  await call('memory_save',args);await call('memory_save',args);
  assert.equal((await call('memory_save',{...args,content:'different'})).isError,true);
  const rows=db.prepare('select id from memories').all();assert.equal(rows.length,1);
  await call('memory_update',{id:rows[0].id,content:'two'});
  assert.match((await call('memory_search',{query:'editor'})).text,/two/);db.close();
});

test('MCP receives only its arguments and an unknown outcome survives unrelated verified work',async t=>{
  let round=0,submitted=0;
  const pool=getMcpPool();
  t.mock.method(pool,'listTools',async()=>[{name:'save',inputSchema:{type:'object',properties:{id:{type:'string'}}}}]);
  t.mock.method(pool,'callTool',async(s,name,args)=>{submitted++;assert.deepEqual(args,{id:'a'});throw Error('timeout');});
  const {run,workspace}=await fixture(t,()=>{
    if(++round<=2)return message('',tool('mcp_demo_save',{taskItems:['远端保存','本地保存'],taskItem:1,id:'a'}));
    if(round===3)return message('',tool('write_file',{path:'copy',content:'ok',taskItem:2}));
    return message('已全部完成');
  });
  const r=await run({maxIterations:7,ctx:{workspace,userId:'a',db:{get:()=>({transport:'http',scope:'user',owner_user_id:'a'})},mcpServers:[{principal:'a',resource:'s1',name:'demo',transport:'http',revision:'v'}]}});
  assert.equal(submitted,1);assert.match(r.text,/本地保存[\s\S]*尚未核实[\s\S]*远端保存/);assert.doesNotMatch(r.text,/已全部完成/);
});

test('private memory stays private for admin, grant types and MCP caches are independent, revocation stops calls',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  sql.exec(`CREATE TABLE resource_grants(resource_type,resource_id,user_id,granted);
    CREATE TABLE mcp_user_settings(user_id,server_id,enabled,updated_at);
    CREATE TABLE memories(id,title,content,tags_json,scope,owner_user_id,enabled,created_at,updated_at);
    CREATE TABLE mcp_servers(id,scope,owner_user_id,enabled,updated_at,transport);
    INSERT INTO memories VALUES('same','note','privateNote','[]','user','a',1,'','');
    INSERT INTO resource_grants VALUES('skill','same','b',1);
    INSERT INTO mcp_servers VALUES('same','user','a',1,'v','http');`);
  const db=Object.fromEntries(['get','run','all'].map(k=>[k,(q,...args)=>sql.prepare(q)[k](...args)]));
  const ctx={userId:'b',userRole:'superadmin',db};
  const call=(name,args)=>BUILTIN_TOOLS.find(t=>t.name===name).exec(ctx,args);
  assert.doesNotMatch((await call('memory_search',{})).text,/privateNote/);
  db.run("INSERT INTO resource_grants VALUES('memory','same','b',1)");
  assert.match((await call('memory_search',{})).text,/privateNote/);
  assert.ok((await call('memory_update',{id:'same',content:'changed'})).isError);
  db.run('DELETE FROM resource_grants');assert.doesNotMatch((await call('memory_search',{})).text,/privateNote/);
  const pool=getMcpPool();let discoveries=0,executions=0;
  t.mock.method(pool,'listTools',async()=>{discoveries++;return [{name:'lookup'}]});
  t.mock.method(pool,'callTool',async()=>{executions++;return 'ok'});
  const bind=async principal=>(await loadMcpToolBindings([{principal,resource:'same',name:'svc',transport:'http',revision:'v'}]))[0];
  const a=await bind('a'),b=await bind('b');await bind('b');assert.equal(discoveries,2);
  assert.ok((await execMcpTool(a,{},ctx)).isError);
  assert.ok(!(await execMcpTool(a,{}, {...ctx,userId:'a'})).isError);
  db.run("INSERT INTO resource_grants VALUES('mcp','same','b',1)");
  assert.ok((await execMcpTool(b,{},ctx)).isError);
  assert.equal(executions,1);
  db.run("UPDATE mcp_servers SET scope='admin', owner_user_id=NULL WHERE id='same'");
  const c=await bind('c');
  assert.ok(!(await execMcpTool(c,{}, {...ctx,userId:'c'})).isError);
  db.run("INSERT OR REPLACE INTO resource_grants VALUES('mcp','same','c',0)");
  assert.ok((await execMcpTool(c,{}, {...ctx,userId:'c'})).isError);
  db.run("DELETE FROM resource_grants WHERE resource_type='mcp' AND resource_id='same'");
  db.run("INSERT INTO mcp_user_settings VALUES('c','same',0,'')");
  assert.ok((await execMcpTool(c,{}, {...ctx,userId:'c'})).isError);
  db.run("UPDATE mcp_user_settings SET enabled=1 WHERE user_id='c' AND server_id='same'");
  assert.ok(!(await execMcpTool(c,{}, {...ctx,userId:'c'})).isError);
  assert.equal(executions,3);
});

test('user Markdown merges sessions, remembers recovery, preserves notes, retires and forgets',async t=>{
  const {workspace}=await fixture(t,()=>message('ok'));
  const ctx={memoryRoot:workspace,userId:'u',workspace};
  const first=toolMemory(ctx), second=toolMemory(ctx);
  first.record('edit_file','oldString 在文件中未找到 private-data',true,'secret-path');
  assert.equal(toolMemory(ctx).prompt,'');
  second.record('edit_file','oldString 在文件中未找到',true,'secret-path');
  second.record('read_file','private-data',false);
  second.record('edit_file','ok',false,'secret-path');
  first.record('web_search','HTTP 429 rate limit',true);
  const path=join(workspace,'li-tool-memory.md');
  const text=await readFile(path,'utf8');
  assert.match(text,/edit_file \| 匹配 \| 2 \| 1/);
  assert.doesNotMatch(text,/private-data|secret-path|web_search/);
  await writeFile(path,text+'USER_NOTE\n');
  const current=toolMemory(ctx);
  assert.match(current.prompt,/read_file/);assert.doesNotMatch(current.prompt,/USER_NOTE/);
  current.record('edit_file','ok',false);current.record('edit_file','ok',false);
  assert.equal(toolMemory(ctx).prompt,'');
  const retired=await readFile(path,'utf8');assert.match(retired,/暂停/);assert.match(retired,/USER_NOTE/);
  await writeFile(path,retired.replace(/\d{4}-\d\d-\d\d/,'2000-01-01'));
  toolMemory(ctx);assert.doesNotMatch(await readFile(path,'utf8'),/edit_file/);
});

test('repeated errors are stopped, recorded without raw data and recalled next turn',async t=>{
  let requests=0, prompt='';
  const {workspace,events,run}=await fixture(t,({messages})=>{
    prompt=messages[0].content;
    return ++requests<=3 ? message('',tool('read_file',{path:'secret-missing.txt'})) : message('stop');
  });
  const ctx={workspace,memoryRoot:workspace,userId:'u'};
  await run({ctx});assert.match(events[2][2],/已跳过/);
  await run({ctx});assert.match(prompt,/近期重复错误提示/);assert.doesNotMatch(prompt,/secret-missing/);
  const path=join(workspace,'li-tool-memory.md');
  assert.match(await readFile(path,'utf8'),/read_file \| 路径 \| 2/);
  await writeFile(path,'personal file');assert.equal(toolMemory(ctx),undefined);
  assert.equal(await readFile(path,'utf8'),'personal file');
});

test('failed local searches return a practical answer and a retry time instead of asking for an already known county',async t=>{
  const {run}=await fixture(t,()=>message('[]'));
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>({isError:true,text:'Exa 限流，50 秒后重试；SearXNG 未提供所需事实；必应 未提供所需事实\n[未核实线索]\nTitle: 阜新市（辽宁省地级市）_百度百科\nURL: https://example.org/city\n阜新市位于辽宁西北部。'}));
  const season=await run({prompt:'阜新两日游最佳季节是什么时候'});
  assert.match(season.text,/春秋两季/);assert.match(season.text,/一般出行建议/);assert.doesNotMatch(season.text,/请补充所在城市/);
  const county=await run({prompt:'阜新蒙古族自治县有什么推荐的餐馆'});
  assert.match(county.text,/阜新蒙古族自治县.*餐馆/);assert.match(county.text,/地图/);assert.doesNotMatch(county.text,/自治县县|请补充所在城市/);
});

test('explicit command permission enables run_command for a normal user without host_info or admin shortcuts',async t=>{
  let seenTools=null;
  const {run,events,workspace}=await fixture(t,({tools})=>{
    if(tools){seenTools=tools;return message('',tool('run_command',{command:'node -v'}));}
    return message('done');
  });
  const r=await run({prompt:'测试命令执行权限',ctx:{workspace,userRole:'user',canRunCommands:true},maxIterations:3});
  assert.ok(seenTools?.some(t=>t.function.name==='run_command'));
  assert.ok(!seenTools?.some(t=>t.function.name==='host_info'));
  const ran=events.find(e=>e[1]==='run_command');
  assert.ok(ran);assert.equal(ran[3],false);assert.match(ran[2],/v\d+/);
  const host=await BUILTIN_TOOLS.find(t=>t.name==='host_info').exec({workspace,userRole:'user',canRunCommands:true},{});
  assert.equal(host.isError,true);
  let normalTools=null;
  const {run:runNormal}=await fixture(t,({tools})=>{normalTools=tools;return message('done');});
  await runNormal({prompt:'测试命令执行权限',ctx:{workspace,userRole:'user'}});
  assert.ok(!normalTools?.some(t=>t.function.name==='run_command'));
});

test('tool priority preference changes prompt order and tool schema ordering',async t=>{
  const pool=getMcpPool();
  t.mock.method(pool,'listTools',async()=>[{name:'ext_tool',description:'External',inputSchema:{type:'object',properties:{}}}]);
  const bodies=[];
  const {workspace,run}=await fixture(t,(body)=>{bodies.push(body);return message('完成');});
  const mcpServers=[{principal:'u',resource:'s1',revision:'v1',name:'svc',transport:'http',url:'https://example.invalid/mcp'}];
  await run({prompt:'请分析这段材料',ctx:{workspace,toolPriority:['mcp','builtin','skill'],mcpServers}});
  const custom=bodies[0];
  assert.ok(custom.tools[0].function.name.startsWith('mcp_svc_'),custom.tools.slice(0,3).map(t=>t.function.name).join(','));
  assert.match(custom.messages[0].content,/工具调用优先级（从高到低）：MCP 服务 > 内置工具 > 技能/);
  assert.match(custom.messages[0].content,/用户本轮明确指定，或相关记忆中有明确说明时，不受此顺序约束/);
  assert.match(custom.messages[0].content,/在保证百分之百完成用户请求的前提下，尽量提高回复效率、减少工具调用次数/);
  assert.match(custom.messages[0].content,/优先级顺序仅在效率相当时作为偏好/);
  assert.match(custom.messages[0].content,/不得仅凭模型自述宣布完成/);
  bodies.length=0;
  await run({prompt:'请分析这段材料',ctx:{workspace,mcpServers}});
  const defaults=bodies[0];
  assert.ok(!defaults.tools[0].function.name.startsWith('mcp_svc_'));
  assert.match(defaults.messages[0].content,/工具调用优先级（从高到低）：内置工具 > 技能 > MCP 服务/);
});

test('MCP-first priority applies to quick lookups instead of forcing built-in web_search',async t=>{
  const pool=getMcpPool();
  t.mock.method(pool,'listTools',async()=>[{name:'weather',description:'Weather lookup',inputSchema:{type:'object',properties:{city:{type:'string'}}}}]);
  let mcpCalls=0;
  t.mock.method(pool,'callTool',async(_,name,args)=>{mcpCalls++;assert.equal(name,'weather');assert.equal(args.city,'北京');return '北京今天多云，5℃';});
  let webCalls=0;
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>{webCalls++;return {isError:false,text:sourced('北京今天多云，5℃')};});
  const bodies=[];
  const {workspace,run}=await fixture(t,(body)=>{
    bodies.push(body);
    return bodies.length===1?message('',tool('mcp_weather_weather',{city:'北京'})):message('北京今天多云，5℃。');
  });
  const mcpServers=[{principal:'u',resource:'s2',revision:'v1',name:'weather',transport:'http',url:'https://example.invalid/mcp'}];
  const r=await run({prompt:'北京今天天气怎么样？',ctx:{workspace,userId:'u',toolPriority:['mcp','builtin','skill'],mcpServers,db:{get:()=>({transport:'http',scope:'user',owner_user_id:'u',enabled:1,user_enabled:1,updated_at:'v1',federation_device_id:''})}}});
  assert.equal(webCalls,0);
  assert.equal(mcpCalls,1);
  assert.ok(bodies[0].tools[0].function.name.startsWith('mcp_weather_'),bodies[0].tools.slice(0,3).map(t=>t.function.name).join(','));
  assert.match(bodies[0].messages[0].content,/工具调用优先级（从高到低）：MCP 服务 > 内置工具 > 技能/);
  assert.match(r.text,/多云/);
});

test('disabling built-in web search removes web_search and bypasses forced search shortcuts',async t=>{
  const pool=getMcpPool();
  t.mock.method(pool,'listTools',async()=>[{name:'weather',description:'Weather lookup',inputSchema:{type:'object',properties:{city:{type:'string'}}}}]);
  let mcpCalls=0;
  t.mock.method(pool,'callTool',async()=>{mcpCalls++;return '北京今天多云，5℃';});
  let webCalls=0;
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>{webCalls++;return {isError:false,text:sourced('北京今天多云，5℃')};});
  const bodies=[];let turn=0;
  const {workspace,run}=await fixture(t,(body)=>{
    bodies.push(body);
    if(!body.tools?.some(t=>t.function.name.startsWith('mcp_weather_')))return message('当前无法联网核实。');
    return ++turn===1?message('',tool('mcp_weather_weather',{city:'北京'})):message('北京今天多云，5℃。');
  });
  const mcpServers=[{principal:'u',resource:'s3',revision:'v1',name:'weather',transport:'http',url:'https://example.invalid/mcp'}];
  const r=await run({prompt:'北京今天天气怎么样？',ctx:{workspace,userId:'u',webSearchEnabled:false,mcpServers,db:{get:()=>({transport:'http',scope:'user',owner_user_id:'u',enabled:1,user_enabled:1,updated_at:'v1',federation_device_id:''})}}});
  assert.equal(webCalls,0);assert.equal(mcpCalls,1);
  assert.ok(!bodies[0].tools.some(t=>t.function.name==='web_search'));
  assert.ok(bodies[0].tools.some(t=>t.function.name.startsWith('mcp_weather_')));
  assert.match(bodies[0].messages[0].content,/内置网络搜索工具已关闭/);
  assert.match(r.text,/多云/);
  bodies.length=0;mcpCalls=0;webCalls=0;
  const out=await run({prompt:'北京今天天气怎么样？',ctx:{workspace,webSearchEnabled:false}});
  assert.equal(webCalls,0);assert.equal(mcpCalls,0);
  assert.ok(!bodies[0].tools.some(t=>t.function.name==='web_search'));
  assert.match(bodies[0].messages[0].content,/内置网络搜索工具已关闭/);
  assert.match(out.text,/无法联网/);
});

test('Windows run_command rejects multi-line commands instead of silently succeeding',async t=>{
  if(process.platform!=='win32')return t.skip('Windows cmd only');
  const workspace=await mkdtemp(join(tmpdir(),'li-cmd-multiline-'));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  const runCommand=BUILTIN_TOOLS.find(b=>b.name==='run_command');
  const result=await runCommand.exec({workspace,userRole:'superadmin',canRunCommands:true},{command:'python -c "\nprint(123)\n"'});
  assert.equal(result.isError,true);
  assert.match(result.text,/多行|write_file/);
});
