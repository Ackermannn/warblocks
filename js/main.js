/*
 * main.js — 表现层启动入口：初始化画布/UI/输入，订阅事件总线，驱动 AI 回合节拍。
 * 逻辑层文件尚未并行落地时，内置一份只读 mock 快照，保证双击 index.html
 * 就能独立渲染出完整对局画面；逻辑层就位后自动走真实 WB.Game，mock 不再生效。
 */
(function (global) {
  'use strict';

  var WB = global.WB || (global.WB = {});
  WB.CONFIG = WB.CONFIG || {};

  /* ---------------- 事件总线兜底：逻辑层未挂载时提供最小实现 ---------------- */
  function ensureBus() {
    if (WB.bus) return;
    var map = {};
    WB.bus = {
      on: function (evt, fn) { (map[evt] = map[evt] || []).push(fn); },
      off: function (evt, fn) {
        var arr = map[evt] || [];
        var i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      },
      emit: function (evt, payload) { (map[evt] || []).forEach(function (fn) { fn(payload); }); }
    };
  }

  /* ---------------- 内置 mock：仅用于表现层自检与独立演示 ---------------- */
  function buildMockState() {
    var cols = (WB.CONFIG.board && WB.CONFIG.board.cols) || 10;
    var rows = (WB.CONFIG.board && WB.CONFIG.board.rows) || 13;
    var cells = [];
    var meta = [
      { name: '我', color: '#e8a33d', isPlayer: true },
      { name: '青营', color: '#4f8fc9' },
      { name: '绿营', color: '#7fa86b' },
      { name: '粉营', color: '#b97f9e' }
    ];
    var counts = [0, 0, 0, 0];
    var troops = [0, 0, 0, 0];

    // 确定性分区：只用行列公式生成归属，不接随机数，保证每次演示同一张图。
    for (var y = 0; y < rows; y++) {
      for (var x = 0; x < cols; x++) {
        var i = y * cols + x;
        var h = (x * 3 + y * 5 + (y > 6 ? 2 : 0)) % 10;
        var owner = h < 3 ? 0 : h < 5 ? 1 : h < 8 ? 2 : h < 9 ? 3 : -1;
        var t = 1 + ((i * 7 + 3) % 9);
        cells.push({ i: i, x: x, y: y, owner: owner, troops: t, carry: 0, isCapital: false });
        if (owner >= 0) { counts[owner]++; troops[owner] += t; }
      }
    }
    meta.forEach(function (m, fid) {
      var capital = cells.find(function (c) { return c.owner === fid; });
      if (capital) capital.isCapital = true;
    });

    var factions = meta.map(function (m, fid) {
      return {
        id: fid, name: m.name, color: m.color, isPlayer: !!m.isPlayer, alive: true,
        cellCount: counts[fid], troopsTotal: troops[fid], isPublicEnemy: fid === 2
      };
    });

    return {
      seed: 20261205,
      turn: 7, maxTurn: 20, phase: 'player',
      factions: factions, cells: cells,
      selection: { sources: [], dragActive: false, dragPath: [] },
      // 一条 AI 上一回合的合击记录：14、23 两源凑兵打 24（两源均与目标相邻）
      threats: [{ factionId: 1, sources: [14, 23], target: 24, turn: 5 }],
      publicEnemy: { factionId: 2, sinceTurn: 6 },
      log: [], winner: null
    };
  }

  function installMockGame() {
    var state = buildMockState();
    WB.Game = {
      snapshot: function () { return JSON.parse(JSON.stringify(state)); },
      newGame: function (seed) { state = buildMockState(); state.seed = seed; },
      startWithCapital: function () { state.phase = 'player'; WB.bus.emit('change'); },
      beginDrag: function (index) {
        var cell = state.cells[index];
        if (!cell || cell.owner !== 0) {
          return { ok: false, type: 'invalid', message: '只能从己方格起手', sources: [], affected: [] };
        }
        state.selection = { sources: [index], dragActive: true, dragPath: [index] };
        WB.bus.emit('change');
        return { ok: true, type: 'begun', message: '', sources: [index], affected: [index] };
      },
      dragEnter: function (index) {
        var sel = state.selection;
        var cell = state.cells[index];
        if (!cell || cell.owner !== 0) {
          return { ok: true, type: 'rejected', added: false, reason: 'notOwn', message: '', sources: sel.sources };
        }
        if (sel.sources.length >= 2) {
          return { ok: true, type: 'rejected', added: false, reason: 'full', message: '', sources: sel.sources };
        }
        sel.sources.push(index);
        sel.dragPath.push(index);
        WB.bus.emit('change');
        return { ok: true, type: 'joined', added: true, reason: '', message: '', sources: sel.sources };
      },
      dragEnd: function (index) {
        var sel = state.selection;
        sel.dragActive = false;
        sel.dragPath = [];
        if (index === null) {
          state.selection = { sources: [], dragActive: false, dragPath: [] };
          return { ok: true, type: 'cancelled', message: '', sources: [], target: null, combat: null, affected: [] };
        }
        var cell = state.cells[index];
        if (cell && cell.owner !== 0) {
          // 演示态：落在敌格即判定进攻得手并翻色；真实结算以 rules.js 为准。
          var defender = cell.owner;
          state.cells[index].owner = 0;
          WB.bus.emit('change');
          var combat = {
            attackerId: 0, defenderId: defender, sources: sel.sources,
            attackTotal: 7, defend: 5, won: true, garrison: 2, captured: true, defendersLeft: 0
          };
          return { ok: true, type: 'attacked', message: '进攻得手', sources: [], target: index, combat: combat, affected: [index] };
        }
        state.selection = { sources: [], dragActive: false, dragPath: [] };
        return { ok: true, type: 'selected', message: '', sources: sel.sources, target: null, combat: null, affected: [] };
      },
      // 兜底两点式：mock 下不主动使用，保留接口对齐契约。
      tapCell: function () { return { type: 'invalid', ok: false, message: '演示数据：逻辑层尚未接入' }; },
      aiStep: function () { return { done: true }; },
      endTurn: function () { state.turn = Math.min(state.turn + 1, state.maxTurn); },
      canUndo: function () { return false; },
      undo: function () {}
    };
  }

  /* ---------------- 主流程 ---------------- */
  var Main = {
    _aiBusy: false,
    _seedCounter: 3001,
    _seedKey: 'wb.lastSeed',

    init: function () {
      ensureBus();
      // 关键让位条件：真实逻辑已挂载（WB.Game 存在）就绝不安装 mock，
      // 避免联调时两套回合循环各跑一遍。mock 仅在逻辑层缺席的单飞演示态生效。
      if (typeof WB.Game === 'undefined') installMockGame();

      WB.Render.init(document.getElementById('board'));
      WB.UI.init();
      WB.Input.bind(document.getElementById('board'));

      this._subscribe();
      var self = this;
      WB.UI.onRestart = function () { self.restart(); };
      WB.UI.onInspect = function () { self.refresh(); };

      // 启动必须先建局再首绘：newGame 搭骨架进选首都阶段；空壳只是第二道保险，不替代建局。
      this.restart();
    },

    /* 空壳占位：snapshot 在 newGame 之前可能返回合法空壳（phase:'idle'），
     * 这里兜住 null / idle 两种情况，只画空盘与 HUD 占位，不读 factions、cells 字段。 */
    _emptyShell: function () {
      return {
        turn: 1, maxTurn: (WB.CONFIG.turn && WB.CONFIG.turn.max) || 20, phase: 'idle',
        factions: [], cells: [],
        selection: { sources: [], dragActive: false, dragPath: [] },
        threats: [], publicEnemy: null, winner: null
      };
    },

    refresh: function () {
      var snap = WB.Game.snapshot();
      if (!snap || snap.phase === 'idle') {
        var shell = this._emptyShell();
        WB.Render.draw(shell);
        WB.UI.sync(shell);
        return;
      }
      WB.Render.draw(snap);
      WB.UI.sync(snap);
      if (snap.phase === 'aiTurn') this._pumpAi();
    },

    _subscribe: function () {
      WB.bus.on('change', function () { Main.refresh(); });
      WB.bus.on('toast', function (msg) { WB.UI.toast(msg); });
      WB.bus.on('gameover', function () {
        WB.UI.showGameOver(WB.Game.snapshot());
      });
      WB.bus.on('turnStart', function () { Main.refresh(); });
    },

    _loadSeed: function () {
      // 优先续上一局的种子；取不到再走 RNG，最后用时间戳兜底。全程不使用 Math.random。
      try {
        var saved = global.localStorage && global.localStorage.getItem(this._seedKey);
        if (saved !== null && saved !== undefined && isFinite(Number(saved))) return Number(saved) >>> 0;
      } catch (e) { /* 存储受限则往下走兜底 */ }
      if (WB.RNG && typeof WB.RNG.create === 'function') {
        return WB.RNG.create(Date.now() >>> 0).int(1000000000);
      }
      return Date.now() >>> 0;
    },

    _saveSeed: function (seed) {
      try { global.localStorage.setItem(this._seedKey, String(seed)); } catch (e) { /* 写不进不阻断对局 */ }
    },

    restart: function () {
      var seed = this._loadSeed();
      this._saveSeed(seed);
      WB.Game.newGame(seed);
      if (WB.UI._closePanel) WB.UI._closePanel();
      this.refresh();
    },

    /* AI 节拍：一步步推 aiStep，done 后由表现层调 endTurn 收尾。
     * 每步之间留一个节拍间隔，方便界面逐次重绘；guard 防止异常状态下空转。 */
    _pumpAi: function () {
      if (this._aiBusy) return;
      this._aiBusy = true;
      var self = this;
      var guard = 0;

      function step() {
        var res = WB.Game.aiStep();
        if (res && res.done) {
          WB.Game.endTurn();
          self._aiBusy = false;
          self.refresh();
          return;
        }
        guard += 1;
        if (guard > 200) { self._aiBusy = false; return; }
        setTimeout(step, (WB.CONFIG.ui && WB.CONFIG.ui.aiBeat) || 160);
      }
      step();
    }
  };

  WB.Main = Main;

  function boot() { Main.init(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window);
