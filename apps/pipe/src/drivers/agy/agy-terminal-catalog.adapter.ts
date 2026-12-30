import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync} from "node:fs";
import {join,dirname} from "node:path";
import {agyCatalogNameOf} from "../../acp/acp-mcp-status.policy.ts";
import {parseJsonRecordLine,stringField} from "../../acp/acp-json.policy.ts";
import type {JsonRecord} from "../../acp/acp-json.types.ts";

/** Read only the isolated catalog of this process. A shared account catalog
 * cannot identify which connected owner served a particular server. */
class TerminalCatalog {
  readonly path:string;
  private readonly temporary:boolean;
  constructor(folder:string,namespace:string[],runtime:string,temporary=!!namespace.length){
    this.temporary=temporary;
    const target=join(folder,"mcp");
    this.path=this.temporary?mkdtempSync(join(dirname(runtime),"seatd-catalog-")):target;
    if(this.temporary)namespace.push("--bind",this.path,target);
    else if(!existsSync(target))mkdirSync(target,{mode:0o700});
    if(realpathSync(this.path)!==this.path)throw Error("Unexpected catalog link");
  }
  rows(names:readonly string[],resolve:(name:string)=>string=agyCatalogNameOf):JsonRecord[]{
    return names.map(name=>{
      const path=join(this.path,resolve(name));
      const tools:JsonRecord[]=[];
      try{
        if(dirname(path)!==this.path||realpathSync(path)!==path)throw Error("Unaddressed catalog");
        for(const entry of readdirSync(path).sort()){
          if(!entry.endsWith(".json"))continue;
          const file=join(path,entry);
          if(realpathSync(file)!==file)throw Error("Unexpected tool link");
          const obj=parseJsonRecordLine(readFileSync(file,"utf8"));
          if(!obj||typeof obj.name!=="string")throw Error("Partial catalog");
          tools.push({name:obj.name,description:stringField(obj,"description")??""});
        }
        if(tools.length)return {name,status:"connected",tools};
      }catch{
        // No valid observation yet. Never manufacture a failure from a redraw.
      }
      return {name,status:"pending"};
    });
  }
  close():void{
    if(this.temporary)rmSync(this.path,{recursive:true,force:true});
  }
}
export {TerminalCatalog};
