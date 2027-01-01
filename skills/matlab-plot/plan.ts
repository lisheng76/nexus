import {lstatSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import type {followUp} from '../../plugins/agents/src/agentic/follow-up.js';
const installed=String.raw`"D:\Program Files\MATLAB\R2024b\bin\matlab.exe" -batch`;
export function sinePlan(root:string,request:string,driver?:{name:string;prefix:string},prior='',edit?:ReturnType<typeof followUp>){
  if(process.platform!=='win32'||driver?.prefix!==installed||driver.name.toLowerCase()!=='matlab')return;
  const prev=edit?.kind==='edit'?edit:undefined;
  if(!/^matlab绘制正弦曲线(?:[，,]保存为图片文件)?[。!！]?$/i.test((prev?.base??request).replace(/\s/g,'')))return;
  let end=2;
  if(prev){
    const m=request.normalize('NFKC').replace(/\s/g,'').match(/^(?:把|将)?定义域改(?:成|为)\[0,(\d{1,2})(?:π|\*?pi)\](?:重新绘制)?[。!！]?$/i);
    const f=prev.files,s=f?.sources[0];
    if(!m||!+m[1]||+m[1]>20||!s||!f||f.sources.length!==1||f.checked.length!==1||!s.path.match(/^sine_[a-f0-9]+\.m$/)||s.usedFor!==f.checked[0])return;
    try{
      const path=join(root,s.path),st=lstatSync(path);
      if(!st.isFile()||st.nlink!==1||st.size>4096||createHash('sha256').update(readFileSync(path)).digest('hex')!==s.digest)return;
    }catch{return;}
    end=+m[1];
  }
  const stem='sine_'+randomUUID().replaceAll('-','').slice(0,16),path=stem+'.m',png=stem+'.png';
  const content=`x=linspace(0,${end}*pi,2001); y=sin(x);
fig=figure('Visible','off','Position',[100 100 900 480]);
h=plot(x,y,'Color',[0.1 0.3 0.85],'LineWidth',2); grid on; xlim([0 ${end}*pi]); ylim([-1.2 1.2]);
xlabel('x (rad)'); ylabel('sin(x)'); title('y = sin(x)');
assert(isequal(xlim,[0 ${end}*pi]) && isequal(h.XData,x) && max(abs(h.YData-sin(x)))<1e-12);
exportgraphics(fig,'${png}','Resolution',120); close(fig);
rgb=double(imread('${png}')); assert(nnz(rgb(:,:,3)-rgb(:,:,1)>100)>500);
disp('verified ${stem} ${end}pi');`;
  return {hint:'核对曲线采样、横轴与实际导出像素。',prepare:{path,content},args:{command:`${installed} "run('${path}')"`,outputs:[png],timeoutSeconds:240,finalOutput:true},confirm(output:string){
    return output.split(/\r?\n/).includes(`verified ${stem} ${end}pi`)?`![正弦曲线](${png})\n\nMATLAB 已核对 y = sin(x) 在 [0, ${end}π] 的 2001 个采样点、横轴范围和导出像素。脚本 \`${path}\`。`:'';
  }};
}
