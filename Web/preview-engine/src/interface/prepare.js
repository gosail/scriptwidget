// Interface-only preflight. Native hosts must separately authorize execution.
import { validateInterface } from "./contract.js";
import { normalizePackagePath } from "../packageFiles.js";
import { decodeManifest, validateManifest } from "../package/manifest.js";
import { compilePackageEntry } from "../compiler.js";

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
  const result=compilePackageEntry(compiler,files[config.entry]);
  if(!result.ok)return {ok:false,error:{kind:result.kind,message:result.message}};
  return {ok:true,code:result.code,interface:config,manifest:decoded.manifest};
}
