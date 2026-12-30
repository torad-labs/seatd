/** Strict newline-delimited UTF-8 for the direct route. An EOF fragment is never a command. */
async function* directLines(source:AsyncIterable<Uint8Array>,invalid:(kind:"encoding"|"truncated")=>void):AsyncGenerator<string>{
 const decoder=new TextDecoder("utf-8",{fatal:true});
 let held="";
 let bad=false;
 for await(const chunk of source){
   let start=0;
   while(start<chunk.length){
     const newline=chunk.indexOf(10,start);
     const end=newline<0?chunk.length:newline;
     if(!bad){
       try{held+=decoder.decode(chunk.subarray(start,end),{stream:newline<0});}
       catch{bad=true;invalid("encoding");}
     }
     if(newline<0)break;
     if(!bad)yield held;
     held="";bad=false;
     start=end+1;
   }
 }
 if(!bad){
   try{held+=decoder.decode();}catch{invalid("encoding");return;}
   if(held.length>0)invalid("truncated");
 }
}
export {directLines};
