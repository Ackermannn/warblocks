/*
 * main.js — 表现层启动入口：初始化画布/UI/输入，订阅事件总线，驱动 AI 回合节拍。
 *
 * mock 已退场：真实 WB.Game 由 js/game.js 提供，本文件不内置任何假数据/假回合。
 * 存档链路：每回合 AI 收尾后存一次「种子 + 操作序列（含回合边界标记）+ 设置快照」，
 * 不存整张地图；继续上一局时由种子重建地图，再按序列重放（与 selftest 重放口径一致）。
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
    // 重放存档期间为 true：同步排水 AI 时不许 refresh 再挂异步节拍，避免漏网定时器
    // 在重放结束后于 player 阶段偷跑一轮 AI，把续接局面打花。
    _restoring: false,
    // 异步 AI 节拍的定时器句柄，重开/续接前清掉，防止上一局的延迟回调污染新局。
    _aiTimer: null,
    // 注意键名不能落在 Save 的前缀 wb. 上，否则种子键会被当成一条存档列出来。
    _seedKey: 'wbseed.last',
    // 带回合边界标记的完整操作序列（含 endTurn 标记）；内部 _ops 不含边界，需在表现层补。
    _persistedOps: [],
    // 已落盘过的内部操作条数，用于算出自上次存档后新增了哪些 op。
    _persistedInternalCount: 0,
    // 行动模式：'attack' 合击（默认）｜'move' 调兵。纯会话态，不写进存档与操作序列，重放不受影响。
    _actionMode: 'attack',

    init: function () {
      ensureBus();
      if (typeof WB.Game === 'undefined') {
        console.warn('[warblocks] WB.Game 未挂载，表现层进入空壳占位，不可操作对局。');
      }

      WB.Render.init(document.getElementById('board'));
      WB.UI.init();
      WB.Input.bind(document.getElementById('board'));
      this._applyAccent();

      this._subscribe();
      var self = this;
      // 结算面板：同图再打沿用本局种子；新的一局重新取种子。
      WB.UI.onReplaySame = function () { self.restart(self._currentSeed()); };
      WB.UI.onReplayNew = function () { self.restart(); };
      WB.UI.onRestart = function () { self.restart(); };
      WB.UI.onInspect = function () { self.refresh(); };
      WB.UI.onContinue = function () { self._continueLatest(); };
      WB.UI.onNewGame = function () { self.restart(); };
      WB.UI.onEndTurn = function () { self._pumpAi(); };
      WB.UI.onClearSave = function () { self._clearSave(); };
      WB.UI.onModeChange = function (mode) { self.setActionMode(mode); };

      // 先建一局搭骨架（空壳态也能画空盘）；若存在未结束存档，再弹启动面板拦住直接开局。
      this.restart();
      var list = this._saveList();
      if (list.length) {
        var last = list[list.length - 1];
        WB.UI.showStart(true, last.entry && last.entry.seed);
      }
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

    // 主色（--accent）与棋盘玩家色取同一份 CONFIG.faction.colors[0]，不在样式表写死第二份。
    _applyAccent: function () {
      var palette = (WB.CONFIG.faction && WB.CONFIG.faction.colors) || [];
      var playerColor = palette[0] || '#f87171';
      document.documentElement.style.setProperty('--accent', playerColor);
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
      var moveAvailable = !(WB.Game && WB.Game.moveUsedThisTurn && WB.Game.moveUsedThisTurn());
      WB.UI.syncMode(this._actionMode, moveAvailable);
      // 重放走同步排水，此期间不挂异步定时器。
      if (snap.phase === 'aiTurn' && !this._restoring) this._pumpAi();
    },

    /* 行动模式切换：仅会话态；不入存档、不进操作序列。切换后按本回合调兵是否已用刷新开关。 */
    setActionMode: function (mode) {
      if (mode !== 'attack' && mode !== 'move') return;
      this._actionMode = mode;
      var moveAvailable = !(WB.Game && WB.Game.moveUsedThisTurn && WB.Game.moveUsedThisTurn());
      WB.UI.syncMode(mode, moveAvailable);
      this.refresh();
    },

    actionMode: function () { return this._actionMode; },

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

    _currentSeed: function () {
      if (WB.Game && WB.Game.state && WB.Game.state.seed !== undefined) return WB.Game.state.seed;
      return this._loadSeed();
    },

    /* seed 显式传入就沿用（同图再打）；不传则取新种子。 */
    restart: function (seed) {
      if (typeof WB.Game === 'undefined' || !WB.Game) { this.refresh(); return; }
      this._cancelAiTimer();
      this._aiBusy = false;
      var s = (seed === undefined) ? this._loadSeed() : seed;
      this._saveSeed(s);
      WB.Game.newGame(s);
      this._resetPersist([]);
      if (WB.UI._closePanel) WB.UI._closePanel();
      this.refresh();
    },

    /* ---------------- 存档 ---------------- */

    _saveList: function () {
      if (typeof WB.Save === 'undefined' || !WB.Save.list) return [];
      return WB.Save.list();
    },

    /* 回合收尾后落盘：内部操作序列不含回合边界，这里把新增内部 op 补进带标记的完整序列，
     * 再在本轮末尾补一个 endTurn 标记；重放时按标记逐轮切回 AI 节拍。
     * 边界标记每轮必补：玩家某回合不出手（直接交棒）也占一个回合，缺标记会让重放回合错位。 */
    _persist: function () {
      if (typeof WB.Save === 'undefined' || !WB.Game || !WB.Game.state) return;
      var st = WB.Game.snapshot();
      // 守卫只跳过 idle/capital；over 也要落盘：收官轮玩家操作与 endTurn 边界标记必须进序列，
      // 否则重放少走一整轮（B 手建议清单第 1 条）。
      if (!st || st.phase === 'idle' || st.phase === 'capital') return;
      var internal = WB.Game.getOps();
      for (var i = this._persistedInternalCount; i < internal.length; i++) this._persistedOps.push(internal[i]);
      this._persistedInternalCount = internal.length;
      this._persistedOps.push({ type: 'endTurn' });
      WB.Save.save(st, this._persistedOps.slice(), WB.Game.getSettings());
    },

    /* 开新局 / 读档后重置存档增量计数，避免把上一局的 op 算进新序列。 */
    _resetPersist: function (ops) {
      this._persistedOps = (ops || []).slice();
      this._persistedInternalCount = this._persistedOps.filter(function (o) { return o.type !== 'endTurn'; }).length;
    },

    _continueLatest: function () {
      var list = this._saveList();
      if (!list.length) { this.restart(); return; }
      var entry = list[list.length - 1].entry;
      if (!entry) { this.restart(); return; }
      this._restore(entry);
    },

    /* 按存档重放：种子重建地图 → 玩家操作按序列走；遇到 endTurn 标记就跑完整轮 AI 再收尾。
     * 与 tools/selftest.js 的重放口径一致，AI 行动与增长由逻辑层确定性推导。 */
    _restore: function (entry) {
      if (typeof WB.Game === 'undefined' || !WB.Game) return;
      this._cancelAiTimer();
      this._aiBusy = false;
      this._restoring = true;
      WB.Game.newGame(entry.seed);
      // ops 归一：外部误传字符串/空值时按空数组处理，防 forEach 崩（B 手建议清单第 2 条）。
      var ops = Array.isArray(entry.ops) ? entry.ops : [];
      try {
        ops.forEach(function (op) {
          if (op.type === 'capital') {
            WB.Game.startWithCapital(op.index);
          } else if (op.type === 'drag') {
            WB.Game.beginDrag(op.from);
            (op.joined || []).forEach(function (j) { WB.Game.dragEnter(j); });
            WB.Game.dragEnd(op.to);
          } else if (op.type === 'tap') {
            WB.Game.tapCell(op.index);
          } else if (op.type === 'moveTroop') {
            WB.Game.moveTroop(op.from, op.to);
          } else if (op.type === 'endTurn') {
            Main._runAiRoundSync();
            WB.Game.endTurn();
          }
        });
        this._resetPersist(ops);
      } finally {
        this._restoring = false;
      }
      this.refresh();
    },

    _clearSave: function () {
      var list = this._saveList();
      list.forEach(function (item) { WB.Save.remove(item.key); });
      WB.UI.toast(list.length ? '存档已清除' : '当前没有存档');
      // 清档后重刷设置面板，让清档按钮回到置灰态。
      if (WB.UI.showSettings) WB.UI.showSettings();
    },

    /* ---------------- AI 节拍 ---------------- */

    /* 同步跑完一整轮 AI（重放用）：所有存活 AI 各出一次手。 */
    _runAiRoundSync: function () {
      var res = WB.Game.aiStep();
      while (res && !res.done) res = WB.Game.aiStep();
    },

    /* 清掉尚未触发的异步 AI 定时器，避免旧局延迟回调污染新局/续接局面。 */
    _cancelAiTimer: function () {
      if (this._aiTimer !== null) {
        clearTimeout(this._aiTimer);
        this._aiTimer = null;
      }
    },

    /* 异步节拍：一步步推 aiStep，done 后由表现层调 endTurn 收尾并存盘。
     * 每步之间留节拍间隔方便界面逐次重绘；guard 防止异常状态空转。 */
    _pumpAi: function () {
      if (this._aiBusy || this._restoring) return;
      this._aiBusy = true;
      var self = this;
      var guard = 0;

      function step() {
        self._aiTimer = null;
        var res = WB.Game.aiStep();
        if (res && res.done) {
          WB.Game.endTurn();
          self._aiBusy = false;
          self._persist();
          self.refresh();
          return;
        }
        guard += 1;
        if (guard > 200) { self._aiBusy = false; return; }
        self._aiTimer = setTimeout(step, (WB.CONFIG.ui && WB.CONFIG.ui.aiBeat) || 160);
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
