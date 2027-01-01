export function liveReview(request:string):{
  advice:string;lookup:boolean;location:boolean;transit:boolean;dining:boolean;direct:boolean;
  checkAnswer(text:string,sources?:string[],lineOnly?:boolean):string;
  before(name:string,args:Record<string,unknown>):{reason?:string;limit?:number};
  observe(name:string,args:Record<string,unknown>,text:string,failed:boolean,ms:number):void;
  checkpoint(gained:boolean):{stop:boolean;hint:string};
  artifact(digest:string):void;
  metrics():Record<string,number>;
};
