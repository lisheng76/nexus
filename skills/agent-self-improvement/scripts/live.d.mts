export function identifierEdit(request:string,history:{role:string;content:string;turnFiles?:{files:string[]}}[]):{path:string;oldString:string;newString:string}|undefined;
export function parameterEdit(request:string,history:{role:string;content:string}[]):{app:string;base:string;field:string;value:string;goal:string}|undefined;
export function liveReview(request:string):{
  advice:string;lookup:boolean;location:boolean;transit:boolean;dining:boolean;direct:boolean;
  checkAnswer(text:string,sources?:string[],lineOnly?:boolean):string;
  before(name:string,args:Record<string,unknown>):{reason?:string;limit?:number};
  observe(name:string,args:Record<string,unknown>,text:string,failed:boolean,ms:number):void;
  checkpoint(gained:boolean):{stop:boolean;hint:string};
  artifact(digest:string):void;
  metrics():Record<string,number>;
};
