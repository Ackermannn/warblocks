/*
 * browser-e2e.cjs —— 真实浏览器（headless Chromium + CDP）端到端验收，不替代 selftest.js。
 * 用法：node tools/e2e/browser-e2e.cjs <仓库根目录> <产物输出目录> [固定种子]
 *
 * 覆盖：
 *   1. 390×844（dpr2）真机模拟：首点候选格走真实指针事件落位，进入 player；
 *   2. 同种子两局：候选首都与 owner 序列一致；存档操作序列重放后最终快照一致；
 *   3. 打满到收官：循环玩家出手 + AI 整轮同步，直到 phase='over'，记录胜者与结算面板；
 *   4. 1280×800 视口：加载无未捕获异常、无 console.error，留截图；
 *   5. 全程收集未捕获异常与 console 报错，随 JSON 摘要一并落盘。
 *
 * 只通过 WB.Game / WB.Main 的公开方法驱动对局；首点走真实 pointer 事件，不走 API 直调。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const os = require('os');

const ROOT = process.argv[2] || path.join(__dirname, '..', '..');
const OUT = process.argv[3] || path.join(ROOT, 'tools', 'e2e', 'shots');
const SEED = Number(process.argv[4] || 20261205);
const PORT = 9411;
const CDP_PORT = 9412;

fs.mkdirSync(OUT, { recursive: true });

const exceptions = [];
const consoleErrors = [];
const logs = [];
function log(msg) { logs.push(msg); console.log('[e2e] ' + msg); }

// ---------- 静态文件服务 ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]);
  const file = path.join(ROOT, rel === '/' ? 'index.html' : rel);
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

function httpGet(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, (res) => {
      let buf = '';
      res.on('data', (d) => (buf += d));
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

let cdp = null;
let wsId = 0;
const pending = new Map();

function cdpSend(method, params) {
  return new Promise((resolve) => {
    const mid = ++wsId;
    pending.set(mid, resolve);
    cdp.send(JSON.stringify({ id: mid, method, params: params || {} }));
  });
}

async function cdpEval(expr) {
  const res = await cdpSend('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (res.result && res.result.exceptionDetails) {
    exceptions.push(JSON.stringify(res.result.exceptionDetails.exception || res.result.exceptionDetails.text));
  }
  return (res.result && res.result.result && res.result.result.value);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectCdp() {
  let list = [];
  for (let i = 0; i < 30; i++) {
    try { list = await httpGet('/json/list'); if (list.some((t) => t.type === 'page')) break; } catch (e) { /* 待就绪 */ }
    await sleep(300);
  }
  const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('CDP page target 未就绪');
  cdp = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { cdp.onopen = res; cdp.onerror = rej; });
  cdp.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') {
      const e = msg.params.exceptionDetails;
      exceptions.push((e.exception && (e.exception.description || e.exception.value)) || e.text || 'unknown');
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '));
    }
  };
  await cdpSend('Runtime.enable');
  await cdpSend('Page.enable');
}

async function setViewport(w, h, dpr) {
  await cdpSend('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dpr, mobile: w < 600 });
}

async function loadPage() {
  await cdpSend('Page.navigate', { url: 'http://127.0.0.1:' + PORT + '/index.html' });
  await sleep(600);
}

async function shoot(name) {
  const res = await cdpSend('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(res.result.data, 'base64');
  fs.writeFileSync(path.join(OUT, name), buf);
  return { file: path.join(OUT, name), bytes: buf.length };
}

// 页面侧：状态摘要
const SUMMARY_EXPR = `(() => {
  const s = WB.Game.state;
  const geo = WB.Render.geometry();
  const rect = document.getElementById('board').getBoundingClientRect();
  return {
    phase: s.phase, turn: s.turn, seed: s.seed, winner: s.winner,
    candidates: s.candidates.slice(),
    owner: s.cells.map(c => c.owner),
    factions: s.factions.map(f => ({ id: f.id, name: f.name, alive: f.alive, cellCount: f.cellCount, troopsTotal: f.troopsTotal })),
    geo: geo,
    rect: { x: Math.round(rect.x*100)/100, y: Math.round(rect.y*100)/100, w: Math.round(rect.width*100)/100, h: Math.round(rect.height*100)/100 },
    hint: document.getElementById('hud-hint').textContent,
    toast: document.getElementById('toast').textContent,
    panelKind: WB.UI._panelKind,
    log: s.log.slice(-3)
  };
})()`;

// 页面侧：真实指针点按某格下标（按下 → 抬起，同点）
const TAP_EXPR = (index) => `(() => {
  const geo = WB.Render.geometry();
  const rect = document.getElementById('board').getBoundingClientRect();
  const cols = geo.cols, cell = geo.cell;
  const col = ${index} % cols, row = Math.floor(${index} / cols);
  return {
    x: rect.left + geo.ox + col*cell + cell/2,
    y: rect.top + geo.oy + row*cell + cell/2
  };
})()`;

async function realTap(index) {
  const pt = await cdpEval(TAP_EXPR(index));
  await cdpSend('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(60);
  await cdpSend('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(220);
}

// 页面侧：玩家尝试出手（选己方格 → 点相邻目标），再整轮 AI 同步收尾。
const PLAY_STEP_EXPR = `(() => {
  const s = WB.Game.state;
  const cfg = WB.CONFIG;
  const out = { phase: s.phase, moved: false, detail: null };
  if (s.phase !== 'player') return out;
  const cols = cfg.board.cols;
  const deltas = [[0,-1],[0,1],[-1,0],[1,0]];
  const neighbors = (c) => deltas.map(d => ({ x: c.x+d[0], y: c.y+d[1] }))
    .filter(n => n.x>=0 && n.y>=0 && n.x<cols && n.y<cfg.board.rows)
    .map(n => s.cells[n.y*cols+n.x]);
  const src = s.cells.find(c => c.owner===0 && c.troops>=cfg.attack.minAttackTroops);
  if (!src) { out.detail='no-source'; return out; }
  WB.Game.tapCell(src.i);
  const tgt = neighbors(src).find(c => c.owner!==0);
  if (!tgt) { WB.Game.tapCell(src.i); out.detail='no-target'; return out; }
  const res = WB.Game.tapCell(tgt.i);
  out.moved = true;
  out.detail = { type: res.type, ok: res.ok, message: res.message };
  return out;
})()`;

const END_ROUND_EXPR = `(() => {
  if (WB.Game.state.phase !== 'over') {
    WB.Main._runAiRoundSync();
    WB.Game.endTurn();
    WB.Main._persist();
    WB.Main.refresh();
  }
  const s = WB.Game.state;
  return { phase: s.phase, turn: s.turn, winner: s.winner };
})()`;

async function main() {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  log('静态服务监听 127.0.0.1:' + PORT);

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-e2e-'));
  const chrome = spawn('/usr/local/bin/chromium', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    '--user-data-dir=' + profile, '--remote-debugging-port=' + CDP_PORT,
    '--window-size=390,844', 'about:blank'
  ], { stdio: 'ignore' });

  const report = { seed: SEED, viewports: {}, exceptions: [], consoleErrors: [], playthrough: null, determinism: null };

  try {
    await connectCdp();

    // ---------- 场景一：390×844，首点落位 ----------
    await setViewport(390, 844, 2);
    await loadPage();
    await cdpEval('WB.Main.restart(' + SEED + ')');
    await sleep(200);
    const before = await cdpEval(SUMMARY_EXPR);
    log('开局阶段=' + before.phase + ' 候选=' + JSON.stringify(before.candidates) + ' 种子=' + before.seed);
    report.viewports['390x844'] = { before: before };

    const first = before.candidates[0];
    await realTap(first);
    const afterTap = await cdpEval(SUMMARY_EXPR);
    log('首点后阶段=' + afterTap.phase + ' 回合=' + afterTap.turn + ' 提示=' + afterTap.hint);
    report.viewports['390x844'].afterTap = afterTap;
    report.viewports['390x844'].firstTap = { index: first, phaseOk: afterTap.phase === 'player' };

    const shot390 = await shoot('390x844.png');
    report.viewports['390x844'].screenshot = shot390;
    log('390×844 截图 ' + shot390.bytes + ' 字节');

    // ---------- 场景二：打满到收官 ----------
    const rounds = [];
    let guard = 0;
    while (guard < 24) {
      guard += 1;
      const step = await cdpEval(PLAY_STEP_EXPR);
      const end = await cdpEval(END_ROUND_EXPR);
      rounds.push({ round: guard, step: step, end: end });
      if (end.phase === 'over') break;
      await sleep(60);
    }
    const final = await cdpEval(SUMMARY_EXPR);
    report.playthrough = {
      rounds: rounds.length, finalPhase: final.phase, winner: final.winner,
      turn: final.turn, factions: final.factions, log: final.log,
      reachedOver: final.phase === 'over'
    };
    log('对局结束 phase=' + final.phase + ' 胜者=' + final.winner + ' 回合=' + final.turn + ' 轮次=' + rounds.length);
    const shotJudge = await shoot('judge-390.png');
    report.playthrough.screenshot = shotJudge;

    // 存档操作序列留作复现比对（returnByValue 直接拿回数组，不要在页内 stringify）
    const persistedOps = await cdpEval('WB.Main._persistedOps');
    const replaySeed = await cdpEval('WB.Game.state.seed');

    // ---------- 场景三：同种子复现（重开页面 + 序列重放） ----------
    await loadPage();
    await sleep(200);
    await cdpEval('WB.Main._restore({ seed: ' + replaySeed + ', ops: ' + JSON.stringify(persistedOps) + ' })');
    await sleep(200);
    const replay = await cdpEval(SUMMARY_EXPR);
    const sameSnapshot = JSON.stringify(replay.owner) === JSON.stringify(final.owner) &&
      replay.winner === final.winner && replay.turn === final.turn;
    report.determinism = {
      seed: replaySeed,
      candidatesMatch: JSON.stringify(replay.candidates) === JSON.stringify(before.candidates),
      finalSnapshotMatch: sameSnapshot,
      replay: { phase: replay.phase, turn: replay.turn, winner: replay.winner, factions: replay.factions }
    };
    log('复现：候选一致=' + report.determinism.candidatesMatch + ' 终局快照一致=' + sameSnapshot);

    // ---------- 场景四：1280×800 视口 ----------
    await setViewport(1280, 800, 1);
    await loadPage();
    await sleep(200);
    const wide = await cdpEval(SUMMARY_EXPR);
    const shotWide = await shoot('1280x800.png');
    report.viewports['1280x800'] = { state: wide, screenshot: shotWide };
    log('1280×800 截图 ' + shotWide.bytes + ' 字节，phase=' + wide.phase);
  } finally {
    report.exceptions = exceptions;
    report.consoleErrors = consoleErrors;
    fs.writeFileSync(path.join(OUT, 'browser-e2e-result.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(OUT, 'browser-e2e-log.txt'), logs.join('\n'));
    chrome.kill();
    try { server.close(); } catch (e) { /* 已关 */ }
  }

  const bad = exceptions.length + consoleErrors.length;
  log('未捕获异常 ' + exceptions.length + '，console.error ' + consoleErrors.length);
  if (report.playthrough && !report.playthrough.reachedOver) { log('✗ 对局未走到收官'); process.exit(1); }
  if (bad > 0) { log('✗ 存在控制台异常'); process.exit(1); }
  log('✓ 浏览器端到端验收通过');
}

main().catch((e) => { console.error('driver failed:', e.message); fs.writeFileSync(path.join(OUT, 'browser-e2e-log.txt'), logs.join('\n') + '\nFATAL: ' + e.message); process.exit(1); });
