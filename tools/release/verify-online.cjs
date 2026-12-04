/*
 * verify-online.cjs —— 线上发布验收（只读，不改页面状态）。
 * 用法：node tools/release/verify-online.cjs <线上地址> <截图输出路径>
 * 动作：无头 chromium 390×844 加载线上页面；CDP 抓取未捕获异常与 console.error；
 *       记录视口/棋盘/文档溢出指标；截一张竖屏 PNG；stdout 打一行 JSON 摘要。
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const URL = process.argv[2];
const SHOT = process.argv[3];
if (!URL || !SHOT) { console.error('usage: node verify-online.cjs <url> <shot.png>'); process.exit(1); }

const PORT = 9341;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpGet(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
      let buf = '';
      res.on('data', (d) => (buf += d));
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

const EXPR = `(() => {
  const de = document.documentElement;
  const board = document.getElementById('board');
  const app = document.getElementById('app');
  const r = board ? board.getBoundingClientRect() : null;
  const hud = (id) => { const el = document.getElementById(id); return el ? el.textContent : null; };
  return JSON.stringify({
    title: document.title,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    keywordFound: document.documentElement.innerHTML.includes('填色战争'),
    wbLoaded: typeof WB !== 'undefined',
    hudTurn: hud('hud-turn'),
    doc: { scrollW: de.scrollWidth, clientW: de.clientWidth,
           scrollH: de.scrollHeight, clientH: de.clientHeight },
    app: { w: app ? app.clientWidth : null, h: app ? app.clientHeight : null },
    board: r ? { w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100,
                 right: Math.round(r.right * 100) / 100 } : null
  });
})()`;

async function evalMetrics(send) {
  const res = await send('Runtime.evaluate', { expression: EXPR, returnByValue: true });
  const raw = res.result && res.result.result ? res.result.result.value : '{}';
  return JSON.parse(raw || '{}');
}

async function main() {
  let chrome = null, userDir = null, ws = null;
  try {
    userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-chrome-'));
    const chromeLog = path.join(userDir, 'chrome.log');
    chrome = spawn('/usr/local/bin/chromium', [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars',
      `--remote-debugging-port=${PORT}`, `--user-data-dir=${userDir}`,
      '--window-size=390,844', '--force-device-scale-factor=1', 'about:blank'
    ], { stdio: ['ignore', fs.openSync(chromeLog, 'a'), fs.openSync(chromeLog, 'a')] });

    let page;
    for (let i = 0; i < 40; i++) {
      try {
        const list = await httpGet('/json/list');
        page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) break;
      } catch { /* 还没起来 */ }
      await sleep(500);
    }
    if (!page) {
      const tail = fs.existsSync(chromeLog) ? fs.readFileSync(chromeLog, 'utf8').split('\n').slice(-15).join('\n') : '';
      throw new Error('未找到 page 调试目标；chrome 日志尾部：\n' + tail);
    }

    const exceptions = [];
    const consoleErrors = [];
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
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true
    });

    await send('Page.navigate', { url: URL });

    // 就绪判定：棋盘已撑开且 HUD 回合文案已填充；轮询上限 12s，避免截到首帧空白
    let metrics = {};
    let ready = false;
    for (let i = 0; i < 24; i++) {
      await sleep(500);
      metrics = await evalMetrics(send);
      if (metrics.board && metrics.board.w >= 300 && metrics.hudTurn) { ready = true; break; }
    }

    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(SHOT), { recursive: true });
    fs.writeFileSync(SHOT, Buffer.from(shot.result.data, 'base64'));

    const summary = {
      url: URL,
      ready,
      title: metrics.title,
      viewport: metrics.viewport,
      keywordFound: metrics.keywordFound,
      wbLoaded: metrics.wbLoaded,
      doc: metrics.doc,
      app: metrics.app,
      board: metrics.board,
      exceptionCount: exceptions.length,
      exceptions,
      consoleErrorCount: consoleErrors.length,
      consoleErrors,
      screenshot: SHOT
    };
    console.log(JSON.stringify(summary));
  } finally {
    if (ws) { try { ws.close(); } catch {} }
    if (chrome) chrome.kill();
    await sleep(200);
    if (userDir) fs.rmSync(userDir, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error('verify failed:', e.message); process.exit(1); });
