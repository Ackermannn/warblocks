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
    onRestart: null,        // 新开一局（新种子），保留旧名兼容
    onReplaySame: null,    // 结算后同一张图再打一次（沿用本局种子）
    onReplayNew: null,     // 结算后换一张新图（生成新种子）
    onContinue: null,      // 启动面板：继续上一局存档
    onNewGame: null,       // 启动面板：放弃存档新开
    onEndTurn: null,       // 玩家回合结束，交棒 AI
    onClearSave: null,     // 设置面板：清除存档
    onInspect: null,
    onModeChange: null,     // 合击 / 调兵 模式切换（纯会话态，不入存档/序列）

    els: null,
    _toastTimer: null,
    // 当前覆盖层类型：capital 说明卡在离开首都阶段后要自动关闭；结算/设置/启动面板不归它管。
    _panelKind: null,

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
        settingsBtn: document.getElementById('settings-btn'),
        endturnBtn: document.getElementById('endturn-btn'),
        modeAttack: document.getElementById('mode-attack'),
        modeMove: document.getElementById('mode-move')
      };
      var self = this;
      this.els.settingsBtn.addEventListener('click', function () { self.showSettings(); });
      if (this.els.endturnBtn) {
        this.els.endturnBtn.addEventListener('click', function () {
          if (typeof self.onEndTurn === 'function') self.onEndTurn();
        });
      }
      if (this.els.modeAttack) {
        this.els.modeAttack.addEventListener('click', function () {
          if (typeof self.onModeChange === 'function') self.onModeChange('attack');
        });
      }
      if (this.els.modeMove) {
        this.els.modeMove.addEventListener('click', function () {
          if (typeof self.onModeChange === 'function') self.onModeChange('move');
        });
      }
    },

    /* 同步两段开关高亮；moveAvailable=false 时调兵按钮标注本回合已用（按钮不禁用，可看提示）。 */
    syncMode: function (mode, moveAvailable) {
      if (!this.els.modeAttack || !this.els.modeMove) return;
      this.els.modeAttack.classList.toggle('active', mode === 'attack');
      this.els.modeMove.classList.toggle('active', mode === 'move');
      this.els.modeMove.textContent = moveAvailable ? '调兵' : '调兵·已用';
      this.els.modeMove.title = moveAvailable ? '' : '本回合调兵已用';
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
        case 'capitalPhase': return '请先从三个高亮候选格里选一个首都';
        case 'aiTurn': return '等对手行动结束';
        case 'gameOver': return '这局已经结束';
        case 'oncePerTurn': return '本回合调兵已用';
        case 'empty': return '源格没有兵力可调';
        case 'same': return '源格与目标是同一格';
        default: return '无法并入';
      }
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
      this._syncEndTurn(state);

      // 阶段与面板联动：选首都阶段常驻说明卡；离开首都阶段就关掉这张提示卡，
      // 结算 / 设置面板由各自的触发入口打开，不受影响。
      if (state.phase !== 'capital' && this._panelKind === 'capital') this._closePanel();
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
          var moveMode = (WB.Main && typeof WB.Main.actionMode === 'function' && WB.Main.actionMode() === 'move');
          if (moveMode) {
            html = '调兵模式：先点一枚己方格，再点相邻己方格合并驻军。';
          } else if (sources.length === 0) {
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

    /* 结束回合按钮：仅玩家回合可点；AI/首都/结算阶段置灰。 */
    _syncEndTurn: function (state) {
      var btn = this.els.endturnBtn;
      if (!btn) return;
      var ready = state.phase === 'player';
      btn.disabled = !ready;
      btn.classList.toggle('ready', ready);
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
    _closePanel: function () {
      this.els.overlay.classList.remove('open');
      this._panelKind = null;
    },

    /* 选首都说明卡：覆盖层本身不挡点（CSS pointer-events:none），面板卡片才可点。 */
    showCapital: function () {
      this.panelHTML(
        '<h2>选择首都</h2>' +
        '<div class="sub">三个候选格已在地图上高亮，点其中一个作为你的都城。开局落点会影响周边空间，请权衡位置。</div>'
      );
      this._panelKind = 'capital';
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
        '<div class="sub seed-line">种子 <b>' + state.seed + '</b> · 复现或分享用这串数字</div>' +
        '<div id="overlay-stats">' +
          '<div class="stat"><b>' + state.turn + '</b>回合</div>' +
          (me ? '<div class="stat"><b>' + me.cellCount + '</b>格</div>' +
                '<div class="stat"><b>' + me.troopsTotal + '</b>兵</div>' : '') +
        '</div>' +
        '<div id="overlay-actions">' +
          '<button class="btn" id="btn-inspect">查看棋盘</button>' +
          '<button class="btn" id="btn-replay">同图再打</button>' +
          '<button class="btn primary" id="btn-new">新的一局</button>' +
        '</div>'
      );
      var self = this;
      document.getElementById('btn-inspect').addEventListener('click', function () {
        self._closePanel();
        if (typeof self.onInspect === 'function') self.onInspect();
      });
      document.getElementById('btn-replay').addEventListener('click', function () {
        if (typeof self.onReplaySame === 'function') self.onReplaySame();
      });
      document.getElementById('btn-new').addEventListener('click', function () {
        if (typeof self.onReplayNew === 'function') self.onReplayNew();
      });
      this._panelKind = 'over';
      this._openPanel();
    },

    /* 启动面板：有存档时给「继续上一局」，否则只开新局。 */
    showStart: function (hasSave, latestSeed) {
      var saveLine = hasSave ? '<div class="sub">检测到上一局未结束的存档' +
        (latestSeed ? '（种子 ' + latestSeed + '）' : '') + '，可接着打。</div>' : '';
      this.panelHTML(
        '<h2>填色战争</h2>' + saveLine +
        '<div id="overlay-actions">' +
          (hasSave ? '<button class="btn primary" id="btn-continue">继续上一局</button>' : '') +
          '<button class="btn" id="btn-new-start">' + (hasSave ? '放弃存档，新开一局' : '开始游戏') + '</button>' +
        '</div>'
      );
      var self = this;
      var continueBtn = document.getElementById('btn-continue');
      if (continueBtn) {
        continueBtn.addEventListener('click', function () {
          if (typeof self.onContinue === 'function') self.onContinue();
        });
      }
      document.getElementById('btn-new-start').addEventListener('click', function () {
        if (typeof self.onNewGame === 'function') self.onNewGame();
      });
      this._panelKind = 'start';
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
        '<div class="version-line">版本 <span id="app-version"></span></div>' +
        '<div id="overlay-actions">' +
          '<button class="btn" id="btn-clear-save">清除存档</button>' +
          '<button class="btn" id="btn-settings-close">关闭</button>' +
        '</div>'
      );
      var self = this;
      var verEl = document.getElementById('app-version');
      if (verEl) verEl.textContent = (WB.CONFIG && WB.CONFIG.version) || '';
      var saveCount = (typeof WB.Save !== 'undefined' && WB.Save.list) ? WB.Save.list().length : 0;
      var clearBtn = document.getElementById('btn-clear-save');
      clearBtn.disabled = saveCount === 0;
      clearBtn.addEventListener('click', function () {
        if (typeof self.onClearSave === 'function') self.onClearSave();
      });
      document.getElementById('btn-settings-close').addEventListener('click', function () {
        self._closePanel();
      });
      this._panelKind = 'settings';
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
