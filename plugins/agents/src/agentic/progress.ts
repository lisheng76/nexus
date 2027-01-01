// Per request. Only opaque evidence keys live here, never tool arguments or text.
export function taskProgress(){
  const goals=new Set<string>(),observations=new Set<string>();
  let repeats=0,elapsed=0,slow=false;
  return (proofs:string[],keys:string[],ms:number,exempt=false)=>{
    const gained=proofs.some(key=>!goals.has(key));
    for(const key of proofs)goals.add(key);
    if(gained||exempt){observations.clear();repeats=elapsed=0;slow=false;}
    const repeated=!gained&&!exempt&&keys.length>0&&keys.every(key=>observations.has(key));
    for(const key of keys)observations.add(key);
    // An intermediate edit is neither evidence nor proof of a failed retry.
    if(keys.length)repeats=repeated?repeats+1:0;
    if(!gained&&!exempt)elapsed+=ms;
    const review=!slow&&elapsed>=30000;
    if(review)slow=true;
    return {gained,repeated,review,pivot:repeats===1&&repeated,stuck:repeats>=2&&repeated};
  };
}
