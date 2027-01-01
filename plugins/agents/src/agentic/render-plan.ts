import {renderPlan as gis} from '../../../../skills/qgis-render/plan.js';
import {sinePlan} from '../../../../skills/matlab-plot/plan.js';
export {freshDestination,renderReceipt} from '../../../../skills/qgis-render/plan.js';
export interface SkillPlan {
  hint:string;
  prepare?:{path:string;content:string};
  args?:{command:string;outputs:string[];timeoutSeconds:number;finalOutput:boolean};
  confirm?:(output:string)=>string;
}
export function renderPlan(...params:Parameters<typeof gis>):SkillPlan|undefined{
  return sinePlan(...params)??gis(...params);
}
