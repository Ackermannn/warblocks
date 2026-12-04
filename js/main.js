/*
 * main.js — 表现层启动入口：初始化画布/UI/输入，订阅事件总线，驱动 AI 回合节拍。
 *
 * mock 已退场：真实 WB.Game 由 js/game.js 提供，本文件不再内置任何假数据/假回合。
 * 若逻辑层缺席（仅开发期裸跑表现层），进入空壳占位：只画空盘与 HUD 占位，
 * 不构造势力、不跑假战斗；tools/mock/ 下的快照只作静态参考，不在加载路径上。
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

  /* ---------------- 主流程 ---------------- */
  var Main = {
    _aiBusy: false,
    _seedCounter: 3001,
    _seedKey: 'wb.lastSeed',

    init: function () {
      ensureBus();
      // 逻辑层缺席时不安装任何假对局：下面的 refresh/restart 都会走空壳分支。
      if (typeof WB.Game === 'undefined') {
        console.warn('[warblocks] WB.Game 未挂载，表现层进入空壳占位，不可操作对局。');
      }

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
      var snap = (typeof WB.Game !== 'undefined' && WB.Game) ? WB.Game.snapshot() : null;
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
      if (typeof WB.Game === 'undefined' || !WB.Game) { this.refresh(); return; }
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
