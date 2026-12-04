/*
 * repro.js —— 验收侧独立可复现性探针（不替代 tools/selftest.js）。
 * 用法：node tools/e2e/repro.js
 * 在 node 下垫片加载 js/ 逻辑文件，验证：
 *   1. 同一种子连开两局，130 格 owner 序列与首都下标集合一致；
 *   2. 换种子后 owner 序列不同；
 *   3. 同一局内两次 snapshot() 深拷贝一致（快照不被回写污染）。
 * 只做只读断言，不改动任何交付文件。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;

const root = path.join(__dirname, '..', '..');
const logicFiles = ['config.js', 'rng.js', 'rules.js', 'map.js', 'ai.js', 'save.js', 'game.js'];
for (const f of logicFiles) {
  const code = fs.readFileSync(path.join(root, 'js', f), 'utf8');
  vm.runInThisContext(code, { filename: f });
}

const WB = global.WB;

let pass = 0;
let fail = 0;
function check(cond, message) {
  if (cond) { pass += 1; console.log('  ✓ ' + message); }
  else { fail += 1; console.error('  ✗ ' + message); }
}

function boot(seed) {
  WB.Game.newGame(seed);
  const st = WB.Game.state;
  WB.Game.startWithCapital(st.candidates[0]);
  return WB.Game;
}

function ownerSequence(game) { return game.state.cells.map((c) => c.owner); }
function capitals(game) {
  return game.state.cells.filter((c) => c.isCapital).map((c) => c.i).sort((a, b) => a - b);
}

console.log('1. 同一种子两局：owner 序列与首都一致');
{
  const A = boot(42);
  const ownerA = ownerSequence(A);
  const capA = capitals(A);
  const B = boot(42);
  check(JSON.stringify(ownerA) === JSON.stringify(ownerSequence(B)), '种子 42 两局 owner 序列一致');
  check(JSON.stringify(capA) === JSON.stringify(capitals(B)), '种子 42 两局首都下标集合一致');
}

console.log('2. 换种子：地图必须不同');
{
  const C = boot(7);
  const ownerC = ownerSequence(C); // 单例随后一局会被覆盖，必须先快照
  WB.Game.newGame(42);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  check(JSON.stringify(ownerC) !== JSON.stringify(ownerSequence(WB.Game)), '种子 7 与种子 42 的 owner 序列不同');
}

console.log('3. snapshot 为只读深拷贝：连续两次快照一致，且回写快照不污染状态');
{
  const G = boot(123);
  const s1 = G.snapshot();
  const s2 = G.snapshot();
  check(JSON.stringify(s1) === JSON.stringify(s2), '同一状态两次 snapshot 完全一致');
  s1.cells[0].owner = 99;
  s1.factions[0].cellCount = -1;
  const s3 = G.snapshot();
  check(s3.cells[0].owner !== 99 && s3.factions[0].cellCount !== -1, '改动快照副本不影响真实状态');
}

console.log('\n========== 复现性探针：' + pass + ' 通过，' + fail + ' 失败 ==========');
process.exit(fail > 0 ? 1 : 0);
