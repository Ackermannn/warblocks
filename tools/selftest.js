/*
 * selftest.js —— 规则层自检。
 * 用法：在 warblocks 目录下执行 `node tools/selftest.js`，一条命令跑完契约 §6 的 10 项断言。
 * 不依赖 npm / 构建工具；node 下用 global.window 垫片让传统 script 挂到全局 WB。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ---------- node 垫片：让浏览器写法的 js 文件在 node 里同样能跑 ----------
global.window = global;

const root = path.join(__dirname, '..');
const logicFiles = ['config.js', 'rng.js', 'rules.js', 'map.js', 'ai.js', 'save.js', 'game.js'];
for (const f of logicFiles) {
  const code = fs.readFileSync(path.join(root, 'js', f), 'utf8');
  vm.runInThisContext(code, { filename: f });
}

const WB = global.WB;
const CONFIG = WB.CONFIG;

// ---------- 断言小工具 ----------
let pass = 0;
let fail = 0;
const failures = [];

function check(cond, message) {
  if (cond) {
    pass += 1;
    console.log('  ✓ ' + message);
  } else {
    fail += 1;
    failures.push(message);
    console.error('  ✗ ' + message);
  }
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// 开一局并选定首都，返回 Game 实例。
function bootGame(seed) {
  WB.Game.newGame(seed);
  const st = WB.Game.state;
  WB.Game.startWithCapital(st.candidates[0]);
  return WB.Game;
}

function ownerSequence(game) {
  return game.state.cells.map(c => c.owner);
}

function capitals(game) {
  return game.state.cells.filter(c => c.isCapital).map(c => c.i).sort((a, b) => a - b);
}

function pickOwn(game) {
  return game.state.cells.map((c, i) => c.owner === 0 ? i : -1).filter(i => i >= 0);
}

// ============================================================
console.log('\n1. 可复现：同一种子重放地图与首都必须一致，换种子必须不同');
// ============================================================
{
  // newGame 之前 snapshot 不得返回 null：给合法 idle 空壳，避免表现层读 snap.phase 抛错。
  const idle = WB.Game.snapshot();
  check(idle.phase === 'idle' && Array.isArray(idle.factions) && idle.factions.length === 0 &&
    idle.cells.length === CONFIG.board.cols * CONFIG.board.rows &&
    idle.cells.every(c => c.owner === -1),
    'newGame 前 snapshot 返回 idle 空壳：factions 为空、130 格全中立');

  const A = bootGame(42);
  const ownerA = ownerSequence(A);
  const capA = capitals(A);

  const B = bootGame(42);
  const ownerB = ownerSequence(B);
  const capB = capitals(B);

  check(deepEqual(ownerA, ownerB), '同一种子两局的 130 格 owner 序列完全一致');
  check(deepEqual(capA, capB), '同一种子两局的首都下标集合完全一致');

  const C = bootGame(7);
  check(!deepEqual(ownerA, ownerSequence(C)), '换种子后地图 owner 序列不同');
}

// 剥掉行注释与块注释，只查真实调用，避免注释里提到该词造成永久红点。
function stripComments(code) {
  code = code.replace(/\/\*[\s\S]*?\*\//g, '');
  return code.split('\n').map(line => {
    const idx = line.indexOf('//');
    return idx === -1 ? line : line.slice(0, idx);
  }).join('\n');
}

function usesBundledRandom(code) {
  return /Math\.random\s*\(/.test(stripComments(code));
}

// ============================================================
console.log('\n2. 无内置随机数：js/ 与 index.html 中不得出现 Math.random() 真实调用');
// ============================================================
{
  const jsDir = path.join(root, 'js');
  const files = fs.readdirSync(jsDir).filter(f => f.endsWith('.js'));
  let hit = null;
  for (const f of files) {
    const text = fs.readFileSync(path.join(jsDir, f), 'utf8');
    if (usesBundledRandom(text)) hit = f;
  }
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  if (usesBundledRandom(html)) hit = 'index.html';
  check(hit === null, 'js/ 与 index.html 全部零命中 Math.random() 真实调用' + (hit ? '（命中：' + hit + '）' : ''));

  // 反向自测：检测器必须能抓到真实调用，且不会被纯注释误伤。
  check(usesBundledRandom('const x = Math.random();') === true, '反向自测：真实 Math.random() 调用能被检测器抓到');
  check(usesBundledRandom('// Math.random() 只是注释\nconst a = 1;') === false, '反向自测：注释里的 Math.random() 不误报');
  check(usesBundledRandom('/* Math.random() 块注释 */\nconst b = 2;') === false, '反向自测：块注释里的 Math.random() 不误报');
}

// ============================================================
console.log('\n3. 增长取整：方案乙 carry 累积余数，10 回合与浮点手算一致，不超上限、不为负');
// ============================================================
{
  const cfg = CONFIG;
  const s = 10; // 己方总格数固定 10，便于手算对账
  const cell = { troops: 0, carry: 0 };

  // 独立浮点参照：每回合 g = base*(1 - s/damping)，余数用浮点累计后向下取整。
  let refTroops = 0;
  let refCarry = 0;
  for (let turn = 1; turn <= 10; turn++) {
    WB.Rules.applyGrowth(cell, s, cfg);
    const g = cfg.growth.base * (1 - s / cfg.growth.damping);
    refCarry += g;
    const gain = Math.floor(refCarry);
    refCarry -= gain;
    refTroops = Math.min(cfg.growth.cap, refTroops + gain);
    check(cell.troops === refTroops, '第 ' + turn + ' 回合 troops=' + cell.troops + ' 与手算 ' + refTroops + ' 一致');
    check(cell.troops >= 0, '第 ' + turn + ' 回合 troops 不为负（=' + cell.troops + '）');
    check(cell.troops <= cfg.growth.cap, '第 ' + turn + ' 回合 troops 不超过上限 ' + cfg.growth.cap);
  }
}

// ============================================================
console.log('\n4. 胜判定与进驻：相等/差 1/差 0 边界全覆盖');
// ============================================================
{
  const cfg = CONFIG;
  // 相等（差 0）：胜，进驻保底 1 兵。
  const eq = WB.Rules.resolveAttack(5, 5, cfg);
  check(eq.win === true, 'attack_total = dst.troops（5 vs 5）判定为胜');
  check(eq.garrison === 1, '相等时进驻 max(1, 0) = 1，实际 ' + eq.garrison);

  // 差 1：攻方少 1，判负。
  const lose = WB.Rules.resolveAttack(4, 5, cfg);
  check(lose.win === false, 'attack_total 比守军少 1（4 vs 5）判定为负');
  check(lose.garrison === 0, '失败时不产生进驻兵力（garrison=0）');

  // 差 1：攻方多 1，胜，进驻 1 兵。
  const win = WB.Rules.resolveAttack(6, 5, cfg);
  check(win.win === true, 'attack_total 比守军多 1（6 vs 5）判定为胜');
  check(win.garrison === 1, '多 1 时进驻 max(1, 1) = 1，实际 ' + win.garrison);

  // 富余较多：进驻 = 差值。
  const big = WB.Rules.resolveAttack(9, 5, cfg);
  check(big.win === true && big.garrison === 4, '攻方 9 vs 守 5，进驻 = 9-5 = 4，实际 ' + big.garrison);
}

// ============================================================
console.log('\n5. 公敌阈值：T(3)=50、T(4)=38');
// ============================================================
{
  check(WB.Rules.publicEnemyThreshold(3, CONFIG) === 50, 'N=3 阈值为 50，实际 ' + WB.Rules.publicEnemyThreshold(3, CONFIG));
  check(WB.Rules.publicEnemyThreshold(4, CONFIG) === 38, 'N=4 阈值为 38，实际 ' + WB.Rules.publicEnemyThreshold(4, CONFIG));
}

// ============================================================
console.log('\n6. 拖拽与选择状态机（契约 §4.5 / §4.7 七条转移）');
// ============================================================
{
  // 6.1 起手入首源
  let g = bootGame(101);
  const own = pickOwn(g);
  const start = own[0];
  let r = g.beginDrag(start);
  check(r.ok === true && r.type === 'begun' && g.state.selection.sources.length === 1 && g.state.selection.dragActive === true,
    '起手按己方格：返回 begun，sources 入首源、dragActive=true');

  // 6.2 滑过相邻己方格并入（上限 2）
  const ownNeighbor = WB.Rules.neighbors(start, CONFIG).find(n => g.state.cells[n].owner === 0);
  if (ownNeighbor !== undefined) {
    r = g.dragEnter(ownNeighbor);
    check(r.added === true && r.type === 'joined' && g.state.selection.sources.length === 2,
      '滑过相邻己方格：并入成功，sources 达到 2 个');
    // 再滑第三格应被上限忽略，reason=full
    const third = own.find(i => i !== start && i !== ownNeighbor);
    if (third !== undefined) {
      r = g.dragEnter(third);
      check(r.added === false && r.reason === 'full' && g.state.selection.sources.length === 2,
        '超过上限 2 源：第三格被忽略（reason=full），sources 仍为 2');
    }
  } else {
    check(false, '找到一个己方邻格用于并入断言');
  }

  // 6.3 滑过不相邻己方格不并入，reason=notAdjacent
  g = bootGame(102);
  const s0 = pickOwn(g)[0];
  g.beginDrag(s0);
  const nonAdj = pickOwn(g).find(i => i !== s0 && !WB.Rules.isAdjacent(s0, i, CONFIG));
  if (nonAdj !== undefined) {
    r = g.dragEnter(nonAdj);
    check(r.added === false && r.reason === 'notAdjacent' && g.state.selection.sources.length === 1,
      '滑过不相邻己方格：不并入（reason=notAdjacent），sources 仍为 1');
  } else {
    check(false, '找到一个不相邻己方格用于忽略断言');
  }

  // 6.4 抬手在相邻敌格 → 结算，返回 combat 结构
  g = bootGame(103);
  const ownCells = pickOwn(g);
  let attackCase = null;
  for (const s of ownCells) {
    for (const nb of WB.Rules.neighbors(s, CONFIG)) {
      if (g.state.cells[nb].owner !== 0) { attackCase = { s, target: nb }; break; }
    }
    if (attackCase) break;
  }
  if (attackCase) {
    g.beginDrag(attackCase.s);
    r = g.dragEnd(attackCase.target);
    check(r.type === 'attacked', '抬手在相邻敌格：触发进攻结算，type=attacked');
    check(r.target === attackCase.target && r.combat !== null, '返回体带 target 与 combat 对象');
    check(typeof r.combat.attackTotal === 'number' && typeof r.combat.defend === 'number' &&
      typeof r.combat.won === 'boolean' && typeof r.combat.garrison === 'number' &&
      typeof r.combat.captured === 'boolean' && typeof r.combat.defendersLeft === 'number',
      'combat 含 attackTotal/defend/won/garrison/captured/defendersLeft 全字段');
    check(g.state.selection.sources.length === 0, '结算后选择已清空');
  } else {
    check(false, '找到一个相邻非己方格用于结算断言');
  }

  // 6.5 抬手在非相邻敌格 → 整盘取消，源格兵力一格不动
  g = bootGame(104);
  const own2 = pickOwn(g);
  let farEnemy = null;
  for (const s of own2) {
    for (let i = 0; i < g.state.cells.length; i++) {
      const c = g.state.cells[i];
      if (c.owner !== 0 && !WB.Rules.isAdjacent(s, i, CONFIG)) { farEnemy = { s, target: i }; break; }
    }
    if (farEnemy) break;
  }
  if (farEnemy) {
    const srcBefore = g.state.cells[farEnemy.s].troops;
    g.beginDrag(farEnemy.s);
    r = g.dragEnd(farEnemy.target);
    check(r.type === 'cancelled', '抬手在非相邻敌格：整盘取消，type=cancelled');
    check(g.state.cells[farEnemy.s].troops === srcBefore, '取消后源格兵力保持不变（=' + srcBefore + '）');
  } else {
    check(false, '找到一个非相邻敌格用于取消断言');
  }

  // 6.6 按同一格抬手 → 转粘着选中（type=selected）
  g = bootGame(105);
  const sticky = pickOwn(g)[0];
  g.beginDrag(sticky);
  r = g.dragEnd(sticky);
  check(r.type === 'selected' && g.state.selection.sources.length === 1 && g.state.selection.dragActive === false,
    '零位移按同一格抬手：转为粘着选中（type=selected），sources 保留、dragActive=false');

  // 6.6b 抬手在另一己方格：不清空，转粘着选中（type=selected），两源保留
  g = bootGame(107);
  const ownPair = pickOwn(g);
  let pairA = ownPair[0];
  let pairB = WB.Rules.neighbors(pairA, CONFIG).find(n => g.state.cells[n].owner === 0 && n !== pairA);
  if (pairB !== undefined) {
    g.beginDrag(pairA);
    g.dragEnter(pairB);
    r = g.dragEnd(pairB);
    check(r.type === 'selected' && g.state.selection.sources.length === 2 && g.state.selection.dragActive === false,
      '拖到另一己方格松手：转粘着选中（type=selected），sources 保留 2、dragActive=false');
    check(g.snapshot().selection.sources.length === 2, '棋盘选中态未被清：快照 sources 仍为 2');
  } else {
    check(false, '找到相邻己方格对用于己格抬手断言');
  }

  // 6.6c 抬手落回已在 sources 里的己方格：同样走粘着选中分支，不清源
  g = bootGame(108);
  const backA = pickOwn(g)[0];
  const backB = WB.Rules.neighbors(backA, CONFIG).find(n => g.state.cells[n].owner === 0 && n !== backA);
  if (backB !== undefined) {
    g.beginDrag(backA);
    g.dragEnter(backB);
    r = g.dragEnd(backA);
    check(r.type === 'selected' && g.state.selection.sources.length === 2 && g.state.selection.dragActive === false,
      '落回已选源格：走粘着选中分支，sources 保留 2、dragActive=false');
    check(g.snapshot().selection.sources.length === 2, '落回源格后选中态未被清：快照 sources 仍为 2');
  } else {
    check(false, '找到相邻己方格对用于落回源格断言');
  }

  // 6.7 点空白 → 取消选择
  g = bootGame(106);
  const blank = g.state.cells.find(c => c.owner === -1);
  g.beginDrag(pickOwn(g)[0]);
  r = g.tapCell(blank.i);
  check(r.type === 'cancelled', '点中立空白：取消当前选择，type=cancelled');
}

// 在己方领地中找一对「源格 + 与之直接相邻的非己方格」。
function findAttackPair(game) {
  const own = pickOwn(game);
  for (const s of own) {
    for (const nb of WB.Rules.neighbors(s, CONFIG)) {
      if (game.state.cells[nb].owner !== 0) return { source: s, target: nb };
    }
  }
  return null;
}

// AI 跑完一整轮：所有存活 AI 各出一次手。
function runAiRound() {
  while (true) {
    const r = WB.Game.aiStep();
    if (r.done) break;
  }
}

// ============================================================
console.log('\n7. 操作序列重放：多回合（含 AI 行动与兵力增长）重放后逐格快照一致');
// ============================================================
{
  const SEED = 201;
  const TURNS = 3;

  // 原局：逐回合「玩家进攻 → AI 一轮 → 收尾」，存每回合快照。
  WB.Game.newGame(SEED);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  const snapsA = [WB.Game.snapshot()];
  for (let t = 0; t < TURNS; t++) {
    const pair = findAttackPair(WB.Game);
    if (pair) {
      WB.Game.beginDrag(pair.source);
      WB.Game.dragEnd(pair.target);
    }
    runAiRound();
    WB.Game.endTurn();
    snapsA.push(WB.Game.snapshot());
  }
  const ops = WB.Game.getOps();

  // 重放：种子重建，玩家操作来自序列；AI 行动与增长由逻辑层确定性推导，节拍与原局对齐。
  WB.Game.newGame(SEED);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  const snapsB = [WB.Game.snapshot()];
  const playerOps = ops.filter(o => o.type !== 'capital');
  let oi = 0;
  for (let t = 0; t < TURNS; t++) {
    if (oi < playerOps.length) {
      const op = playerOps[oi++];
      if (op.type === 'drag') {
        WB.Game.beginDrag(op.from);
        for (const j of op.joined) WB.Game.dragEnter(j);
        WB.Game.dragEnd(op.to);
      } else {
        WB.Game.tapCell(op.index);
      }
    }
    runAiRound();
    WB.Game.endTurn();
    snapsB.push(WB.Game.snapshot());
  }

  let matched = snapsA.length === snapsB.length;
  for (let t = 0; t < snapsA.length && matched; t++) {
    if (!deepEqual(snapsA[t], snapsB[t])) matched = false;
  }
  check(matched, '多回合重放后逐格快照一致（owner/troops/carry/计数/威胁逐项对齐）');
}

// ============================================================
console.log('\n8. AI 合击受限：威胁条目源格必与目标相邻；forAI=false 时不产生威胁');
// ============================================================
{
  // 先在 forAI=true 下跑若干轮 AI，收集威胁条目。
  const g = bootGame(301);
  for (let step = 0; step < 40 && g.state.phase !== 'over'; step++) {
    g.aiStep();
  }
  let allAdjacent = true;
  for (const t of g.state.threats) {
    for (const s of t.sources) {
      if (!WB.Rules.isAdjacent(s, t.target, CONFIG)) allAdjacent = false;
    }
  }
  check(allAdjacent, 'forAI=true 时每条威胁的源格都与 target 直接相邻');

  // 关掉合击：AI 只能单源，不应产生任何威胁条目。
  CONFIG.combo.forAI = false;
  const g2 = bootGame(302);
  for (let step = 0; step < 40 && g2.state.phase !== 'over'; step++) {
    g2.aiStep();
  }
  check(g2.state.threats.length === 0, 'forAI=false 时 threats 一条都不产生，实际 ' + g2.state.threats.length);
  CONFIG.combo.forAI = true; // 恢复默认，避免影响后续断言
}

// ============================================================
console.log('\n9. 开局模式：fixed6 每方 6 格且与首都连通；evenSplit 实验分支跑通且格数差 ≤1');
// ============================================================
{
  // fixed6 主流程。
  const g = bootGame(401);
  const factions = g.state.factions;
  let allSix = true;
  for (const f of factions) {
    if (f.cellCount !== CONFIG.start.fixedCells) allSix = false;
  }
  check(allSix, 'fixed6 下每方恰好 ' + CONFIG.start.fixedCells + ' 格，实际各方格数 [' +
    factions.map(f => f.cellCount).join(',') + ']');

  // 连通性：从首都出发 BFS，能走遍本方全部格。
  let connected = true;
  for (const f of factions) {
    const start = g.state.cells.find(c => c.isCapital && c.owner === f.id);
    const seen = new Set([start.i]);
    const queue = [start.i];
    while (queue.length) {
      const cur = queue.shift();
      for (const nb of WB.Rules.neighbors(cur, CONFIG)) {
        if (!seen.has(nb) && g.state.cells[nb].owner === f.id) { seen.add(nb); queue.push(nb); }
      }
    }
    const ownCount = g.state.cells.filter(c => c.owner === f.id).length;
    if (seen.size !== ownCount) connected = false;
  }
  check(connected, '每方领地从首都出发 BFS 均可连通，无飞地');

  // evenSplit 实验分支：只跑通算法，不进主界面。
  CONFIG.start.initialCellsMode = 'evenSplit';
  WB.Game.newGame(402);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  const counts = WB.Game.state.factions.map(f => f.cellCount);
  const diff = Math.max.apply(null, counts) - Math.min.apply(null, counts);
  check(diff <= 1, 'evenSplit 分支各方格数差 ≤1，实际 [' + counts.join(',') + ']');
  CONFIG.start.initialCellsMode = 'fixed6';
}

// ============================================================
console.log('\n9.5 玩家色独立：玩家不与敌方势力表共用色板索引，图例含玩家且置顶');
// ============================================================
{
  const gp = bootGame(403);
  const fac = gp.state.factions;
  const me = fac.find(f => f.isPlayer);
  check(!!me, '势力表含玩家条目（isPlayer）');
  check(me && me.color === CONFIG.player.color,
    '玩家色取独立 CONFIG.player.color=' + CONFIG.player.color + '，实际 ' + (me && me.color));
  check(me && me.name === CONFIG.player.name, '玩家名取 CONFIG.player.name（' + CONFIG.player.name + '）');
  const ai = fac.filter(f => !f.isPlayer);

  // 启用集长度 = count - 1；名池/色板同下标逐项一一对应（预留第 4 家不启用）。
  const enabledNames = CONFIG.faction.names.slice(0, CONFIG.faction.count - 1);
  const enabledColors = CONFIG.faction.colors.slice(0, CONFIG.faction.count - 1);
  check(ai.length === CONFIG.faction.count - 1,
    '启用集长度=' + ai.length + ' = count-1=' + (CONFIG.faction.count - 1));
  let mapped = true;
  ai.forEach((f, i) => {
    if (f.name !== enabledNames[i] || f.color !== enabledColors[i]) mapped = false;
  });
  check(mapped, '启用集名单与色板逐项对应：' + enabledNames.map((n, i) => n + '→' + enabledColors[i]).join('、'));

  const clash = ai.filter(f => f.color === CONFIG.player.color);
  check(clash.length === 0, '玩家色不在启用集内，且与每个敌方势力色两两不同（无撞色）');
  check(fac[0] && fac[0].isPlayer, '图例条目置顶：玩家排在势力表第一位');
  // 图例条目数 = count（敌方 count-1 + 玩家 1）。
  check(fac.length === CONFIG.faction.count,
    '图例条目数=' + fac.length + ' = count=' + CONFIG.faction.count + '（3 敌方 + 我）');
}

// ============================================================
console.log('\n10. 收官判定：格数 → 兵力 → id 升序定胜，日志写明凭哪项领先');
// ============================================================
{
  // 造一个三家存活、可控兵力的局面，直接走收官比较逻辑。
  function forceSituation(stats) {
    WB.Game.newGame(601);
    WB.Game.startWithCapital(WB.Game.state.candidates[0]);
    const st = WB.Game.state;
    st.factions.forEach((f, i) => {
      f.alive = true;
      f.cellCount = stats[i].cells;
      f.troopsTotal = stats[i].troops;
    });
    return st;
  }

  // 情形 A：格数不同 → 格数最大者胜（f1：12 格）。
  let st = forceSituation([{ cells: 10, troops: 20 }, { cells: 12, troops: 15 }, { cells: 9, troops: 30 }, { cells: 8, troops: 10 }]);
  WB.Game._finishByScore();
  check(st.winner === 1, '格数不同时格数最大者胜（期望 id=1，实际 id=' + st.winner + '）');
  check(/格数/.test(st.log[st.log.length - 1].text), '日志写明凭「格数」领先：' + st.log[st.log.length - 1].text);

  // 情形 B：格数相同、兵力不同 → 兵力最大者胜（f1：10 格 / 25 兵）。
  st = forceSituation([{ cells: 10, troops: 20 }, { cells: 10, troops: 25 }, { cells: 9, troops: 30 }, { cells: 8, troops: 10 }]);
  WB.Game._finishByScore();
  check(st.winner === 1, '格数相同比兵力，兵力最大者胜（期望 id=1，实际 id=' + st.winner + '）');
  check(/兵力/.test(st.log[st.log.length - 1].text), '日志写明凭「兵力」领先：' + st.log[st.log.length - 1].text);

  // 情形 C：格数、兵力都相同 → id 小者胜（f0）。
  st = forceSituation([{ cells: 10, troops: 20 }, { cells: 10, troops: 20 }, { cells: 9, troops: 30 }, { cells: 8, troops: 10 }]);
  WB.Game._finishByScore();
  check(st.winner === 0, '格数兵力都相同取 id 小者（期望 id=0，实际 id=' + st.winner + '）');
  check(/编号/.test(st.log[st.log.length - 1].text), '日志写明凭「编号」领先：' + st.log[st.log.length - 1].text);

  // 走 endTurn 路径：回合数打满后同样进入收官，phase=over。
  WB.Game.newGame(602);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  WB.Game.state.turn = WB.Game.state.maxTurn;
  WB.Game.endTurn();
  check(WB.Game.state.phase === 'over', '回合数打满后 endTurn 进入 over 状态');
}

// ============================================================
console.log('\n附加：joinRequiresAdjacency 关闭后，两源对同一目标的夹击可以结算成功');
// ============================================================
{
  CONFIG.combo.joinRequiresAdjacency = false;
  const g = bootGame(501);
  // 取棋盘中部一格，左邻与上邻互不相邻，但都与目标相邻——典型夹击位。
  const target = 65;
  const left = target - 1;
  const up = target - CONFIG.board.cols;
  g.state.cells[left].owner = 0;
  g.state.cells[up].owner = 0;
  g.state.cells[left].troops = CONFIG.growth.base;
  g.state.cells[up].troops = CONFIG.growth.base;
  g.state.cells[target].owner = 1;
  g.state.cells[target].troops = 1;

  g.beginDrag(left);
  const entered = g.dragEnter(up);
  check(entered.added === true, '开关关闭后并入不校验途中相邻，第二源并入成功');
  const r = g.dragEnd(target);
  check(r.type === 'attacked', '非相邻双源对同一目标的夹击结算成功，type=attacked');
  check(g.state.cells[target].owner === 0, '夹击后目标格被我方占领');
  CONFIG.combo.joinRequiresAdjacency = true;
}

// ============================================================
console.log('\n11. 阶段守卫：capital / aiTurn / over 阶段入口返回对应 reason，phase 不被改变');
// ============================================================
{
  // capital 阶段：候选格可选中；非候选格 invalid 且文案含“候选”；beginDrag 给 capitalPhase。
  WB.Game.newGame(701);
  let r = WB.Game.tapCell(WB.Game.state.candidates[0]);
  check(r.type === 'capitalChosen', 'capital 阶段点候选格返回 capitalChosen');

  WB.Game.newGame(702);
  const st1 = WB.Game.state;
  const nonCand = st1.cells.find((c, i) => st1.candidates.indexOf(i) === -1).i;
  r = WB.Game.tapCell(nonCand);
  check(r.type === 'invalid' && /候选/.test(r.message || ''), 'capital 阶段点非候选格返回 invalid 且文案含“候选”');
  r = WB.Game.beginDrag(nonCand);
  check(r.type === 'ignored' && r.reason === 'capitalPhase', 'capital 阶段 beginDrag 返回 reason=capitalPhase');

  // over 阶段：beginDrag / dragEnter / dragEnd / endTurn / undo 全部 ignored，phase 保持 over。
  WB.Game.newGame(703);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  WB.Game.state.phase = 'over';
  const overResults = [
    WB.Game.beginDrag(0),
    WB.Game.dragEnter(0),
    WB.Game.dragEnd(0),
    WB.Game.endTurn(),
    WB.Game.undo()
  ];
  check(overResults.every(x => x.type === 'ignored'), 'over 阶段五个入口均返回 ignored');
  check(overResults.every(x => x.reason === 'gameOver'), 'over 阶段 reason 一致为 gameOver');
  check(WB.Game.state.phase === 'over', 'over 阶段调用入口后 phase 仍为 over');

  // aiTurn 阶段：交互三入口 + undo 被忽略；endTurn 是 AI 一轮收尾后的合法入口，予以放行。
  WB.Game.newGame(704);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  WB.Game.state.phase = 'aiTurn';
  const aiResults = [
    WB.Game.beginDrag(0),
    WB.Game.dragEnter(0),
    WB.Game.dragEnd(0),
    WB.Game.undo()
  ];
  check(aiResults.every(x => x.type === 'ignored'), 'aiTurn 阶段 beginDrag/dragEnter/dragEnd/undo 均返回 ignored');
  check(aiResults.every(x => x.reason === 'aiTurn'), 'aiTurn 阶段 reason 一致为 aiTurn');
  check(WB.Game.state.phase === 'aiTurn', 'aiTurn 阶段调用入口后 phase 仍为 aiTurn');
  const et = WB.Game.endTurn();
  check(et.ok === true, 'aiTurn 阶段 endTurn 作为 AI 收尾合法入口放行');
}

// ============================================================
console.log('\n12. 首点必有效（线上阻断事故回归项）：新开局首次点候选格必须落位，禁止回退通用回合文案');
// ============================================================
{
  const GENERIC = '现在不是你的回合';

  // 新开局直接打首点：候选格必须一次落位并进入 player，不经过拖拽态卡住。
  WB.Game.newGame(801);
  check(WB.Game.state.phase === 'capital', '新开局进入选首都阶段');
  check(WB.Game.state.candidates.length === 3, '开局给出三个候选首都');
  const first = WB.Game.state.candidates[0];
  const r0 = WB.Game.tapCell(first);
  check(r0.ok === true && r0.type === 'capitalChosen', '首点候选格返回 capitalChosen 且 ok=true');
  check(WB.Game.state.phase === 'player', '首点落位后进入 player 阶段');

  // 同一种子连开两局：候选首都一致，两局首点都必须有效。
  WB.Game.newGame(802);
  const candA = WB.Game.state.candidates.slice();
  WB.Game.newGame(802);
  const candB = WB.Game.state.candidates.slice();
  check(deepEqual(candA, candB), '同一种子两局候选首都一致');
  const rb = WB.Game.tapCell(candB[0]);
  check(rb.ok === true && WB.Game.state.phase === 'player', '复现局首点同样落位成功');

  // 阶段类拒绝不得套通用文案：capital / aiTurn / over 守卫返回的 message 都不是“现在不是你的回合”。
  WB.Game.newGame(803);
  const capRej = WB.Game.beginDrag(WB.Game.state.candidates[0]);
  check(capRej.reason === 'capitalPhase' && capRej.message !== GENERIC, 'capital 阶段拒绝带 capitalPhase 且无通用回合文案');

  WB.Game.newGame(804);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  WB.Game.state.phase = 'aiTurn';
  const aiRej = WB.Game.beginDrag(0);
  check(aiRej.reason === 'aiTurn' && aiRej.message !== GENERIC, 'aiTurn 阶段拒绝带 aiTurn 且无通用回合文案');

  WB.Game.state.phase = 'over';
  const overRej = WB.Game.beginDrag(0);
  check(overRej.reason === 'gameOver' && overRej.message !== GENERIC, 'over 阶段拒绝带 gameOver 且无通用回合文案');

  // capital 阶段非候选格：拒绝文案指向候选格，而不是通用回合文案。
  WB.Game.newGame(805);
  const stc = WB.Game.state;
  const nonCand = stc.cells.find((c, i) => stc.candidates.indexOf(i) === -1).i;
  const miss = WB.Game.tapCell(nonCand);
  check(miss.type === 'invalid' && /候选/.test(miss.message || '') && miss.message !== GENERIC, '首点点非候选格提示候选格，不用通用回合文案');
}

// ============================================================
console.log('\n13. 稀疏事件文案：槽位单次抑制 / 常规攻下不弹 / 硬编码中文扫描');
// ============================================================
{
  // 13.1 槽位每局单次抑制：同一势力同一槽第二次进攻不得再触发 S1。
  WB.Game.newGame(901);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  const toasts = [];
  const toastSpy = t => toasts.push(t);
  WB.bus.on('toast', toastSpy);

  const pair1 = findAttackPair(WB.Game);
  if (pair1) {
    WB.Game.beginDrag(pair1.source);
    const r1 = WB.Game.dragEnd(pair1.target);
    const notices1 = r1.copyNotices || [];
    check(notices1.some(x => x.slot === 'S1' && x.factionId === 0), '首攻触发 S1（玩家 id=0），通知文本：' +
      (notices1.find(x => x.slot === 'S1') ? notices1.find(x => x.slot === 'S1').text : '无'));

    const pair2 = findAttackPair(WB.Game);
    if (pair2) {
      WB.Game.beginDrag(pair2.source);
      const r2 = WB.Game.dragEnd(pair2.target);
      const notices2 = r2.copyNotices || [];
      check(!notices2.some(x => x.slot === 'S1' && x.factionId === 0), '同一势力 S1 每局只触发一次，第二击不再弹首攻');
    } else {
      check(false, '找到第二次进攻目标用于单次抑制断言');
    }
  } else {
    check(false, '找到首个进攻目标用于槽位断言');
  }

  // 去重/轮换状态纯内存：不进 state 快照，也不进存档操作序列，不影响种子复现。
  const snap = WB.Game.snapshot();
  check(!('_copyFired' in snap) && !('copyFired' in snap), 'state 快照不含槽位去重内存态');
  check(JSON.stringify(WB.Game.getOps()).indexOf('copyFired') === -1, '存档操作序列不含槽位去重内存态');

  // 13.2 常规攻下不弹：旧战报（占领成功/进攻未果）不得经 bus 上屏；表现层源码不再对 combat 调战报 toast。
  const battleReports = ['占领成功', '进攻未果'];
  check(!toasts.some(t => battleReports.indexOf(t) !== -1), '常规攻下旧战报不进 bus toast（翻色/数字/脉冲走 render）');
  const inputSrc = fs.readFileSync(path.join(root, 'js', 'input.js'), 'utf8');
  check(/if \(!res\.combat && res\.message/.test(inputSrc), 'input.js 抬手处理只在非战斗结果上走消息 toast，combat 结果不弹战报');
  check(!/combatText\(res\.combat\)/.test(inputSrc), 'input.js 不再调用 combatText 战报上屏');

  // 13.3 硬编码中文扫描：叙事文案只允许落在 CONFIG.copy；其余业务文件不得出现叙事槽关键词或 {name}/{n} 占位符。
  // CHROME_ALLOWLIST：既有的界面开关/反馈文案（非叙事填位），改动前需先把对应文案收进配置。
  const jsDir = path.join(root, 'js');
  const narrativeRe = /首城|危局|待定|填位/;
  const chromeAllowlist = new Set([
    '<div class="switch-label">合击给 AI 使用',
    '滑过相邻己方格可合击，或拖到相邻敌格进攻',
    '再点相邻敌格进攻，或滑过另一己方格合击',
    '按住己方格起手；滑到相邻己方格可合击，拖到相邻敌格进攻。',
    '滑到相邻己方格可<strong>合击</strong>，或拖到相邻敌格进攻。',
    '拖到相邻敌格<strong>合击进攻</strong>；抬手到空白处取消选择。'
  ]);
  const violations = [];
  for (const f of fs.readdirSync(jsDir).filter(x => x.endsWith('.js'))) {
    if (f === 'config.js') continue;
    const code = stripComments(fs.readFileSync(path.join(jsDir, f), 'utf8'));
    const lits = code.match(/'[^']*'|"[^"]*"/g) || [];
    for (const lit of lits) {
      const inner = lit.slice(1, -1);
      if (/[一-龥]/.test(inner) && narrativeRe.test(inner)) violations.push(f + '：' + inner);
      if (/[一-龥]/.test(inner) && /破防|合击/.test(inner) && !chromeAllowlist.has(inner)) {
        violations.push(f + '（叙事关键词散落在薄壳外）：' + inner);
      }
      // 占位符只能出现在薄壳；game.js 薄壳替换用的 '{name}'/'{n}' 裸字面量除外。
      if (/\{(name|n)\}/.test(inner) && inner !== '{name}' && inner !== '{n}') {
        violations.push(f + '（占位符散落在薄壳外）：' + inner);
      }
    }
  }
  check(violations.length === 0, '除 config.copy 薄壳外无叙事硬编码中文串/占位符' + (violations.length ? '：' + violations.join('；') : ''));

  // 占位符白名单：copy 模板里除 {name}/{n} 外不得出现其它 {x}。
  const slots = CONFIG.copy.slots;
  const badPlaceholder = [];
  const slotIds = Object.keys(slots);
  for (const slot of slotIds) {
    for (const fid of Object.keys(slots[slot])) {
      const tpl = slots[slot][fid];
      const phs = (tpl.match(/\{[a-zA-Z]+\}/g) || []).map(p => p.slice(1, -1));
      if (phs.some(p => p !== 'name' && p !== 'n')) badPlaceholder.push(slot + '/' + fid + '：' + tpl);
    }
  }
  check(badPlaceholder.length === 0, 'copy 模板占位符仅限 {name}/{n}' + (badPlaceholder.length ? '：' + badPlaceholder.join('；') : ''));

  // 16 槽齐全：4 槽 × 势力 id 0..3。
  const slotsOk = slotIds.length === 4 && slotIds.every(s => {
    const ids = Object.keys(slots[s]).map(Number).sort((a, b) => a - b);
    return ids.length === 4 && ids[0] === 0 && ids[3] === 3;
  });
  check(slotsOk, '16 条文案槽位齐全（S1/S2/S3/S4 × 势力 0..3）');

  WB.bus.off('toast', toastSpy);
}

// ============================================================
console.log('\n14. 出兵规则回归：1 兵格永不可出兵，attack_total<1 不进结算');
// ============================================================
{
  // 规则层资格与胜判前置条件。
  check(WB.Rules.canSourceAttack(1, CONFIG) === false, '规则层：1 兵格 canSourceAttack=false，永不可出兵');
  check(WB.Rules.canSourceAttack(2, CONFIG) === true, '规则层：2 兵格 canSourceAttack=true');
  check(WB.Rules.resolveAttack(0, 0, CONFIG).win === false, '规则层：attack_total=0、守军 0 不得判胜');
  check(WB.Rules.resolveAttack(0, 3, CONFIG).win === false, '规则层：attack_total=0、守军 3 不得判胜');

  // 14.1 1 兵格点选起手被拒（tap 兜底路径与拖拽路径同口径）。
  WB.Game.newGame(911);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  const st1 = WB.Game.state;
  const weak = st1.cells.find(c => c.owner === 0);
  weak.troops = 1;
  const weakTarget = WB.Rules.neighbors(weak.i, CONFIG).map(i => st1.cells[i]).find(c => c.owner === -1);
  const expectLow = CONFIG.copy.hintTroopsLow.replace('{n}', String(CONFIG.attack.minAttackTroops));
  const tapRej = WB.Game.tapCell(weak.i);
  check(tapRej.type === 'invalid' && tapRej.message === expectLow, '1 兵格 tapCell 拒绝提示走 CONFIG.copy：「' + expectLow + '」');
  const dragRej = WB.Game.beginDrag(weak.i);
  check(dragRej.type === 'invalid' && dragRej.ok === false && dragRej.message === expectLow, '1 兵格 beginDrag 同口径拒绝，提示一致');

  // 14.2 0 兵进攻 0 守军不得占领：源格/目标格一格不动。
  const targetBefore = { troops: weakTarget.troops, owner: weakTarget.owner };
  WB.Game.tapCell(weakTarget.i);
  check(st1.cells[weakTarget.i].owner === targetBefore.owner &&
    st1.cells[weakTarget.i].troops === targetBefore.troops, 'attack_total=0 打中立空格：目标格 owner/兵数不变，未被占领');
  check(st1.cells[weak.i].troops === 1, '被拒进攻后源格兵力不动（仍为 1）');

  // 14.3 ≥2 兵正常扩张：attack=floor(2/2)=1，进驻 max(1, 1-0)=1，公式对账。
  WB.Game.newGame(912);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  const st2 = WB.Game.state;
  const src2 = st2.cells.find(c => c.owner === 0 && c.troops === 2);
  const tgt2 = WB.Rules.neighbors(src2.i, CONFIG).map(i => st2.cells[i]).find(c => c.owner === -1);
  const srcBefore2 = src2.troops;
  WB.Game.tapCell(src2.i);
  const r2 = WB.Game.tapCell(tgt2.i);
  check(r2.combat !== null && r2.combat.attackTotal === 1, '2 兵出兵 attack_total=floor(2/2)=1');
  check(r2.combat.won === true && r2.combat.garrison === 1, '胜判成立，进驻 max(1, 1-0)=1');
  check(st2.cells[tgt2.i].owner === 0 && st2.cells[tgt2.i].troops === 1, '目标格被占领并留 1 兵驻守');
  check(st2.cells[src2.i].troops === srcBefore2 - 1, '源格实交 1 兵（2→1），不存在 0 兵生 1 兵');

  // 14.4 不变量：单次出手新增格数不得超过出兵源数（单源出手最多占 1 格）。
  WB.Game.newGame(913);
  WB.Game.startWithCapital(WB.Game.state.candidates[0]);
  const st3 = WB.Game.state;
  const countOwn = () => st3.cells.filter(c => c.owner === 0).length;
  const before3 = countOwn();
  const pair3 = findAttackPair(WB.Game);
  if (pair3) {
    WB.Game.beginDrag(pair3.source);
    WB.Game.dragEnd(pair3.target);
    const gained = countOwn() - before3;
    check(gained <= 1, '单次出手新增格数 ' + gained + ' ≤ 出兵源数（单源最多占 1 格）');
  } else {
    check(false, '找到一次可出手进攻用于新增格数不变量断言');
  }
}

// ============================================================
console.log('\n15. 调兵（契约 §4.10）：守恒 / 封顶溢出 / 源清零仍属我 / 每回合一次 / 不进胜判 / 入存档序列');
// ============================================================
{
  // 15.1 合法调兵：两格总数守恒，目标封顶 growth.cap，溢出退回源格。
  const g = bootGame(601);
  const own = pickOwn(g);
  let from = -1, to = -1;
  for (const s of own) {
    for (const nb of WB.Rules.neighbors(s, CONFIG)) {
      if (g.state.cells[nb].owner === 0 && nb !== s) { from = s; to = nb; break; }
    }
    if (from >= 0) break;
  }
  check(from >= 0, '找到一对相邻己方格用于调兵断言');
  if (from >= 0) {
    const src = g.state.cells[from];
    const dst = g.state.cells[to];
    const total = src.troops + dst.troops;
    const cap = CONFIG.growth.cap;
    const res = g.moveTroop(from, to);
    check(res.ok === true && res.type === 'moved', '合法调兵返回 moved');
    check(src.troops + dst.troops === total, '两格总数守恒：调前=' + total + '，调后=' + (src.troops + dst.troops));
    const expectDst = Math.min(cap, total);
    const expectSrc = total - expectDst;
    check(dst.troops === expectDst && src.troops === expectSrc,
      '目标封顶 ' + cap + '、溢出退回源格：dst=' + dst.troops + '，src=' + src.troops);
    check(src.owner === 0 && dst.owner === 0, '调兵后两格归属不变，仍归我方');
    check(res.combat === undefined, '调兵不进入 resolveAttack 胜判链路（返回体无 combat）');

    // 同回合第二次调兵被拒。
    const again = g.moveTroop(from, to);
    check(again.ok === false && again.reason === 'oncePerTurn', '同回合第二次调兵被拒（oncePerTurn）');

    // 调兵 op 进入存档序列，供重放覆盖。
    const ops = g.getOps();
    check(ops.some(o => o.type === 'moveTroop' && o.from === from && o.to === to),
      '调兵已记入存档序列（moveTroop op）');
  }

  // 15.2 源格清零后仍归我方：total ≤ cap 时源格被抽空为 0，owner 不变。
  const g2 = bootGame(602);
  const own2 = pickOwn(g2);
  let f2 = -1, t2 = -1;
  for (const s of own2) {
    for (const nb of WB.Rules.neighbors(s, CONFIG)) {
      if (g2.state.cells[nb].owner === 0 && nb !== s) { f2 = s; t2 = nb; break; }
    }
    if (f2 >= 0) break;
  }
  if (f2 >= 0) {
    g2.state.cells[f2].troops = 3;
    g2.state.cells[t2].troops = 7; // total=10=cap，源格清空、目标满编
    const res2 = g2.moveTroop(f2, t2);
    check(res2.ok === true && g2.state.cells[f2].troops === 0 && g2.state.cells[f2].owner === 0,
      '源格清零后兵力=0 但仍归我方（不被系统回收归属）');
    const srcZeroReject = g2.beginDrag(f2);
    check(srcZeroReject.ok === false, '归零源格本回合不可再作为出兵源（复用出兵下限校验，不另设计数器）');
  } else {
    check(false, '找到一对相邻己方格用于源格清零断言');
  }

  // 15.3 总兵力 >cap：目标封顶 10，超出部分退回源格，两格总数守恒、不蒸发。
  const gO = bootGame(604);
  const ownO = pickOwn(gO);
  let fo = -1, tO = -1;
  for (const s of ownO) {
    for (const nb of WB.Rules.neighbors(s, CONFIG)) {
      if (gO.state.cells[nb].owner === 0 && nb !== s) { fo = s; tO = nb; break; }
    }
    if (fo >= 0) break;
  }
  if (fo >= 0) {
    gO.state.cells[fo].troops = 8;
    gO.state.cells[tO].troops = 8; // total=16>10
    const resO = gO.moveTroop(fo, tO);
    check(resO.ok === true, '溢出场景调兵成功');
    check(gO.state.cells[tO].troops === CONFIG.growth.cap && gO.state.cells[fo].troops === 6,
      '溢出不蒸发：目标满编 10，源格退回 6（8+8=16=10+6）');
    check(gO.state.cells[fo].troops + gO.state.cells[tO].troops === 16, '溢出场景两格总数仍为 16，守恒');
  } else {
    check(false, '找到一对相邻己方格用于溢出断言');
  }

  // 15.4 目标为敌方格：拒绝调兵。
  const g3 = bootGame(603);
  const enemy = g3.state.cells.find(c => c.owner !== 0 && c.owner !== -1);
  const own3 = pickOwn(g3)[0];
  if (enemy && own3 !== undefined) {
    const bad = g3.moveTroop(own3, enemy.i);
    check(bad.ok === false && bad.reason === 'notOwn', '目标敌方格拒绝调兵（notOwn）');
  } else {
    check(false, '找到一个敌方格用于越权调兵拒绝断言');
  }

  // 15.5 合击流程（beginDrag → dragEnd）的操作序列不含 moveTroop：合击模式下调兵入口不可达。
  const gA = bootGame(605);
  const ownA = pickOwn(gA);
  let attackA = null;
  for (const s of ownA) {
    for (const nb of WB.Rules.neighbors(s, CONFIG)) {
      if (gA.state.cells[nb].owner !== 0) { attackA = { s, target: nb }; break; }
    }
    if (attackA) break;
  }
  if (attackA) {
    gA.beginDrag(attackA.s);
    gA.dragEnd(attackA.target);
    const attackOps = gA.getOps();
    check(!attackOps.some(o => o.type === 'moveTroop'), '合击流程操作序列不含 moveTroop（调兵入口不可达）');
  } else {
    check(false, '找到一对相邻己→敌格用于合击流程断言');
  }
}

// ============================================================
// 16. 版本号三处一致：VERSION 文件 == index.html 11 处 ?v= 去重值 == CONFIG.version（页面显示值来源）。
{
  const versionFile = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const vMatches = html.match(/\?v=[^"&]*/g) || [];
  const vValues = [...new Set(vMatches.map((s) => s.slice(3)))];
  check(vMatches.length === 11, 'index.html 脚本 ?v= 共 11 处，实际 ' + vMatches.length);
  check(vValues.length === 1 && vValues[0] === versionFile,
    'index.html ?v= 去重值=' + (vValues[0] || '无') + ' 与 VERSION=' + versionFile + ' 一致');
  check(CONFIG.version === versionFile,
    'CONFIG.version=' + CONFIG.version + ' 与 VERSION=' + versionFile + ' 一致（页面版本小字取此值）');
  const uiSrc = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');
  check(uiSrc.includes('app-version') && uiSrc.includes('CONFIG.version'), '设置面板版本小字由 CONFIG.version 注入');
}

// ============================================================
console.log('\n========== 自检结果：' + pass + ' 通过，' + fail + ' 失败 ==========');
if (fail > 0) {
  console.error('失败条目：');
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
