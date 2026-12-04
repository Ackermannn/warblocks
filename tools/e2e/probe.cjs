/*
 * probe.cjs —— 验收侧 CDP 探针（不替代 tools/selftest.js）。
 * 用法：node probe.cjs <port>
 * 浏览器由 smoke.sh 以 detach 方式拉起并就绪后，本脚本连 /json/list 找到 page，
 * 直连其 WebSocket，读取运行时布局指标与未捕获异常，以一行 JSON 打到 stdout。
 * 只做只读探测：不修改页面状态，不调用任何游戏 API。
 */
'use strict';

const http = require('http');

const port = Number(process.argv[2] || 9340);
// 可选第 3/4 参数：目标 CSS 视口宽高；传了就用设备模拟覆盖，绕开 headless 窗口最小宽度。
const width = Number(process.argv[3] || 0);
const height = Number(process.argv[4] || 0);

function httpGet(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let buf = '';
      res.on('data', (d) => (buf += d));
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

const EXPR = `(() => {
  const de = document.documentElement;
  const app = document.getElementById('app');
  const stage = document.getElementById('stage');
  const boardEl = document.getElementById('board');
  const r = boardEl ? boardEl.getBoundingClientRect() : null;
  const geo = (typeof WB !== 'undefined' && WB.Render && WB.Render.geometry) ? WB.Render.geometry() : null;
  const text = (id) => { const el = document.getElementById(id); return el ? el.textContent : null; };
  const board = geo ? {
    cell: geo.cell,
    boardW: geo.cell * geo.cols,
    boardH: geo.cell * geo.rows,
    fitsX: geo.ox + geo.cell * geo.cols <= geo.w,
    fitsY: geo.oy + geo.cell * geo.rows <= geo.h,
    canvasW: r ? Math.round(r.width * 100) / 100 : null,
    canvasH: r ? Math.round(r.height * 100) / 100 : null
  } : null;
  return JSON.stringify({
    viewport: { w: window.innerWidth, h: window.innerHeight },
    doc: { scrollW: de.scrollWidth, clientW: de.clientWidth, scrollH: de.scrollHeight, clientH: de.clientHeight },
    body: { scrollW: document.body.scrollWidth, clientW: document.body.clientWidth, scrollH: document.body.scrollHeight, clientH: document.body.clientHeight },
    app: { w: app && app.clientWidth, h: app && app.clientHeight },
    stage: { w: stage && stage.clientWidth, h: stage && stage.clientHeight },
    board: board,
    geo: geo,
    hud: { turn: text('hud-turn'), mine: text('hud-mine'), hint: text('hud-hint') },
    wbLoaded: typeof WB !== 'undefined',
    gameStateNull: typeof WB !== 'undefined' && WB.Game ? WB.Game.state === null : null,
    state: (typeof WB !== 'undefined' && WB.Game && WB.Game.state) ? (function (s) {
      return {
        phase: s.phase, turn: s.turn, seed: s.seed, winner: s.winner,
        cells: s.cells ? s.cells.length : 0,
        factions: s.factions ? s.factions.map(f => ({ id: f.id, name: f.name, alive: f.alive, cellCount: f.cellCount, troopsTotal: f.troopsTotal })) : null,
        candidates: s.candidates || null,
        threats: s.threats || null,
        selection: s.selection || null
      };
    })(WB.Game.state) : null
  });
})()`;

async function main() {
  const list = await httpGet('/json/list');
  const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('list 中无 page target');

  const exceptions = [];
  const consoleErrors = [];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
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
  const send = (method, params) => new Promise((resolve) => {
    const mid = ++id;
    pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
  });

  await send('Runtime.enable');
  if (width && height) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
  }
  await new Promise((r) => setTimeout(r, 500));
  const res = await send('Runtime.evaluate', { expression: EXPR, returnByValue: true });
  // 兼容两种返回层级：标准 result.result.value，个别构建挂在 result.value；任一取到即用。
  const raw = (res.result && res.result.result && res.result.result.value) || (res.result && res.result.value) || null;
  let metrics = {};
  if (raw) { try { metrics = JSON.parse(raw); } catch (e) { metrics = { parseError: e.message, raw: String(raw) }; } }
  console.log(JSON.stringify({ metrics, exceptions, consoleErrors }));
  ws.close();
}

main().catch((e) => { console.error('probe failed:', e.message); process.exit(1); });
