'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadEngine(rootDir) {
  const source = fs.readFileSync(path.join(rootDir, 'engine.js'), 'utf8');
  const context = {
    console,
    crypto: globalThis.crypto,
  };
  vm.createContext(context);
  vm.runInContext(source + '\n;this.__engine={newGame,deal,reduceAction,validState,botAct,cm,ck};', context);
  return context.__engine;
}

module.exports = { loadEngine };
