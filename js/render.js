/*
 * render.js — 表现层：Canvas 2D 棋盘全貌绘制。
 * 只吃 WB.Game.snapshot() 返回的只读状态，不回写 state。
 * 高清适配：按设备像素比放大 backing store，CSS 尺寸保持逻辑像素，避免高分屏发虚。
 */
(function (global) {
  'use strict';

  var WB = global.WB || (global.WB = {});

  /* ------------------------------------------------------------------ *
   * 表现层常量默认值。逻辑层 config.js 若已提供 WB.CONFIG.ui，已有的键不覆盖，
   * 只补缺失项；这样两边并行开发时不会互相顶掉对方的取值。
   * ------------------------------------------------------------------ */
  WB.CONFIG = WB.CONFIG || {};
  WB.CONFIG.ui = WB.CONFIG.ui || {};
  var UI_DEFAULTS = {
    boardGap: 4,            // 格间留缝：纯色块边界更清晰，也方便看出格子是独立可点的
    pad: 8,                 // 棋盘在舞台内的内边距
    dprCap: 2,              // 像素比上限：再高也不会明显更清晰，反而浪费显存
    cellFontRatio: 0.42,    // 兵力字号相对格宽的比例
    cellFontMin: 11,        // 字号下限：小屏上数字仍可辨认
    sourceRingWidth: 3,     // 玩家已选源格描边宽度
    targetBracket: 4,       // 可攻目标角标线段长度
    dragLineWidth: 4,       // 拖拽连线宽度：粗一点才能在深色格子上看清
    threatDash: [4, 4],     // AI 威胁虚线的虚实节奏
    candidateDash: [5, 4],  // 候选首都框虚线节奏：待选未归属，用中性虚框与己方格拉开
    radius: 6,              // 格子圆角半径
    aiBeat: 160,            // AI 每步行动间隔（毫秒），节拍间隔内界面可逐次重绘
    toastDuration: 1600,    // Toast 提示停留时长（毫秒）
    tapSlop: 10,            // 判定为拖拽而非点按的位移阈值（CSS px）
    colors: {
      bg: '#12161c',
      neutral: '#39424d',
      neutralText: '#c3ccd6',
      // 势力身份填充色不在表现层另存：玩家与敌方一律取 state.factions[id].color，
      // 其唯一来源是 CONFIG.faction.colors（见 config.js），与图例同源，禁止在此私藏第二份色板。
      enemyText: '#14191f',
      publicEnemy: '#e0655a',
      capital: '#f3f6f9',
      targetHint: 'rgba(232,237,243,0.92)',
      // AI 威胁标记色：青绿，与各方势力填充色、公敌砖红都拉开；形状上也与玩家源格不同
      threat: '#6fc3b8'
    }
  };

  function mergeDefaults(target, defaults) {
    Object.keys(defaults).forEach(function (key) {
      var val = defaults[key];
      // 数组按标量处理：直接整组拷贝，不能当成普通对象递归，否则会被降成 {0:..,1:..}。
      if (Array.isArray(val)) {
        if (target[key] === undefined) target[key] = val.slice();
      } else if (typeof val === 'object' && val !== null) {
        target[key] = target[key] || {};
        mergeDefaults(target[key], val);
      } else if (target[key] === undefined) {
        target[key] = val;
      }
    });
  }
  mergeDefaults(WB.CONFIG.ui, UI_DEFAULTS);

  var C = WB.CONFIG;
  var COLS = (C.board && C.board.cols) || 10;
  var ROWS = (C.board && C.board.rows) || 13;

  var Render = {
    canvas: null,
    ctx: null,
    geo: null,
    _stateCells: null,
    _playerFactionId: 0,
    /* 拖拽时手指的当前位置（CSS 像素，相对 canvas），由 input.js 实时更新；
     * 拖拽连线末段跟着手指走，抬手后清空。 */
    pointer: { x: 0, y: 0, active: false },

    init: function (canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      var self = this;
      // 窗口尺寸变化（旋转屏、桌面拖宽）时重算几何并重绘；
      // ResizeObserver 直接盯舞台容器，比监听 window 更贴合实际可用空间。
      if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(function () { self.resize(); }).observe(canvas.parentElement);
      }
      global.addEventListener('resize', function () { self.resize(); });
      this.resize();
      // 首次测量时 HUD/字体尚未落位，stage 可用高度可能偏小；等一帧布局稳定后再算一次。
      // 否则 RO 只盯 stage，stage 尺寸没变就不会重算，cell 会沿用偏早的值。
      requestAnimationFrame(function () { self.resize(); });
    },

    /* 按舞台可用空间计算正方形格子尺寸并居中；格子必须正方形，禁止拉伸。
     * 画布撑满 stage 可用区，ox/oy 只是画布内的居中偏移；
     * 不再把画布收缩到棋盘尺寸，避免棋盘在画布里二次平移后被边缘裁掉。 */
    resize: function () {
      var stage = this.canvas.parentElement;
      var ui = C.ui;
      var availW = stage.clientWidth - ui.pad * 2;
      var availH = stage.clientHeight - ui.pad * 2;
      var cell = Math.floor(Math.min(availW / COLS, availH / ROWS));
      cell = Math.max(cell, 16); // 兜底极小窗，避免除零；正常视口远大于此值
      var boardW = cell * COLS;
      var boardH = cell * ROWS;
      var ox = Math.round((availW - boardW) / 2);
      var oy = Math.round((availH - boardH) / 2);

      var dpr = Math.min(global.devicePixelRatio || 1, ui.dprCap);
      this.canvas.style.width = availW + 'px';
      this.canvas.style.height = availH + 'px';
      this.canvas.width = Math.round(availW * dpr);
      this.canvas.height = Math.round(availH * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      this.geo = { cell: cell, cols: COLS, rows: ROWS, ox: ox, oy: oy, w: availW, h: availH };

      // 重置 canvas 宽高会清空已绘内容；布局变化后用保留的上一份快照补绘，避免棋盘被擦白。
      if (this._lastState) this.draw(this._lastState);
    },

    geometry: function () { return this.geo; },

    /* 势力取色：优先用 state 里 faction.color（逻辑层定色）；缺失时按 id 回退到
     * CONFIG.faction.colors 同一份色板，表现层不再自带敌方配色池。 */
    _factionColor: function (factionId, factions) {
      if (factions && factions[factionId] && factions[factionId].color) {
        return factions[factionId].color;
      }
      // 玩家 id 独立取 player.color，不回退到敌方色板。
      if (factionId === 0 && C.player && C.player.color) return C.player.color;
      var palette = (C.faction && C.faction.colors) || [];
      if (!palette.length) return '#888';
      var i = ((factionId % palette.length) + palette.length) % palette.length;
      return palette[i];
    },

    _center: function (index) {
      var geo = this.geo;
      var cell = this._stateCells && this._stateCells[index];
      if (!cell) return null;
      return {
        x: geo.ox + cell.x * geo.cell + geo.cell / 2,
        y: geo.oy + cell.y * geo.cell + geo.cell / 2
      };
    },

    draw: function (state) {
      if (!this.ctx || !state || !state.cells) return;
      var ui = C.ui;
      var ctx = this.ctx;
      var geo = this.geo;
      if (!geo) this.resize();
      this._stateCells = state.cells;
      this._lastState = state;

      // 玩家势力 id：高亮己方、计算可攻目标时要用；找不到就默认 0，保证演示态不报错。
      var player = null;
      (state.factions || []).forEach(function (f) { if (f.isPlayer) player = f; });
      this._playerFactionId = player ? player.id : 0;

      ctx.clearRect(0, 0, geo.w, geo.h);

      var selection = state.selection || {};
      var sources = selection.sources || [];
      var sourceSet = {};
      sources.forEach(function (i) { sourceSet[i] = true; });
      var targetSet = this._computeTargets(state, sources);
      // 候选高亮只在选首都阶段画；落位后 state.candidates 可能仍残留旧值，不能继续套框。
      var candidates = state.phase === 'capital' ? (state.candidates || state.capitalCandidates || []) : [];
      var candidateSet = {};
      candidates.forEach(function (i) { candidateSet[i] = true; });
      var publicId = state.publicEnemy ? state.publicEnemy.factionId : null;

      state.cells.forEach(function (cell) {
        var gx = geo.ox + cell.x * geo.cell;
        var gy = geo.oy + cell.y * geo.cell;
        var inset = ui.boardGap / 2;
        var size = geo.cell - ui.boardGap;

        var fill;
        var textColor;
        if (cell.owner === -1 || cell.owner === null || cell.owner === undefined) {
          fill = ui.colors.neutral;
          textColor = ui.colors.neutralText;
        } else {
          // 玩家与敌方同走势力色板：玩家格不再另存颜色，图例与地图取同一份 f.color。
          fill = this._factionColor(cell.owner, state.factions);
          textColor = ui.colors.enemyText;
        }

        ctx.fillStyle = fill;
        this._roundRect(gx + inset, gy + inset, size, size, ui.radius || 6);
        ctx.fill();

        // 兵力数字：居中显示；0 兵的中立/空堡格不画数字，避免噪声。
        if (cell.troops > 0) {
          var fontSize = Math.max(ui.cellFontMin, Math.floor(geo.cell * ui.cellFontRatio));
          ctx.fillStyle = textColor;
          ctx.font = '600 ' + fontSize + 'px -apple-system,"PingFang SC",sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(cell.troops), gx + geo.cell / 2, gy + geo.cell / 2 + 1);
        }

        // 首都标记：左上角实心菱形，与兵力数字错开，不遮挡数字。
        if (cell.isCapital) {
          ctx.fillStyle = ui.colors.capital;
          var d = Math.max(4, Math.floor(geo.cell * 0.16));
          var cx = gx + inset + d + 2;
          var cy = gy + inset + d + 2;
          ctx.beginPath();
          ctx.moveTo(cx, cy - d);
          ctx.lineTo(cx + d, cy);
          ctx.lineTo(cx, cy + d);
          ctx.lineTo(cx - d, cy);
          ctx.closePath();
          ctx.fill();
        }

        // 公敌标记：右上角实心警示三角 + 粗描边；形状与颜色双通道传意。
        if (publicId !== null && cell.owner === publicId) {
          var bx = gx + geo.cell - inset - 2;
          var by = gy + inset + 2;
          ctx.strokeStyle = ui.colors.publicEnemy;
          ctx.lineWidth = 2;
          ctx.strokeRect(gx + inset + 1, gy + inset + 1, size - 2, size - 2);
          ctx.fillStyle = ui.colors.publicEnemy;
          ctx.beginPath();
          ctx.moveTo(bx, by);
          ctx.lineTo(bx - 8, by);
          ctx.lineTo(bx, by + 8);
          ctx.closePath();
          ctx.fill();
        }

        // 玩家已选源格：亮色实心描边，视觉权重最高，一眼能认出是"自己正在拖的兵"。
        if (sourceSet[cell.i]) {
          ctx.strokeStyle = ui.colors.targetHint;
          ctx.lineWidth = ui.sourceRingWidth;
          this._roundRect(gx + inset + 2, gy + inset + 2, size - 4, size - 4, 4);
          ctx.stroke();
        }

        // 可攻目标：四角括号线，提示该邻敌格可被当前源格进攻。
        if (targetSet[cell.i]) {
          this._drawBrackets(gx, gy, geo.cell, ui.colors.targetHint, ui.targetBracket);
        }

        // 选首都阶段：候选格是"待选、未归属"——中性浅灰白虚线外框，不做填充，
        // 不能长得像己方格；右上角点一枚玩家色小三角，提示"选了就是你的"，面积压到格宽约 14%。
        if (candidateSet[cell.i]) {
          var ringX = gx + inset + 3, ringY = gy + inset + 3, ringSize = size - 6;
          ctx.strokeStyle = ui.colors.neutralText;
          ctx.lineWidth = 1.5;
          ctx.setLineDash(ui.candidateDash);
          this._roundRect(ringX, ringY, ringSize, ringSize, 4);
          ctx.stroke();
          ctx.setLineDash([]);

          var mark = Math.max(4, Math.round(geo.cell * 0.14));
          var mx = gx + geo.cell - inset - 3;
          var my = gy + inset + 3;
          ctx.fillStyle = this._factionColor(this._playerFactionId, state.factions);
          ctx.beginPath();
          ctx.moveTo(mx, my);
          ctx.lineTo(mx - mark, my);
          ctx.lineTo(mx, my + mark);
          ctx.closePath();
          ctx.fill();
        }
      }, this);

      // AI 上一回合的合击威胁：源格角标 + 源格到目标的虚线箭头。
      this._drawThreats(state);

      // 玩家拖拽连线：沿 dragPath 逐段连接，末段跟随手指。
      this._drawDragLine(state, selection);
    },

    /* 由已选源格推导相邻（上下左右）敌方格，作为可攻目标提示。
     * 纯几何推导，仅作界面提示；是否真的可攻以 rules.js 结算为准。 */
    _computeTargets: function (state, sources) {
      var set = {};
      if (!sources.length) return set;
      var self = this;
      sources.forEach(function (src) {
        var cell = state.cells[src];
        if (!cell) return;
        self._neighbors(cell).forEach(function (nb) {
          if (nb.owner !== -1 && nb.owner !== undefined && nb.owner !== self._playerFactionId) {
            set[nb.i] = true;
          }
        });
      });
      return set;
    },

    _neighbors: function (cell) {
      var out = [];
      var deltas = [[0, -1], [0, 1], [-1, 0], [1, 0]];
      var geo = this.geo;
      deltas.forEach(function (d) {
        var nx = cell.x + d[0];
        var ny = cell.y + d[1];
        if (nx < 0 || ny < 0 || nx >= geo.cols || ny >= geo.rows) return;
        out.push(this._cellAt(nx, ny));
      }, this);
      return out.filter(Boolean);
    },

    _cellAt: function (x, y) {
      var i = y * this.geo.cols + x;
      return this._stateCells ? this._stateCells[i] : null;
    },

    /* AI 威胁：与玩家源格刻意做成两套视觉语言——
     * 玩家源格是实心亮环；威胁源格是虚边 + 左下角空心三角，颜色用青绿。 */
    _drawThreats: function (state) {
      var ui = C.ui;
      var ctx = this.ctx;
      var threats = state.threats || [];
      threats.forEach(function (t) {
        var targetCenter = this._center(t.target);
        if (!targetCenter) return;

        (t.sources || []).forEach(function (srcIndex) {
          var srcCenter = this._center(srcIndex);
          if (!srcCenter) return;

          // 源格虚边
          var srcCell = this._stateCells[srcIndex];
          var gx = this.geo.ox + srcCell.x * this.geo.cell;
          var gy = this.geo.oy + srcCell.y * this.geo.cell;
          ctx.strokeStyle = ui.colors.threat;
          ctx.lineWidth = 1.5;
          ctx.setLineDash(ui.threatDash);
          this._roundRect(gx + 3, gy + 3, this.geo.cell - 6, this.geo.cell - 6, 4);
          ctx.stroke();
          ctx.setLineDash([]);

          // 左下角空心三角角标，区别于公敌的右上角实心三角
          var tx = gx + 7;
          var ty = gy + this.geo.cell - 7;
          ctx.beginPath();
          ctx.moveTo(tx, ty - 7);
          ctx.lineTo(tx + 7, ty);
          ctx.lineTo(tx, ty);
          ctx.closePath();
          ctx.strokeStyle = ui.colors.threat;
          ctx.stroke();

          // 源格 → 目标 虚线箭头
          ctx.strokeStyle = ui.colors.threat;
          ctx.lineWidth = 1.5;
          ctx.setLineDash(ui.threatDash);
          ctx.beginPath();
          ctx.moveTo(srcCenter.x, srcCenter.y);
          ctx.lineTo(targetCenter.x, targetCenter.y);
          ctx.stroke();
          ctx.setLineDash([]);
          this._arrowHead(srcCenter, targetCenter, ui.colors.threat);
        }, this);

        // 威胁目标：虚线环，提示这格是被凑兵打击的对象
        var tgtCell = this._stateCells[t.target];
        var tgx = this.geo.ox + tgtCell.x * this.geo.cell;
        var tgy = this.geo.oy + tgtCell.y * this.geo.cell;
        ctx.strokeStyle = ui.colors.threat;
        ctx.lineWidth = 2;
        ctx.setLineDash(ui.threatDash);
        this._roundRect(tgx + 2, tgy + 2, this.geo.cell - 4, this.geo.cell - 4, 4);
        ctx.stroke();
        ctx.setLineDash([]);
      }, this);
    },

    _arrowHead: function (from, to, color) {
      var ctx = this.ctx;
      var angle = Math.atan2(to.y - from.y, to.x - from.x);
      var size = 7;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(to.x, to.y);
      ctx.lineTo(to.x - size * Math.cos(angle - Math.PI / 6), to.y - size * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(to.x - size * Math.cos(angle + Math.PI / 6), to.y - size * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    },

    /* 拖拽连线：dragPath 存并入顺序的格，末段从末格连到手指当前位置。 */
    _drawDragLine: function (state, selection) {
      if (!selection.dragActive) return;
      var ui = C.ui;
      var ctx = this.ctx;
      var path = selection.dragPath || [];
      if (!path.length) return;

      ctx.strokeStyle = this._factionColor(this._playerFactionId, state.factions);
      ctx.lineWidth = ui.dragLineWidth;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.globalAlpha = 0.85;

      var prev = null;
      path.forEach(function (index) {
        var c = this._center(index);
        if (!c) return;
        if (prev) {
          ctx.beginPath();
          ctx.moveTo(prev.x, prev.y);
          ctx.lineTo(c.x, c.y);
          ctx.stroke();
        }
        prev = c;
      }, this);

      // 末段跟随手指；手指尚未进入棋盘时停在末格中心，避免线飞出棋盘外。
      if (prev && this.pointer.active) {
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(this.pointer.x, this.pointer.y);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },

    /* 圆角路径：Canvas 原生无 roundRect 兼容旧内核时自己铺一条路径。 */
    _roundRect: function (x, y, w, h, r) {
      var ctx = this.ctx;
      r = Math.min(r, w / 2, h / 2);
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    },

    _drawBrackets: function (gx, gy, cell, color, len) {
      var ctx = this.ctx;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      var inset = 3;
      var x0 = gx + inset, y0 = gy + inset;
      var x1 = gx + cell - inset, y1 = gy + cell - inset;
      ctx.beginPath();
      // 左上
      ctx.moveTo(x0, y0 + len); ctx.lineTo(x0, y0); ctx.lineTo(x0 + len, y0);
      // 右上
      ctx.moveTo(x1 - len, y0); ctx.lineTo(x1, y0); ctx.lineTo(x1, y0 + len);
      // 左下
      ctx.moveTo(x0, y1 - len); ctx.lineTo(x0, y1); ctx.lineTo(x0 + len, y1);
      // 右下
      ctx.moveTo(x1 - len, y1); ctx.lineTo(x1, y1); ctx.lineTo(x1, y1 - len);
      ctx.stroke();
    }
  };

  WB.Render = Render;
})(window);
