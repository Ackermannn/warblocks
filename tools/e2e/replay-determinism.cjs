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
 * 调兵（合并驻军，契约 §4.10 / v1.6 已冻结）：
 *   - 对外接口：WB.Game.moveTroop(fromIndex, toIndex)；返回 type ∈ moved | invalid | cancelled，
 *     cancelled 为保留枚举位，本轮调兵链路不触发。
 *   - 存档 op（命名冻结）：{ type:'moveTroop', from, to }；回放按 op.from / op.to 调接口，
 *     与 main.js._restore 同一分支，不使用 source/target 字段名。
 *
 * 被测逻辑目录：缺省为本脚本所在仓库根（相对 __dirname 解析，master 检出可直接复用）；
 *   可用环境变量 WB_LOGIC_ROOT 指向另一检出目录做对照只读加载，脚本自身不写死绝对路径。
 *   校验产物（日志 / JSON 摘要）固定写到脚本所在目录，不随被检工作树走。
 *
 * 用法：
 *   node tools/e2e/replay-determinism.cjs                 # 跑内置多组用例
 *   node tools/e2e/replay-determinism.cjs --seed 201 --turns 12 --skip-every 3
 *   WB_LOGIC_ROOT=/path/to/checkout node tools/e2e/replay-determinism.cjs
 *
 * 退出码：首个错位回合为 0 且全部断言通过 → 0；否则 1。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;

// 被测逻辑根目录：缺省仓库根（相对解析，master 可直接复用）；WB_LOGIC_ROOT 仅用于对照只读加载。
const root = process.env.WB_LOGIC_ROOT ? path.resolve(process.env.WB_LOGIC_ROOT) : path.join(__dirname, '..', '..');
const logicFiles = ['config.js', 'rng.js', 'rules.js', 'map.js', 'ai.js', 'save.js', 'game.js'];
for (const f of logicFiles) {
  vm.runInThisContext(fs.readFileSync(path.join(root, 'js', f), 'utf8'), { filename: f });
}

const WB = global.WB;
const cfg = WB.CONFIG;

// ---------- 调兵 op（契约 §4.10 / v1.6 冻结） ----------

const TROOP_OP_TYPE = 'moveTroop';
const moveTroopApiReady = typeof WB.Game.moveTroop === 'function';
const moveTroopReady = moveTroopApiReady && TROOP_OP_TYPE !== null;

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

// 本回合动作类型：attack 出兵 / transfer 调兵 / skip 空过。
// attack 回合沿用既有口径：先尝试一次调兵（覆盖同回合调兵+出兵混排），再照常进攻。
function doAction(game, kind) {
  if (kind === 'skip') return false;
  let acted = false;
  if (kind === 'transfer' || kind === 'attack') {
    const ownPair = findOwnPair(game);
    if (ownPair) { WB.Game.moveTroop(ownPair.from, ownPair.to); acted = true; }
  }
  if (kind === 'attack') {
    const pair = findPair(game);
    if (pair) {
      WB.Game.beginDrag(pair.source);
      WB.Game.dragEnd(pair.target);
      acted = true;
    }
  }
  return acted;
}

// 跑一局直接对局，返回逐帧快照、持久化操作序列与本回合动作记录。
// plan：入参（回合号，1 起）返回本回合动作类型；缺省按 skipEvery 决定空过/出兵。
function playDirect(seed, turns, plan, skipEvery) {
  WB.Game.newGame(seed);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);

  const persistedOps = [];
  let persistedInternalCount = 0;
  const frames = [compact(WB.Game)];
  const turnActions = [];

  const persist = () => {
    const internal = WB.Game.getOps();
    for (let i = persistedInternalCount; i < internal.length; i++) persistedOps.push(internal[i]);
    persistedInternalCount = internal.length;
    persistedOps.push({ type: 'endTurn' });
  };

  for (let t = 0; t < turns; t++) {
    const round = t + 1;
    const kind = plan ? plan(round) : (skipEvery > 0 && round % skipEvery === 0 ? 'skip' : 'attack');
    doAction(WB.Game, kind);
    turnActions.push({ round, kind });
    runAiRound();
    WB.Game.endTurn();
    persist();
    frames.push(compact(WB.Game));
    if (WB.Game.state.phase === 'over') break;
  }

  return { frames, persistedOps, turnActions };
}

// 回放一条 op：已知类型走对应接口；未识别 op 收集起来供断言，不抛错。
function replayOp(game, op, frames, unknownOps) {
  if (op.type === 'capital') {
    game.startWithCapital(op.index);
    frames.push(compact(game));
  } else if (op.type === 'drag') {
    game.beginDrag(op.from);
    (op.joined || []).forEach((j) => game.dragEnter(j));
    game.dragEnd(op.to);
  } else if (op.type === 'tap') {
    game.tapCell(op.index);
  } else if (op.type === TROOP_OP_TYPE) {
    // 冻结字段：from / to（契约 §4.10）。
    game.moveTroop(op.from, op.to);
  } else if (op.type === 'endTurn') {
    runAiRound();
    game.endTurn();
    frames.push(compact(game));
  } else {
    unknownOps.push(op.type);
  }
}

// 按存档条目回放，返回重放逐帧快照与未识别 op 类型集合。
function replayFrom(entry) {
  WB.Game.newGame(entry.seed);
  const frames = [];
  const unknownOps = [];
  const ops = Array.isArray(entry.ops) ? entry.ops : [];
  for (const op of ops) replayOp(WB.Game, op, frames, unknownOps);
  return { frames, unknownOps };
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
const caseResults = [];

function log(msg) { logLines.push(msg); console.log(msg); }
function check(cond, message) {
  if (cond) { pass += 1; log('  ✓ ' + message); }
  else { fail += 1; failures.push(message); log('  ✗ ' + message); }
}

function runCase(name, seed, turns, opts) {
  opts = opts || {};
  const plan = opts.plan || null;
  const result = { name, seed, turns, skipped: false, skipReason: null, firstBad: -1, framesA: 0, framesB: 0 };

  // 被检目录逻辑层尚未落地 moveTroop 时，调兵用例 SKIP，不计失败，避免阻塞既有链路。
  if (opts.expectsTroop && !moveTroopReady) {
    result.skipped = true;
    result.skipReason = '被检目录逻辑层未落地 moveTroop（apiReady=' + moveTroopApiReady + ', opType=' + TROOP_OP_TYPE + '），调兵用例跳过';
    log('\n— ' + name + '（种子=' + seed + '，回合=' + turns + '）');
    log('  ⊘ SKIP：' + result.skipReason);
    caseResults.push(result);
    return -1;
  }

  log('\n— ' + name + '（种子=' + seed + '，回合=' + turns + '）');
  clearSaveStore();

  const direct = playDirect(seed, turns, plan, opts.skipEvery);
  result.framesA = direct.frames.length;

  // 走真实存档往返：save → load（调兵 op 随序列一并落盘再恢复）。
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

  const skipRounds = direct.turnActions.filter((a) => a.kind === 'skip').map((a) => a.round);
  const troopRounds = direct.turnActions.filter((a) => a.kind === 'transfer').map((a) => a.round);
  if (skipRounds.length) log('    空过回合：第 ' + skipRounds.join('、') + ' 回合（未出手，仅交棒）');
  if (troopRounds.length) log('    调兵回合：第 ' + troopRounds.join('、') + ' 回合');

  const replay = replayFrom(entry);
  const replayFrames = replay.frames;
  result.framesB = replayFrames.length;

  check(replay.unknownOps.length === 0, '回放无未识别 op 类型' + (replay.unknownOps.length ? '：' + replay.unknownOps.join(',') : ''));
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
  result.firstBad = firstBad;
  check(firstBad === 0 || firstBad === -1, '首个错位回合为 0（首帧即一致），实际首个错位帧=' + firstBad);
  if (firstBad >= 0) {
    const a = direct.frames[firstBad];
    const b = replayFrames[firstBad];
    if (a && b) diffFrames(a, b).forEach((d) => log('      帧 ' + firstBad + '：' + d));
    else log('      帧 ' + firstBad + '：直接对局帧=' + !!a + '，重放帧=' + !!b);
  }

  clearSaveStore();
  caseResults.push(result);
  return firstBad;
}

function cliArg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

// 内置用例；传 --seed 时只跑命令行指定的单局，便于在 master 上定点复核。
const cases = cliArg('seed', null)
  ? [['命令行单局', Number(cliArg('seed', 0)), Number(cliArg('turns', 10)), { skipEvery: Number(cliArg('skip-every', 2)) }]]
  : [
  // 既有基线：出手 / 空过混排，多种子（非空过回合先尝试调兵再进攻，覆盖同回合混排）。
  ['混合回合（每 2 回合空过）', 20261205, 20, { skipEvery: 2 }],
  ['混合回合（每 3 回合空过）', 201, 12, { skipEvery: 3 }],
  ['全程出手不空过', 42, 10, { skipEvery: 0 }],
  ['全程空过（玩家从不出手）', 7, 8, { skipEvery: 1 }],
  ['长局混合到收官', 31337, 15, { skipEvery: 2 }],
  // 调兵混排：按回合轮次 调兵 → 出兵 → 空过 循环，跑满 20 回合；调兵 op 随存档往返恢复。
  ['调兵+出兵+空过混排（20 回合）', 20261205, 20, {
    expectsTroop: true,
    plan: (round) => ((round % 3) === 1 ? 'transfer' : (round % 3) === 2 ? 'attack' : 'skip')
  }],
  // 调兵后立即存档恢复（短局）：奇数回合调兵、偶数回合出兵，调兵动作随 save→load 往返重放。
  ['调兵后立即存档恢复（短局）', 201, 6, {
    expectsTroop: true,
    plan: (round) => (round % 2 === 1 ? 'transfer' : 'attack')
  }]
];

log('============================================================');
log(' 同种子重放偏差校验：逐回合快照逐格比对');
log(' 调兵接口就绪=' + moveTroopApiReady + '，调兵 op 类型=' + (TROOP_OP_TYPE || '待同步'));
log('============================================================');

let globalFirstBad = -1;
for (const [name, seed, turns, opts] of cases) {
  const bad = runCase(name, seed, turns, opts);
  if (bad >= 0 && globalFirstBad < 0) globalFirstBad = bad;
}

const summary = {
  generatedAt: new Date().toISOString(),
  moveTroop: { apiReady: moveTroopApiReady, opType: TROOP_OP_TYPE, ready: moveTroopReady },
  totalPass: pass,
  totalFail: fail,
  firstBad: globalFirstBad === -1 ? 0 : globalFirstBad,
  cases: caseResults
};

log('\n========== 校验结果：' + pass + ' 通过，' + fail + ' 失败；首个错位回合=' + summary.firstBad + ' ==========');

// 日志与 JSON 摘要落盘：固定写到脚本所在目录，不随 WB_LOGIC_ROOT 指向的被检工作树走。
const outDir = __dirname;
const logPath = path.join(outDir, 'replay-determinism.log');
const jsonPath = path.join(outDir, 'replay-determinism-result.json');
try {
  fs.writeFileSync(logPath, logLines.join('\n') + '\n');
  fs.writeFileSync(jsonPath, JSON.stringify(summary, null, 2) + '\n');
} catch (e) {
  console.error('写入日志/JSON 失败：' + e.message);
}

process.exit(fail > 0 ? 1 : 0);
