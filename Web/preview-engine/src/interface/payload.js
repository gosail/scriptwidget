// Shared exact UTF-8 budget, including JSON escaping and astral characters.
// No TextEncoder dependency: this module runs in JavaScriptCore and QuickJS.
export function boundedUTF8Length(text,limit,code="payload_limit"){
  if(typeof text!=="string")throw Error("[interface:invalid_payload]");
  let bytes=0;
  for(const character of text){
    const cp=character.codePointAt(0);
    bytes+=cp<=0x7f?1:cp<=0x7ff?2:cp<=0xffff?3:4;
    if(bytes>limit)throw Error("[interface:"+code+"]");
  }
  return bytes;
}

export function copyJSON(value) {
  let count=0, bytes=0;
  const seen=new Set();
  function charge(text){
    // Count UTF-8 bytes of the JSON representation without allocating a
    // second potentially huge byte array. Reject during traversal.
    bytes+=boundedUTF8Length(text,512*1024-bytes);
  }
  function copy(v,depth) {
    if (++count>4096 || depth>24) throw new Error("[interface:payload_limit]");
    if (v===null || typeof v==="boolean" || typeof v==="number" && Number.isFinite(v)){charge(JSON.stringify(v));return v}
    if(typeof v==="string"){if(v.length>262144)throw new Error("[interface:payload_limit]");charge(JSON.stringify(v));return v}
    if(!v || typeof v!=="object" || seen.has(v)) throw new Error("[interface:invalid_payload]");
    seen.add(v);
    let out;
    charge("[]");
    if(Array.isArray(v)){
      if(v.length>4096 || Object.keys(v).length!==v.length)throw new Error("[interface:invalid_payload]");
      out=[];
      for(let i=0;i<v.length;i++){
        const desc=Object.getOwnPropertyDescriptor(v,String(i));
        if(!desc || !("value" in desc))throw new Error("[interface:invalid_payload]");
        if(i)charge(",");
        out.push(copy(desc.value,depth+1));
      }
    }else {
      if(![Object.prototype,null].includes(Object.getPrototypeOf(v))) throw new Error("[interface:invalid_payload]");
      out=Object.create(null);
      let first=true;
      for(const key of Object.keys(v)){
        if(["__proto__","constructor","prototype"].includes(key))throw new Error("[interface:invalid_payload]");
        if(!first)charge(",");first=false;
        charge(JSON.stringify(key));charge(":");
        const desc=Object.getOwnPropertyDescriptor(v,key);
        if(!desc || !("value" in desc))throw new Error("[interface:invalid_payload]");
        out[key]=copy(desc.value,depth+1);
      }
    }
    seen.delete(v);return out;
  }
  const result=copy(value,0);
  boundedUTF8Length(JSON.stringify(result),512*1024);
  return result;
}
