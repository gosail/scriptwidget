// Shared interface contract. Pure data only: native adapters must supply trusted
// installation identity and revalidate permissions, files and session at dispatch.
// Not registered in production runtimes until all manifest readers are updated.
export function validateInterface(config, paths) {
  if (config === undefined) return null;
  if (!config || typeof config !== "object" || Array.isArray(config) || ![Object.prototype,null].includes(Object.getPrototypeOf(config))) throw new Error("[invalid_interface] Expected an interface object.");
  if (Object.keys(config).some(k => k !== "entry" && k !== "presentation") || config.entry !== "app.jsx") throw new Error("[invalid_interface] The only interface entry is app.jsx.");
  const presentation = config.presentation === undefined ? "auto" : config.presentation;
  if (!["auto","fullscreen","window"].includes(presentation)) throw new Error("[invalid_interface] Invalid presentation.");
  if (!Array.isArray(paths) || !paths.includes("app.jsx") || paths.filter(p => typeof p === "string" && p.toLowerCase() === "app.jsx").length !== 1) throw new Error("[invalid_interface] Missing or ambiguous app.jsx.");
  return Object.freeze({entry:"app.jsx",presentation});
}

export function normalizeRoute(path="/",params={}) {
  if (typeof path !== "string" || path.length > 256 || !/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(path)) throw new Error("[invalid_route] Invalid page path.");
  if (!params || typeof params !== "object" || Array.isArray(params) || ![Object.prototype,null].includes(Object.getPrototypeOf(params))) throw new Error("[invalid_route] Expected a parameter object.");
  const entries=Object.entries(params);
  if (entries.length>24) throw new Error("[invalid_route] Too many parameters.");
  const clean=Object.create(null);
  for (const [key,value] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || ["constructor","prototype"].includes(key)) throw new Error("[invalid_route] Invalid parameter name.");
    if (!(value===null || typeof value==="boolean" || typeof value==="number" && Number.isFinite(value) || typeof value==="string" && value.length<=1024)) throw new Error("[invalid_route] Invalid parameter value.");
    clean[key]=value;
  }
  const json=JSON.stringify(clean);
  if (encodeURIComponent(json).length>4096) throw new Error("[invalid_route] Parameters too large.");
  return Object.freeze({path,params:Object.freeze(clean)});
}

export function interfaceURL(owner,path="/",params={}) {
  const route=normalizeRoute(path,params);
  return "scriptwidget://interface?owner="+encodeURIComponent(validOwner(owner))+"&path="+encodeURIComponent(route.path)+"&params="+encodeURIComponent(JSON.stringify(route.params));
}

export function parseInterfaceURL(url) {
  if(typeof url!=="string" || url.length>8192 || !url.startsWith("scriptwidget://interface?")) throw new Error("[invalid_route] Invalid interface URL.");
  const fields=Object.create(null);
  for(const part of url.slice("scriptwidget://interface?".length).split("&")){
    const i=part.indexOf("=");
    const key=part.slice(0,i);
    if(i<1 || !["owner","path","params"].includes(key) || Object.hasOwn(fields,key)) throw new Error("[invalid_route] Unknown or duplicate field.");
    fields[key]=decodeURIComponent(part.slice(i+1));
  }
  if(Object.keys(fields).length!==3) throw new Error("[invalid_route] Missing field.");
  const owner=validOwner(fields.owner);
  const route=normalizeRoute(fields.path,JSON.parse(fields.params));
  return Object.freeze({owner,...route});
}

export function resolveWidgetTap({owner,interfaceConfig,explicitAction=null}) {
  // Existing hit testing/dispatch stays authoritative: even an action that fails
  // must not fall through into launching an unrelated interface.
  if (explicitAction !== null && explicitAction !== undefined) return Object.freeze({kind:"existingAction",action:explicitAction});
  if (interfaceConfig == null) return Object.freeze({kind:"legacy"});
  return Object.freeze({kind:"interface",url:interfaceURL(owner)});
}

function validOwner(owner) {
  if (typeof owner !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(owner)) throw new Error("[invalid_route] Invalid installation identity.");
  return owner;
}
