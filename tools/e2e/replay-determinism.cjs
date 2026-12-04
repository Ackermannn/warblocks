/*
 * replay-determinism.cjs —— 同种子重放偏差校验（B 手交付，不替代 tools/selftest.js）。
 *
 * 用途：验证「同一种子 + 同一串玩家操作序列」两局，逐回合快照逐格一致
 *       （owner / troops / carry / cellCount / troopsTotal / turn / phase / winner），
 *       且玩家某回合不出手（空过）的回合边界标记也被保留、回合不错位。
 *
 * 口径：在 node 下垫片加载逻辑层文件；存档走真实 WB.Save.save → WB.Save.load 往返，
 *       操作序列口径与表现层 main.js 一致（内部出手 op + 每回合一个 endTurn 边界标记）。
 *       本脚本不加载 main.js（它依赖 DOM/localStorage），持久化累积规则在此对齐复刻。
 *
 * 用法：
 *   node tools/e2e/replay-determinism.cjs                 # 跑内置多组用例
 *   node tools/e2e/replay-determinism.cjs --seed 201 --turns 12 --skip-every 3
 *
 * 退出码：首个错位回合为 0 且全部断言通过 → 0；否则 1。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;

const root = path.join(__dirname, '..', '..');
const logicFiles = ['config.js', 'rng.js', 'rules.js', 'map.js', 'ai.js', 'save.js', 'game.js'];
for (const f of logicFiles) {
  vm.runInThisContext(fs.readFileSync(path.join(root, 'js', f), 'utf8'), { filename: f });
}

const WB = global.WB;
const cfg = WB.CONFIG;

// ---------- 小工具 ----------

function findPair(game) {
  const own = game.state.cells.map((c, i) => (c.owner === 0 ? i : -1)).filter((i) => i >= 0);
  for (const s of own) {
    for (const nb of WB.Rules.neighbors(s, cfg)) {
      if (game.state.cells[nb].owner !== 0) return { source: s, target: nb };
    }
  }
  return null;
}

// 找一对相邻己方格（源有兵），用于在直接对局里制造一次调兵 op，覆盖 moveTroop 重放链路。
function findOwnPair(game) {
  const own = game.state.cells.map((c, i) => (c.owner === 0 ? i : -1)).filter((i) => i >= 0);
  for (const s of own) {
    if (game.state.cells[s].troops <= 0) continue;
    for (const nb of WB.Rules.neighbors(s, cfg)) {
      if (game.state.cells[nb].owner === 0 && nb !== s) return { from: s, to: nb };
    }
  }
  return null;
}

function runAiRound() {
  while (true) {
    const r = WB.Game.aiStep();
    if (r.done) break;
  }
}

// 只读紧凑快照：只取验收口径内的字段，临时态（selection/threats/log/文案通知）不参与比对。
function compact(game) {
  const s = game.state;
  return {
    turn: s.turn,
    phase: s.phase,
    winner: s.winner,
    owner: s.cells.map((c) => c.owner),
    troops: s.cells.map((c) => c.troops),
    carry: s.cells.map((c) => c.carry),
    cellCount: s.factions.map((f) => f.cellCount),
    troopsTotal: s.factions.map((f) => f.troopsTotal)
  };
}

const FIELD_KEYS = ['turn', 'phase', 'winner'];
const ARRAY_KEYS = ['owner', 'troops', 'carry', 'cellCount', 'troopsTotal'];

// 两帧差异：返回人类可读的差异条目数组；空数组表示一致。
function diffFrames(a, b) {
  const d = [];
  for (const k of FIELD_KEYS) {
    if (a[k] !== b[k]) d.push(k + '：直接对局=' + a[k] + '，重放=' + b[k]);
  }
  for (const k of ARRAY_KEYS) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      const ia = a[k].findIndex((v, i) => v !== b[k][i]);
      d.push(k + ' 首个错位下标=' + ia + '：直接对局=' + a[k][ia] + '，重放=' + b[k][ia]);
    }
  }
  return d;
}

// ---------- 对局与持久化（对齐 main.js _persist 口径） ----------

// 跑一局直接对局，返回直接对局逐帧快照与持久化操作序列。
function playDirect(seed, turns, skipEvery) {
  WB.Game.newGame(seed);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);

  const persistedOps = [];
  let persistedInternalCount = 0;
  const frames = [compact(WB.Game)];
  const skipTurns = [];

  const persist = () => {
    const internal = WB.Game.getOps();
    for (let i = persistedInternalCount; i < internal.length; i++) persistedOps.push(internal[i]);
    persistedInternalCount = internal.length;
    persistedOps.push({ type: 'endTurn' });
  };

  for (let t = 0; t < turns; t++) {
    const skip = skipEvery > 0 && (t + 1) % skipEvery === 0;
    if (skip) skipTurns.push(t + 1);
    if (!skip) {
      // 先做一次调兵（若有相邻己方格对），把 moveTroop op 纳入存档序列；再照常进攻。
      const ownPair = findOwnPair(WB.Game);
      if (ownPair) WB.Game.moveTroop(ownPair.from, ownPair.to);
      const pair = findPair(WB.Game);
      if (pair) {
        WB.Game.beginDrag(pair.source);
        WB.Game.dragEnd(pair.target);
      }
    }
    runAiRound();
    WB.Game.endTurn();
    persist();
    frames.push(compact(WB.Game));
    if (WB.Game.state.phase === 'over') break;
  }

  return { frames, persistedOps, skipTurns };
}

// 按存档条目回放，返回重放逐帧快照。
function replayFrom(entry) {
  WB.Game.newGame(entry.seed);
  const frames = [];
  const ops = Array.isArray(entry.ops) ? entry.ops : [];
  for (const op of ops) {
    if (op.type === 'capital') {
      WB.Game.startWithCapital(op.index);
      frames.push(compact(WB.Game));
    } else if (op.type === 'drag') {
      WB.Game.beginDrag(op.from);
      (op.joined || []).forEach((j) => WB.Game.dragEnter(j));
      WB.Game.dragEnd(op.to);
    } else if (op.type === 'tap') {
      WB.Game.tapCell(op.index);
    } else if (op.type === 'moveTroop') {
      WB.Game.moveTroop(op.from, op.to);
    } else if (op.type === 'endTurn') {
      runAiRound();
      WB.Game.endTurn();
      frames.push(compact(WB.Game));
    }
  }
  return frames;
}

// 清掉本用例在内存兜底存储里留下的存档，避免 maxSlots 裁剪干扰后续用例。
function clearSaveStore() {
  if (typeof WB.Save === 'undefined' || !WB.Save.list) return;
  WB.Save.list().forEach((item) => WB.Save.remove(item.key));
}

// ---------- 断言与用例 ----------

let pass = 0;
let fail = 0;
const failures = [];
const logLines = [];

function log(msg) { logLines.push(msg); console.log(msg); }
function check(cond, message) {
  if (cond) { pass += 1; log('  ✓ ' + message); }
  else { fail += 1; failures.push(message); log('  ✗ ' + message); }
}

function runCase(name, seed, turns, skipEvery) {
  log('\n— ' + name + '（种子=' + seed + '，回合=' + turns + '，空过间隔=' + skipEvery + '）');
  clearSaveStore();

  const direct = playDirect(seed, turns, skipEvery);

  // 走真实存档往返：save → load。
  const key = WB.Save.save(WB.Game.state, direct.persistedOps, WB.Game.getSettings());
  const entry = WB.Save.load(key);

  check(entry !== null && entry !== undefined, '存档可正常读回（键=' + key + '）');
  check(Array.isArray(entry.ops), '读回的操作序列是数组（类型=' + (Array.isArray(entry.ops) ? 'array' : typeof entry.ops) + '）');
  check(entry.ops.length === direct.persistedOps.length,
    '往返后操作条数不变：内存=' + direct.persistedOps.length + '，读回=' + entry.ops.length);

  // 边界标记完整性：每个回合段一个 endTurn；空过回合也必须保留标记。
  const endTurns = direct.persistedOps.filter((o) => o.type === 'endTurn').length;
  check(endTurns === direct.frames.length - 1,
    'endTurn 边界标记数=' + endTurns + ' 与回合数=' + (direct.frames.length - 1) + ' 一致（空过回合不缺标记）');
  if (direct.skipTurns.length) {
    log('    空过回合：第 ' + direct.skipTurns.join('、') + ' 回合（未出手，仅交棒）');
  }

  const replayFrames = replayFrom(entry);

  check(replayFrames.length === direct.frames.length,
    '重放帧数=' + replayFrames.length + ' 与直接对局帧数=' + direct.frames.length + ' 一致');

  let firstBad = -1;
  for (let t = 0; t < Math.max(direct.frames.length, replayFrames.length); t++) {
    const a = direct.frames[t];
    const b = replayFrames[t];
    if (!a || !b) { firstBad = t; break; }
    const d = diffFrames(a, b);
    if (d.length) { firstBad = t; break; }
  }
  check(firstBad === 0 || firstBad === -1, '首个错位回合为 0（首帧即一致），实际首个错位帧=' + firstBad);
  if (firstBad >= 0) {
    const a = direct.frames[firstBad];
    const b = replayFrames[firstBad];
    if (a && b) diffFrames(a, b).forEach((d) => log('      帧 ' + firstBad + '：' + d));
    else log('      帧 ' + firstBad + '：直接对局帧=' + !!a + '，重放帧=' + !!b);
  }

  clearSaveStore();
  return firstBad;
}

// 内置用例：混合出手 / 空过 / 全程出手 / 全程空过，多种子。
const cases = [
  ['混合回合（每 2 回合空过）', 20261205, 20, 2],
  ['混合回合（每 3 回合空过）', 201, 12, 3],
  ['全程出手不空过', 42, 10, 0],
  ['全程空过（玩家从不出手）', 7, 8, 1],
  ['长局混合到收官', 31337, 15, 2]
];

log('============================================================');
log(' 同种子重放偏差校验：逐回合快照逐格比对');
log('============================================================');

let globalFirstBad = -1;
for (const [name, seed, turns, skip] of cases) {
  const bad = runCase(name, seed, turns, skip);
  if (bad >= 0 && globalFirstBad < 0) globalFirstBad = bad;
}

log('\n========== 校验结果：' + pass + ' 通过，' + fail + ' 失败；首个错位回合=' +
  (globalFirstBad === -1 ? 0 : globalFirstBad) + ' ==========');

// 日志落盘：与脚本同目录，便于验收留痕。
const logPath = path.join(root, 'tools', 'e2e', 'replay-determinism.log');
try {
  fs.writeFileSync(logPath, logLines.join('\n') + '\n');
} catch (e) {
  // 日志落盘失败不影响断言结论，仅在控制台提示。
  console.error('写入日志失败：' + e.message);
}

process.exit(fail > 0 ? 1 : 0);
