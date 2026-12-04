/*
 * probe.cjs —— 验收侧 CDP 探针（不替代 tools/selftest.js）。
 * 用法：node probe.cjs <file://url> <port> <width> <height>
 * 拉起 headless chromium，连 DevTools Protocol，读取运行时布局指标与未捕获异常，
 * 以一行 JSON 打到 stdout；非零退出表示探针自身失败，不代表页面失败。
 *
 * 只做只读探测：不修改页面状态，不调用任何游戏 API。
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const url = process.argv[2];
const port = Number(process.argv[3] || 9340);
const width = Number(process.argv[4] || 390);
const height = Number(process.argv[5] || 844);

if (!url) {
  console.error('usage: node probe.cjs <url> <port> <width> <height>');
  process.exit(2);
}

const CHROMIUM = process.env.CHROMIUM_BIN || '/usr/local/bin/chromium';

function getJson(p) {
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
  const board = document.getElementById('board');
  const r = board ? board.getBoundingClientRect() : null;
  const cols = 10, rows = 13;
  const cellW = r ? r.width / cols : 0;
  const cellH = r ? r.height / rows : 0;
  const text = (id) => { const el = document.getElementById(id); return el ? el.textContent : null; };
  return JSON.stringify({
    viewport: { w: window.innerWidth, h: window.innerHeight },
    doc: { scrollW: de.scrollWidth, clientW: de.clientWidth, scrollH: de.scrollHeight, clientH: de.clientHeight },
    body: { scrollW: document.body.scrollWidth, clientW: document.body.clientWidth, scrollH: document.body.scrollHeight, clientH: document.body.clientHeight },
    app: { w: app && app.clientWidth, h: app && app.clientHeight },
    stage: { w: stage && stage.clientWidth, h: stage && stage.clientHeight },
    board: { w: r ? Math.round(r.width * 100) / 100 : null, h: r ? Math.round(r.height * 100) / 100 : null,
             cellW: Math.round(cellW * 100) / 100, cellH: Math.round(cellH * 100) / 100,
             squareDelta: Math.round(Math.abs(cellW - cellH) * 100) / 100 },
    hud: { turn: text('hud-turn'), mine: text('hud-mine'), hint: text('hud-hint') },
    wbLoaded: typeof WB !== 'undefined',
    gameStateNull: typeof WB !== 'undefined' && WB.Game ? WB.Game.state === null : null
  });
})()`;

async function waitForBrowser(tries) {
  for (let i = 0; i < tries; i++) {
    try { return await getJson('/json/version'); } catch (e) { await new Promise((r) => setTimeout(r, 300)); }
  }
  throw new Error('CDP 端口未就绪');
}

async function main() {
  const args = [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=' + port,
    '--window-size=' + width + ',' + height,
    '--virtual-time-budget=2500',
    url
  ];
  const child = spawn(CHROMIUM, args, { stdio: 'ignore' });

  const exceptions = [];
  const consoleErrors = [];
  let ws = null;

  try {
    await waitForBrowser(25);
    const targets = await getJson('/json');
    const page = targets.find((t) => t.type === 'page' && t.url.indexOf('index.html') !== -1) || targets.find((t) => t.type === 'page');
    if (!page) throw new Error('未找到 page target');

    ws = new WebSocket(page.webSocketDebuggerUrl);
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
    await new Promise((r) => setTimeout(r, 600));
    const res = await send('Runtime.evaluate', { expression: EXPR, returnByValue: true });
    const metrics = JSON.parse(res.result.result.value || '{}');

    const out = {
      viewport: { width, height },
      metrics,
      exceptions,
      consoleErrors
    };
    console.log(JSON.stringify(out));
  } finally {
    if (ws) { try { ws.close(); } catch (e) {} }
    child.kill('SIGTERM');
  }
}

main().catch((e) => { console.error('probe failed:', e.message); process.exit(1); });
