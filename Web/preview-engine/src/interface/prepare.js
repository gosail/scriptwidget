// Interface-only preflight. Native hosts must separately authorize execution.
import { validateInterface } from "./contract.js";
import { normalizePackagePath } from "../packageFiles.js";
import { decodeManifest, validateManifest } from "../package/manifest.js";
import { compilePackageEntry } from "../compiler.js";
import { utf8ByteLength } from "../contract.js";

export function prepareInterface(compiler, files) {
  const error = (code, message) => ({ok:false,error:{kind:"scriptError",code,message}});
  if (!files || typeof files !== "object" || Array.isArray(files)) return error("invalid_package","Expected package files.");
  const paths=Object.keys(files);
  if(paths.length>4096 || paths.some(path=>normalizePackagePath(path)!==path)) return error("invalid_path","Package paths must be canonical.");
  if(paths.some(path=>path.toLowerCase()==="widget.json" && path!=="widget.json")) return error("invalid_manifest_case","Use widget.json.");
  if(typeof files["widget.json"]!=="string") return error("missing_manifest","The interface requires explicit opt-in.");
  let raw;
  try {raw=JSON.parse(files["widget.json"])} catch {return error("invalid_manifest","Invalid widget.json.")}
  if(!raw || typeof raw!=="object" || Array.isArray(raw)) return error("invalid_manifest","Expected widget.json object.");
  if(!Object.hasOwn(raw,"interface")) return error("interface_disabled","No interface is enabled.");
  let config;
  try {config=validateInterface(raw.interface,paths)} catch {return error("invalid_interface","Expected a valid app.jsx interface.")}
  // The canonical package validator now understands the optional field.
  // A valid manifest grants no native capabilities by itself.
  const decoded=decodeManifest(files["widget.json"]);
  if(decoded.error)return error("invalid_manifest",decoded.error);
  const validation=validateManifest(decoded.manifest,paths);
  if(!validation.valid)return error("invalid_manifest",validation.issues.find(x=>x.severity==="error").message);
  if(normalizePackagePath(decoded.manifest.entry).toLowerCase()==="app.jsx")return error("invalid_entry","Widget and interface entry must be separate.");
  if(typeof files[config.entry]!=="string")return error("invalid_interface","app.jsx must contain text.");
  // Reject excess resources before compilation. Internal cache/build paths
  // must not become executable modules or script-visible snapshot files.
  const fileSnapshot=Object.create(null);
  let fileBytes=0,moduleSourceBytes=0;
  const main=normalizePackagePath(decoded.manifest.entry);
  const modulePaths=[];
  for(const path of paths){
    if(typeof files[path]!=="string"||path.split("/").some(part=>part.startsWith(".")||["__build","__compiled"].includes(part.toLowerCase())))continue;
    const size=utf8ByteLength(files[path]);
    if(size>2*1024*1024||(fileBytes+=size)>8*1024*1024)return error("file_limit","Interface files exceed the resource budget.");
    fileSnapshot[path]=files[path];
    if(path!==main&&path!==config.entry&&/\.(jsx?|mjs)$/i.test(path)){
      modulePaths.push(path);
      if(modulePaths.length>128||(moduleSourceBytes+=size)>4*1024*1024)return error("import_limit","Interface module source exceeds the package budget.");
    }
  }
  const result=compilePackageEntry(compiler,files[config.entry]);
  if(!result.ok)return {ok:false,error:{kind:result.kind,message:result.message}};
  const imports=Object.create(null);
  let bytes=moduleSourceBytes;
  for(const path of modulePaths){
    const compiled=compilePackageEntry(compiler,files[path],{wrap:false});
    if(compiled.ok&&(bytes+=utf8ByteLength(compiled.code))>8*1024*1024)return error("import_limit","Interface compiled modules exceed the package budget.");
    imports[path]=compiled.ok?{ok:true,code:compiled.code}:{ok:false,message:compiled.message};
  }
  return {ok:true,code:result.code,interface:config,manifest:decoded.manifest,imports,fileSnapshot};
}
