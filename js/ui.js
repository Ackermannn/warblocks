/*
 * ui.js — 表现层：DOM 侧 HUD、弹窗面板、设置展示、Toast。
 * 状态只从 snapshot 读；面板动作通过回调交给 main.js，不直接碰 Game 状态。
 */
(function (global) {
  'use strict';

  var WB = global.WB || (global.WB = {});
  WB.CONFIG = WB.CONFIG || {};

  // 两项设置 v1.1 已拍板锁定：开局固定每家 6 格、合击对 AI 开启。
  // 这里只做只读展示，不再留可切换开关；evenSplit 作为实验分支收进折叠区。
  var LOCKED = {
    initialCellsMode: 'fixed6',
    comboForAI: true
  };

  var UI = {
    // 交给 main.js 挂载的动作回调
    onRestart: null,
    onInspect: null,

    els: null,
    _toastTimer: null,

    init: function () {
      this.els = {
        overlay: document.getElementById('overlay'),
        panel: document.getElementById('overlay-panel'),
        turn: document.getElementById('hud-turn'),
        mine: document.getElementById('hud-mine'),
        bars: document.getElementById('hud-bars'),
        legend: document.getElementById('hud-legend'),
        hint: document.getElementById('hud-hint'),
        toast: document.getElementById('toast'),
        settingsBtn: document.getElementById('settings-btn')
      };
      var self = this;
      this.els.settingsBtn.addEventListener('click', function () { self.showSettings(); });
    },

    getLockedSettings: function () { return LOCKED; },

    /* dragEnter 被拒时，按 reason 给一句可上屏的中文提示。 */
    reasonHint: function (reason) {
      switch (reason) {
        case 'notOwn': return '只能并入己方格子';
        case 'notAdjacent': return '这格与当前源格不相邻';
        case 'full': return '源格已满员，换个目标';
        case 'same': return '这格已经在选择里';
        case 'wrongPhase': return '当前阶段不能选兵';
        default: return '无法并入';
      }
    },

    /* dragEnd 结算结果：直接用 combat 字段拼战报，表现层不自行算攻防。 */
    combatText: function (combat) {
      if (!combat) return '';
      if (combat.won) {
        return '我方 ' + combat.attackTotal + ' 打 ' + combat.defend + '，破防进驻 ' + combat.garrison;
      }
      return combat.attackTotal + ' 打 ' + combat.defend + '，未能破防';
    },

    /* ---------------- HUD ---------------- */

    sync: function (state) {
      if (!state) return;
      // 空壳态：只清占位，不读 factions / cells 上的字段。
      if (state.phase === 'idle') { this._syncIdle(); return; }
      this._syncTurn(state);
      this._syncMine(state);
      this._syncBars(state);
      this._syncHint(state);

      // 阶段与面板联动：选首都阶段常驻说明卡；结束阶段结算面板由 gameover 事件弹出。
      if (state.phase === 'capital') this.showCapital();
      if (state.phase === 'over' && state.winner !== undefined && state.winner !== null) {
        this.showGameOver(state);
      }
    },

    _syncTurn: function (state) {
      this.els.turn.textContent = '第 ' + state.turn + ' / ' + state.maxTurn + ' 回合';
    },

    _syncMine: function (state) {
      var me = this._player(state);
      if (!me) { this.els.mine.textContent = ''; return; }
      this.els.mine.innerHTML = '我方 <b>' + me.cellCount + '</b> 格 · <b>' + me.troopsTotal + '</b> 兵';
    },

    _syncBars: function (state) {
      var total = (WB.CONFIG.board.cols * WB.CONFIG.board.rows) || 130;
      var bars = this.els.bars;
      var legend = this.els.legend;
      bars.innerHTML = '';
      legend.innerHTML = '';

      (state.factions || []).forEach(function (f) {
        var color = f.color || '#888';
        var width = Math.max(0, Math.round((f.cellCount / total) * 100));
        var seg = document.createElement('div');
        seg.className = 'seg';
        seg.style.background = f.alive ? color : '#3a414c';
        seg.style.width = width + '%';
        bars.appendChild(seg);

        var item = document.createElement('span');
        var dot = document.createElement('span');
        dot.className = 'dot';
        dot.style.background = f.alive ? color : '#3a414c';
        item.appendChild(dot);
        item.appendChild(document.createTextNode(f.name + ' ' + f.cellCount + ' 格'));
        if (!f.alive) item.style.opacity = '.5';
        legend.appendChild(item);
      });
    },

    _syncHint: function (state) {
      var sources = (state.selection && state.selection.sources) || [];
      var html;
      switch (state.phase) {
        case 'capital':
          html = '地图上三个高亮格是候选首都，点其中一个落位。';
          break;
        case 'aiTurn':
          html = '敌方行动中…';
          break;
        case 'over':
          html = '对局结束。';
          break;
        case 'player':
        default:
          if (sources.length === 0) {
            html = '按住己方格起手；滑到相邻己方格可合兵，拖到相邻敌格进攻。';
          } else if (sources.length === 1) {
            html = '滑到相邻己方格可<strong>合兵</strong>，或拖到相邻敌格进攻。';
          } else {
            // v1 双源上限：第二个源并入后直接提示落点
            html = '拖到相邻敌格<strong>合兵进攻</strong>；抬手到空白处取消选择。';
          }
      }
      this.els.hint.innerHTML = html;
    },

    _syncIdle: function () {
      this.els.turn.textContent = '';
      this.els.mine.textContent = '';
      this.els.bars.innerHTML = '';
      this.els.legend.innerHTML = '';
      this.els.hint.textContent = '';
    },

    _player: function (state) {
      var found = null;
      (state.factions || []).forEach(function (f) { if (f.isPlayer) found = f; });
      return found;
    },

    /* ---------------- 面板 ---------------- */

    _openPanel: function () { this.els.overlay.classList.add('open'); },
    _closePanel: function () { this.els.overlay.classList.remove('open'); },

    /* 选首都说明卡：覆盖层本身不挡点（CSS pointer-events:none），面板卡片才可点。 */
    showCapital: function () {
      this.panelHTML(
        '<h2>选择首都</h2>' +
        '<div class="sub">三个候选格已在地图上高亮，点其中一个作为你的都城。开局落点会影响周边空间，请权衡位置。</div>'
      );
      this._openPanel();
    },

    showGameOver: function (state) {
      var me = this._player(state);
      var winner = null;
      (state.factions || []).forEach(function (f) { if (f.id === state.winner) winner = f; });
      var isWin = winner && me && winner.id === me.id;
      var title = isWin ? '一统天下，胜利！' : (winner ? '被 ' + winner.name + ' 击溃了' : '对局结束');

      this.panelHTML(
        '<h2>' + title + '</h2>' +
        '<div id="overlay-stats">' +
          '<div class="stat"><b>' + state.turn + '</b>回合</div>' +
          (me ? '<div class="stat"><b>' + me.cellCount + '</b>格</div>' +
                '<div class="stat"><b>' + me.troopsTotal + '</b>兵</div>' : '') +
        '</div>' +
        '<div id="overlay-actions">' +
          '<button class="btn" id="btn-inspect">查看棋盘</button>' +
          '<button class="btn primary" id="btn-restart">再来一局</button>' +
        '</div>'
      );
      var self = this;
      document.getElementById('btn-restart').addEventListener('click', function () {
        if (typeof self.onRestart === 'function') self.onRestart();
      });
      document.getElementById('btn-inspect').addEventListener('click', function () {
        self._closePanel();
        if (typeof self.onInspect === 'function') self.onInspect();
      });
      this._openPanel();
    },

    /* 设置面板：两项均为只读展示；实验分支折叠收起。 */
    showSettings: function () {
      this.panelHTML(
        '<h2>设置</h2>' +
        '<div class="readonly-row">' +
          '<div class="switch-label">开局模式' +
            '<div class="switch-sub">每家固定起步格数</div>' +
          '</div>' +
          '<div class="readonly-value">每家 6 格（已确定）</div>' +
        '</div>' +
        '<div class="readonly-row">' +
          '<div class="switch-label">合击给 AI 使用' +
            '<div class="switch-sub">AI 也能多源凑兵进攻</div>' +
          '</div>' +
          '<div class="readonly-value">开启</div>' +
        '</div>' +
        '<details class="exp">' +
          '<summary>实验项</summary>' +
          '<div class="note">evenSplit（按 130 格平分起步格数）为预留对照分支，当前版本不提供入口，不影响正式对局。</div>' +
        '</details>' +
        '<div id="overlay-actions"><button class="btn" id="btn-settings-close">关闭</button></div>'
      );
      var self = this;
      document.getElementById('btn-settings-close').addEventListener('click', function () {
        self._closePanel();
      });
      this._openPanel();
    },

    panelHTML: function (html) { this.els.panel.innerHTML = html; },

    /* ---------------- Toast ---------------- */

    toast: function (msg) {
      if (!msg) return;
      var el = this.els.toast;
      el.textContent = msg;
      el.classList.add('show');
      if (this._toastTimer) global.clearTimeout(this._toastTimer);
      var duration = (WB.CONFIG.ui && WB.CONFIG.ui.toastDuration) || 1600;
      this._toastTimer = global.setTimeout(function () { el.classList.remove('show'); }, duration);
    }
  };

  WB.UI = UI;
})(window);
