// Loads the plain-browser UMD scripts in src/ from CommonJS tests (package.json is "type":"module").
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadScript(rel, extraGlobals = {}) {
  const file = path.join(__dirname, '..', 'src', rel);
  const code = fs.readFileSync(file, 'utf8');
  const mod = { exports: {} };
  const sandbox = Object.assign({
    module: mod, exports: mod.exports, console, setTimeout, clearTimeout, setInterval, clearInterval,
    URL, TextEncoder, TextDecoder, AbortController, fetch: globalThis.fetch, Promise, Date, Math, JSON
  }, extraGlobals);
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: file });
  return mod.exports;
}
module.exports = { loadScript };
