// Plain-node test for src/utils/signUpRule.js. Run: node scripts/test-sign-up-rule.js
const assert = require('assert');
const path = require('path');
const babel = require('@babel/core');
const Module = require('module');
const file = path.join(__dirname, '../src/utils/signUpRule.js');
const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
const m = new Module(file, module); m.filename = file; m._compile(code, file);
const { canSelfSignUp } = m.exports;
assert.strictEqual(canSelfSignUp('web'), true);
assert.strictEqual(canSelfSignUp('android'), false);
assert.strictEqual(canSelfSignUp('ios'), false);
assert.strictEqual(canSelfSignUp(undefined), false);
console.log('4/4 passed');
