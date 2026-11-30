import { inferredLibraries, makeError, runtimeContract, utf8ByteLength, validateByteCount, wrappedSource } from "./contract.js";

/// Wraps a host-specific Babel entry point. `transform(source)` must run the
/// bundled support.bundle/core.js with presets: ['scriptwidget'].
export function createCompiler(transform) {
  const cache = new Map();
  const capacity=16*1024*1024;
  let bytes=0;
  return {
    fingerprint: runtimeContract.compilerFingerprint,
    transform(source) {
      if (cache.has(source)) {
        const cached=cache.get(source);cache.delete(source);cache.set(source,cached);
        return cached.result;
      }
      const result = transform(source);
      if(typeof result!=="string")return result;
      const cost=utf8ByteLength(source)+utf8ByteLength(result);
      if(cost<=capacity){
        while(cache.size>=64||bytes+cost>capacity){
          const oldest=cache.keys().next().value;
          bytes-=cache.get(oldest).cost;cache.delete(oldest);
        }
        cache.set(source,{result,cost});bytes+=cost;
      }
      return result;
    },
  };
}

function describe(error) {
  let message;
  try { message = String(error); } catch { message = "unknown error"; }
  return message;
}

/// Mirrors ScriptWidgetRuntime.transform plus ScriptWidgetCompiler.compile.
/// A Babel exception is reported as scriptException because the native
/// compiler receives "undefined" output and then reports the exception.
export function compilePackageEntry(compiler, source, { wrap = true, callFunction = "" } = {}) {
  const sourceError = validateByteCount(source, runtimeContract.maximumSourceBytes, "Source");
  if (sourceError) return { ok: false, kind: sourceError.kind, message: sourceError.message };
  const input = wrap ? wrappedSource(source, callFunction) : source;
  let code;
  try {
    code = compiler.transform(input);
  } catch (error) {
    return { ok: false, kind: "scriptException", message: describe(error) };
  }
  if (typeof code !== "string") {
    return { ok: false, kind: "transformError", message: "Transform result is nil" };
  }
  const transpiledError = validateByteCount(code, runtimeContract.maximumTranspiledBytes, "Transpiled script");
  if (transpiledError) return { ok: false, kind: transpiledError.kind, message: transpiledError.message };
  return { ok: true, code, libraries: inferredLibraries(code) };
}

export { makeError };
