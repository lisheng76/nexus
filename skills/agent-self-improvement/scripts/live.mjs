// Only replace a single, explicit identifier in an unambiguous text file.
export function identifierEdit(request,history){
  const parse=s=>s.trim().match(/^(?:请)?(?:将|把)(?:刚才|上轮|之前)的文件内容(?:改为|改成|替换为)\s*([a-zA-Z0-9_-]{1,64})[，,]\s*只保留这个编号[。!！]?$/);
  const value=parse(request)?.[1];if(!value)return;
  const last=history.at(-1),prior=history.at(-2);
  if(last?.role!=='assistant'||prior?.role!=='user')return;
  const files=last.turnFiles?.files;
  if(files?.length!==1||!/^\w[\w-]{0,79}\.txt$/i.test(files[0])||!last.content.includes(files[0]))return;
  const initial=prior.content.trim().match(/^(?:请)?(?:将|把)\s*([a-zA-Z0-9_-]{1,64})\s*保存为\s*([\w-]+\.txt)\s*文件[，,]\s*只保留这个编号[。!！]?$/);
  const old=parse(prior.content)?.[1]||(initial&&initial[2]===files[0]&&initial[1]);
  if(old&&old!==value)return {path:files[0],oldString:old,newString:value};
}
// Resolve only an adjacent chain of edits, never a command or an authorization.
export function parameterEdit(request,history){
  const compact=s=>s.trim().replace(/\s/g,'');
  const number='[+-]?\\d{1,6}(?:\\.\\d{1,6})?';
  const match=s=>compact(s).match(new RegExp('^(?:请|再|继续)?(?:把|将)?(二次项系数|圆柱的?高度|多边形的?数量)(?:改成|调整为|改为|设为)('+number+')(?:个)?(?:[，,]?(?:其余不变|半径不变))?(?:[，,]?(?:重新)?(?:出图|绘制|保存为PNG|导出STL))?[。！!]?$','i'));
  const current=match(request);if(!current)return;
  const field=current[1].replace('的','');
  const app=field==='二次项系数'?'MATLAB':field==='圆柱高度'?'Blender':'AutoCAD';
  if(app==='Blender'?+current[2]<=0||/出图|PNG/i.test(request):/STL|半径不变/i.test(request))return;
  for(let i=history.length-2;i>=Math.max(0,history.length-16);i-=2){
    const u=history[i],a=history[i+1];if(u?.role!=='user'||a?.role!=='assistant'||!a.content.trim())return;
    const q=compact(u.content);if(q.length>130||/取消|别用|禁用|不要|不用|无需|改用|新任务|忽略|不使用|上传|删除|[;|&？?]/.test(q))return;
    const prev=match(q);if(prev){if(prev[1].replace('的','')!==field)return;continue;}
    if(!q.toLowerCase().startsWith(app.toLowerCase())||!/(绘制|画出|生成|创建|建模)/.test(q))return;
    if(app!=='Blender'&&!/(?:PNG|保存为图片|导出为图片)/i.test(q))return;
    if(app==='MATLAB'&&!/(抛物线|二次函数|x(?:²|\^2))/i.test(q))return;
    if(app==='Blender'&&(!/圆柱/.test(q)||!/STL/i.test(q)))return;
    if(app==='AutoCAD'&&!/多边形/.test(q))return;
    return {app,base:u.content,field,value:current[2],goal:app==='Blender'?'stl':'png'};
  }
}
// One instance per user turn. No disk, network, model, command generation or long-term state.
export function liveReview(request){
  const q=request.trim();
  const deliberate=/等待|轮询|监控|重复执行|超时设置|批量|长时间|压力测试|按原样|深度调研|wait for|polling|benchmark/i.test(q);
  const location=/^(?:请|帮我|查一下|获取|查询|查看|告诉我)*(?:我的?|我现在的?)?(?:当前|现在|所在|实时)?(?:位置|定位|经纬度|在哪里|在哪儿)[？?。!！]?$/.test(q);
  const simple=q.length<90&&!deliberate&&!/代码|文件|文档|脚本|运行|命令|采集|下载|导出|生成|调试|规划|统计|分析|研究|比较|多源|深入|逐条|核查|调用|地图上|不联网|不要|禁止|离线|MCP|https?:|[\r\n]|我的|附近|私人|手机|本机|记忆|根据|翻译|改写|创作|写一|制作|技能|邮件|订单|密码|账号|电话|身份证|@|\d{7}/i.test(q);
  const transit=simple&&/几路公交|公交线路|坐公交|哪路公交|公交车怎么/.test(q);
  const dining=simple&&/美食|名吃|特色菜|能吃到|餐厅推荐/.test(q);
  const travel=simple&&/(?:温泉|度假酒店|景区)/.test(q)&&/更值得去|真正的|价格和预订方式/.test(q);
  const lookup=transit||dining||travel;
  const direct=lookup&&(/^(?:请|帮我|请帮我)?(?:搜索|查一下)?[\u4e00-\u9fff]{2,10}(?:美食|特色菜|名吃)[？?。!！]?$/.test(q)||/^[\u4e00-\u9fff]{2,10}(温泉|度假酒店|景区)和[\u4e00-\u9fff]{2,10}\1哪个更值得去[？?。!！]?$/.test(q));
  const advice=location?'先取一次短时定位。定位未返回时换另一提供方，不能把旧坐标、IP 或历史行程当成当前位置。':transit?'查询目的地站名和途经线路，优先核对运营方。起点只有区名时给途经路线并询问附近车站，不猜上下车站和票价。':dining?'核对是否为可食用菜品，区分展品和实物。店名须有菜单或经营资料支持，单条旅游摘要不足以证明店内供应。':travel?'只回答最新问题，历史答复不能充当事实来源。核实对应商家、报价日期和预订链接，不要补写天气或猜测电话、水温、认证及疗效。':'';
  const causes=new Map(),dead=new Set(),files=new Map(),sites=new Set(),success=new Set();
  const checked=new Set();
  const chartEdit=/^(?:能|可以|请|帮我)?(?:把|将)?(?:图表|曲线图|图片|图中|图上).{0,8}(?:中文|汉字)(?:标注|标签|显示|吗|文字)/.test(q);
  const render=/绘制|画图|出图|生成.{0,6}(?:图表|曲线图)/.test(q)||chartEdit;
  const focus=chartEdit?'沿用上轮图表的原始数值、单位、时间范围和可核验脚本。一次检查字体覆盖，生成后核对中文字符和相同数据，不重新联网取数。':render?'首个合格结果生成后直接核验内容。耗时程序未正常退出时先检查本轮目标文件是否更新并可解码，禁止因退出慢重复启动。':'';
  let duplicates=0;
  const providers=new Set();
  let errors=0,slow=0,actions=0,searches=0,stops=0,repairs=0,waited=0,fix='',stop=false,locations=0;
  const family=(name,args)=>{
    if(name!=='run_command')return name;
    const cmd=String(args.command||'');
    const src=[...files].filter(([path])=>cmd.includes(path)).map(([,type])=>type).find(Boolean);
    return classify(cmd)||src||cmd.trim().split(/\s/)[0].toLowerCase();
  };
  function classify(text){
    if(/termux-location/i.test(text))return /(?:-p|--provider)\s+network/i.test(text)?'location-network':'location-gps';
    if(/accoreconsole|AutoCAD\.Application|acad\.exe/i.test(text))return 'cad';
    if(/\bcurl(?:\.exe)?\b|urlopen\(|requests\.get\(|overpass-api\./i.test(text))return 'http';
    return '';
  }
  function before(name,args){
    if(deliberate)return {};
    const method=family(name,args);
    let reason='';
    if(lookup&&name==='run_command')reason='普通地点查询仅使用公开检索。已有资料不足时说明缺口，不扫描设备或展开脚本抓取。';
    else if(location&&method.startsWith('location-')&&providers.has(method))reason='这个定位来源已经尝试过。请改用另一来源，或说明定位未能确认。';
    else if(lookup&&name==='web_search'&&searches>=4)reason='请根据现有资料答复，说明仍缺少的依据。';
    else if(dead.has(method))reason='此方法已反复超时或产生相同错误。不要更名重试，改用已核验的输入和其他方法。';
    if(reason){if(++stops>=2)stop=true;return {reason};}
    if(name==='run_command'){
      if(location&&method.startsWith('location-')){providers.add(method);locations++;return {limit:8};}
      if(method==='cad'&&/pdf/i.test(q))return {limit:20};
      if(method==='http'&&slow&&simple)return {limit:10};
    }
    return {};
  }
  function observe(name,args,text,failed,ms){
    const method=family(name,args);
    if((name==='write_file'||name==='edit_file')&&!failed&&typeof args.path==='string'&&files.size<32)files.set(args.path,classify(String(args.content||'')));
    if(name==='web_search'){
      searches++;
      if(!failed)for(const m of text.matchAll(/^URL:\s*(https?:\/\/\S+)/gm))try{sites.add(new URL(m[1]).hostname.replace(/^www\./,''));}catch{}
      if(lookup&&searches>=2&&sites.size<2)fix='搜索结果重复或来自同一网站，不能视作交叉验证。改查原始出处，明确哪些结论仍未核实。';
    }
    if(name==='run_command'||name.startsWith('mcp_'))actions++;
    const timeout=/命令超时被终止|timed? out|ETIMEDOUT|TimeoutError|exit(?:code)?[=: ]+124\b/i.test(text)&&(failed||ms>=4000);
    if(!failed&&!timeout){
      if(!success.has(method)&&[...causes.keys()].some(k=>k.startsWith(method+'|')))repairs++;
      success.add(method);return;
    }
    success.delete(method);errors++;
    const code=timeout?'timeout':text.replace(/\0/g,'').match(/ErrorStatus=\d+|ModuleNotFoundError|ImportError|SyntaxError|PermissionError|AttributeError|EACCES|ENOENT|HTTP [45]\d\d/i)?.[0];
    const key=method+'|'+(code||'other');
    const n=(causes.get(key)||0)+1;causes.set(key,n);
    if(timeout){slow++;waited+=ms;}
    if(timeout||n>=2)fix=timeout?'上次调用超时，结果未知。先检查已生成的文件或服务状态，不能重复提交可能已生效的操作。':'同一方法重复失败。保留有效结果，核对第一个失败条件，先验证修正，再处理剩余目标。';
    if(method==='cad'&&/pdf/i.test(q))fix+='普通 PDF 可由已确认的源图按比例转换并回读；明确要求矢量或原生打印时不能替代。';
    if(!deliberate&&((timeout&&n>=2&&['cad','location-network','location-gps'].includes(method))||(method==='cad'&&code?.startsWith('ErrorStatus')&&n>=2)))dead.add(method);
  }
  function checkpoint(gained){
    if(gained){errors=slow=actions=waited=stops=0;fix='';dead.clear();causes.clear();stop=false;}
    if(!deliberate&&((location&&locations>=2)||(lookup&&searches>=4)||(slow>=3&&waited>=30000)||(errors>=6&&actions>=8)))stop=true;
    return {stop,hint:[advice,focus,fix,duplicates?'本轮已重复生成相同内容。使用已有文件，只核实剩余要求，不要为了更名或美化重做。':'',stop?'停止尝试。交付可验证部分，指出缺少的输入或具体障碍。':''].filter(Boolean).join(' ')};
  }
  function artifact(digest){
    if(!/^[a-f0-9]{64}$/.test(digest))return;
    if(checked.has(digest))duplicates++;
    checked.add(digest);
  }
  function checkAnswer(answer,sources=[],lineOnly=false){
    if(!lookup||!searches)return '';
    const facts=sources.join('\n').replace(/[\s-]/g,'');
    if(travel||transit){
      const claims=answer.match(/0\d{2,3}[- ]?\d{7,8}|\d+(?:\.\d+)?\s*(?:℃|°C|路公交|路车)|WMO/gi)||[];
      if(claims.some(v=>!facts.includes(v.replace(/[\s-]/g,'').replace(/路(?:公交|车)/,'路'))))return '删除缺少本轮来源支持的电话、水温、认证或公交线路，仅列能核实的内容和出处。';
    }
    if(dining){
      const display=/(?:玛瑙|玉石|奇石|宝石|翡翠|陶瓷).{0,4}宴/;
      const caveat=/无法确认|不能确认|未核实|未能核实|待核实|尚未确认|不能吃|不是.{0,5}(?:菜|食物|美食)|非食品|并非菜|仅供观赏|展品|观赏石|工艺品|雕刻|不可食用/;
      const confused=answer.split(/[。！？；\n]/).some(s=>display.test(s)&&!caveat.test(s)&&/(?:地道|特色|美食|推荐|可食用|可以吃|菜品|必吃|招牌|宴席)/.test(s));
      if(confused&&!sources.some(s=>display.test(s)&&/食材|配料|做法|菜单/.test(s)&&!caveat.test(s)))return '名称可能指展品。没有菜品、食材或菜单证据时，不得把展品列为美食。请明确区分，保留可证实的其他项目。';
      if(sites.size<2&&/能吃到|餐厅推荐/.test(q)&&!caveat.test(answer)&&!/没有.{0,10}(?:店|餐厅)/.test(answer))return '单条旅游摘要不能证实门店供应，请只保留有明确菜单或餐饮记录支持的项目，并标明不确定性。';
    }
    if(!lineOnly&&transit&&/从.{1,5}区坐几路公交/.test(q)&&!/附近|起点|出发|哪个站|哪一站/.test(answer))return '出发区域不足以确定乘车站，请列出已核实的目的地站点及线路，询问附近车站。';
    return '';
  }
  return {before,observe,checkpoint,artifact,checkAnswer,direct,advice:[advice,focus].filter(Boolean).join(' '),lookup,location,transit,dining,metrics:()=>({errors,slow,repairs,stops,searches,sites:sites.size,duplicates})};
}
