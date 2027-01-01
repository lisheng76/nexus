import {forecastPlan} from './search-coverage.js';
import {outputGoal} from './delivery.js';

export type TurnFiles={files:string[];checked:string[];digests?:Record<string,string>;raster?:{path:string;output:string;labels:boolean;color:string;digest?:string};sources:{path:string;digest:string;usedFor?:string}[]};
type Turn={role:string;content:string;turnFiles?:TurnFiles};
const edit=/^(?:请|帮我|请帮我|再|继续|只|把|将|给|对此|对上|在上|在原|沿用|用上|上一个|上一|刚才|之前|这个|那个|它|原来|改|换|增加|添加|加上|调整|修改|放大|缩小|去掉|补充|重新|导出|另存|make it|change |update |add |remove )|.{1,14}(?:改成|改为|换成|添加|加上|调成)/i;
const change=/改|换|增加|添加|加上|标注|调整|放大|缩小|去掉|补充|重新|导出|另存|继续|沿用|make it|change |update |add |remove /i;
const disabled=/不要|不用|别用|不再|无需|禁止|忘掉|取消|忽略|新任务|另一个|换个话题|从头|重新开始|不使用|不联网|离线|without|do not|instead of/i;
const ack=/^(?:嗯+是的?|嗯+|是的|好的?|好吧|知道了|明白了|谢谢你?|收到|了解了|ok|thanks)[。！!.，,\s]*$/i;
const transform=/^(?:请|帮我|再|把上面(?:的内容)?|将上述内容)*(?:简短一点|精简一下|再短点|简洁点|总结一下|整理成表格|用表格展示|翻译成(?:英文|中文|英语)|用(?:英文|中文|英语)再说一遍)[。！!]*$/;
const override=/改用|换用|换成用|改成用|用\s*[a-z]|python|matlab|qgis|blender|node|autocad|换一个|换个|重新(?:生成|绘制).{2,}/i;

// Read only adjacent turns from this conversation. Never copy a historical
// command, output destination or permission into the current request.
export function followUp(raw:string,history:Turn[]){
  const q=raw.trim(),last=history.at(-1),prior=history.at(-2);
  if(!q||q.length>180||disabled.test(q)||last?.role!=='assistant'||prior?.role!=='user')return;
  const answer=last.content.trim();
  if(!answer)return;
  if(ack.test(q)){
    if(/[？?]|是否(?:需要|要|继续|允许|同意|确认|执行|开始|可以|现在|帮|为你)|要不要|需要我|如果你|如需|确认后|回复[“「]|等你确认|请确认|确认一下|请选|可以帮你|可以继续|等你回复|would you|shall I|please confirm|…$/i.test(answer))return;
    return {kind:'ack' as const};
  }
  if(transform.test(q)&&!last.turnFiles?.files.length&&!/\[(?:工作区文件|附件):|…$/.test(answer))return {kind:'transform' as const};
  const field=/^(?:那|那么|它的|那里的|这里的)?(地址|位置|在哪里|几点开门|几点关门|开放时间|营业时间|门票多少钱|票价多少|停车方便吗|电话|联系电话)(?:呢|是多少|是什么)?[？?。]*$/;
  const target=q.match(field)?.[1];
  if(target){
    for(let i=history.length-2;i>=Math.max(0,history.length-10);i-=2){
      const turn=history[i];if(turn.role!=='user'||disabled.test(turn.content))break;
      if(field.test(turn.content))continue;
      const name=turn.content.match(/^(?:请问|查一下|介绍一下)?([\u4e00-\u9fff]{2,14}?(?:寺|公园|温泉|滑雪场|博物馆|图书馆|酒店|景区|动物园|乐园|科技馆|夜市|广场|古镇))(?:的)?(?:地址|位置|在哪里|几点开门|几点关门|开放时间|营业时间|门票多少钱|票价多少|停车方便吗|电话|联系电话|介绍)?[。？?]*$/)?.[1];
      if(name&&!/和|以及|还是|附近|周边|两个|哪些|推荐|我的|哪家|这个|那个|比较|私人|本地/.test(name))return {kind:'field' as const,query:name+target};
      break;
    }
  }
  const day=q.match(/^(?:那|那么)?(今天|明天|后天|周末|下周末)(?:的)?(?:呢|怎么样|天气如何|天气呢)?[？?。!！]*$/)?.[1];
  if(day){
    for(let i=history.length-2;i>=Math.max(0,history.length-10);i-=2){
      const prev=history[i];if(prev.role!=='user'||disabled.test(prev.content))break;
      const plan=forecastPlan(prev.content);
      if(plan){
        if(!/我的|私人|单位|学校|家里|公司|它的|这里|那里|哪个|还是|以及|和|与/.test(plan.location))return {kind:'date' as const,query:plan.location+day+(/天气/.test(q)?'天气':plan.condition)};
      }
      if(!/^(?:那|那么)?(?:今天|明天|后天|周末|下周末)(?:呢|怎么样)?[？?。]*$/.test(prev.content))break;
    }
  }
  if(!edit.test(q)||!change.test(q)||override.test(q)||/如何|怎么|能否|可以吗|解释|为什么|[?？]|发布|发送|上传|部署|删除|执行命令|运行脚本|调用|使用/.test(q))return;
  let i=history.length-2;
  while(i>=2&&i>history.length-10&&edit.test(history[i].content)&&change.test(history[i].content)&&!outputGoal(history[i].content)){
    if(disabled.test(history[i].content)||override.test(history[i].content)||history[i-1].role!=='assistant'||history[i-2].role!=='user')return;
    i-=2;
  }
  const base=history[i].content.trim();
  if(!base||base.length>300||disabled.test(base)||/[\n\r]|密码|密钥|token|https?:|[;&|]/i.test(base))return;
  const files=last.turnFiles;
  const goal=outputGoal(base)||(/绘制|绘图|画出|渲染/.test(base)&&files?.checked.filter(p=>/\.png$/i.test(p)).length===1?'image':'');
  if(!goal&&!files?.files.length&&!/上面|之前|刚才|上一|继续|原来|这个|它|再短|再加|改成|改为|换成/.test(q))return;
  const method=base.match(/^(?:请|帮我|请帮我)?(?:用|使用)?\s*([a-zA-Z][\w-]{2,30})\s*(?:绘制|生成|制作|画出|计算|导出|渲染|创建|编写)/)?.[1];
  const normalized=(s:string)=>s.normalize('NFKC').replace(/\s/g,'').toLowerCase();
  const object=normalized(q).match(/^(?:请|帮我|再)*(?:把|将|给)(.{1,18}?)(?:的|改|换|加|调|标注)/)?.[1]?.replace(/^每[个条张份]/,'');
  if(object&&!/^(?:它|它们|图片|图像|颜色|这张图|上图|上一个|原图|标题|背景|字体|线条|表格|文件|定义域|值域|横轴|纵轴|坐标轴|图例)$/.test(object)&&!normalized(base).includes(object)&&!normalized(answer).includes(object))return;
  const revise=!!goal&&!/另存|导出|保存为|转换为|格式|生成|新建|[.][a-z]{2,5}\b|pdf|word|excel|png|jpg|csv|视频|表格|网页/i.test(q)&&!/(?:技巧|要求|区别|定义(?!域)|工作方式|设置|配置|密码|系统|设备|账户|账号)/.test(q);
  return {kind:'edit' as const,base,method:revise?method:undefined,goal:revise?goal:'',files,steps:history.slice(i+1,-1).filter(m=>m.role==='user').map(m=>m.content.slice(0,160))};
}
