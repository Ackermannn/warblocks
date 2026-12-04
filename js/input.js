/*
 * input.js — 表现层：指针/触屏 → 格下标 → 逻辑层拖拽 API。
 * 主路径走 beginDrag / dragEnter / dragEnd（契约 §4.7 定死签名）；
 * tapCell 是点击兜底：首都选择、点选/撤回兵源都走它。
 *
 * 指针分两类手势：
 * - 按下就起手成功 → 进入拖拽态，抬手走 dragEnd 结算；
 * - 起手被拒（最典型是首都期还没到玩家回合）→ 不进拖拽态，抬手时若位移小于
 *   tapSlop 就按一次点击走 tapCell，避免首都候选格点不动。
 * 拖拽期间锁死页面滚动回弹；拖出棋盘再拖回来不丢拖拽状态。
 */
(function (global) {
  'use strict';

  var WB = global.WB || (global.WB = {});
  WB.CONFIG = WB.CONFIG || {};

  var Input = {
    canvas: null,
    _dragging: false,
    _downIndex: null,
    _lastEntered: null,
    _moved: false,
    _downX: 0,
    _downY: 0,
    // 调兵模式下已选中的源格下标（纯交互态，不入存档/序列）。
    _moveSource: null,

    bind: function (canvas) {
      this.canvas = canvas;
      var self = this;

      canvas.addEventListener('pointerdown', function (e) { self._onDown(e); });
      canvas.addEventListener('pointermove', function (e) { self._onMove(e); });
      canvas.addEventListener('pointerup', function (e) { self._onUp(e); });
      canvas.addEventListener('pointercancel', function () { self._cancel(); });

      // touch-action:none 已在 CSS 声明；这里再拦一道默认行为，
      // 防止部分移动浏览器在拖拽途中触发滚动、回弹或双击缩放。
      canvas.addEventListener('touchstart', function (e) { e.preventDefault(); }, { passive: false });
      canvas.addEventListener('touchmove', function (e) { e.preventDefault(); }, { passive: false });
    },

    /* 当前行动模式：'move' 调兵 / 否则合击。模式态在 Main，纯会话不入存档。 */
    _isMoveMode: function () {
      return !!(WB.Main && typeof WB.Main.actionMode === 'function' && WB.Main.actionMode() === 'move');
    },

    /* 当前阶段：逻辑层缺席时返回 null，按可点击处理。 */
    _phase: function () {
      return (WB.Game && WB.Game.state) ? WB.Game.state.phase : null;
    },

    /* 阻断模态：开始 / 结算 / 设置面板打开时，棋盘点击一律静默忽略；
     * 首都说明卡是 pointer-events:none 的提示层，卡片外区域仍要能点选首都，故不在此列。 */
    _blockingModal: function () {
      var kind = WB.UI && WB.UI._panelKind;
      return kind === 'settings' || kind === 'start' || kind === 'over';
    },

    /* 按下：命中格才起手；起手高亮由逻辑层改 state 后 emit change，render 重绘。 */
    _onDown: function (e) {
      var hit = this.hitTest(e.clientX, e.clientY);
      this._downX = e.clientX;
      this._downY = e.clientY;
      this._moved = false;
      if (!hit) { this._downIndex = null; return; }
      if (this._blockingModal()) { this._downIndex = null; return; }

      this._downIndex = hit.index;
      this._lastEntered = hit.index;

      // 调兵模式不进入合击拖拽态：按下只记落点，抬手走调兵点选。
      if (this._isMoveMode()) return;

      var res = this._call('beginDrag', hit.index);
      // 起手被拒不进拖拽态，避免出现粘住的连线。
      if (res && res.ok === false) {
        // 阶段不对（首都期 / AI 回合 / 结算）不在这里抢文案：抬手时 tapCell 会给
        // 对应阶段的正确提示（如“请从三个候选格中选择首都”），这里弹“不是我的回合”是误导。
        var phaseReasons = { wrongPhase: 1, capitalPhase: 1, aiTurn: 1, gameOver: 1 };
        var phaseBlocked = phaseReasons[res.reason] || /回合|阶段/.test(res.message || '');
        if (!phaseBlocked) {
          var text = res.reason ? WB.UI.reasonHint(res.reason) : res.message;
          if (text) WB.UI.toast(text);
        }
        return;
      }

      this._dragging = true;
      this._updatePointer(e);
    },

    /* 拖动：更新手指位置供连线末段跟随；途经新格才上报 dragEnter，避免重复并入。 */
    _onMove: function (e) {
      this._updatePointer(e);
      if (!this._dragging) return;

      var dx = e.clientX - this._downX;
      var dy = e.clientY - this._downY;
      var slop = (WB.CONFIG.ui && WB.CONFIG.ui.tapSlop) || 10;
      if (dx * dx + dy * dy > slop * slop) this._moved = true;

      var hit = this.hitTest(e.clientX, e.clientY);
      var index = hit ? hit.index : null;
      if (index !== null && index !== this._lastEntered) {
        this._lastEntered = index;
        var res = this._call('dragEnter', index);
        // 并入被拒时按 reason 给一句提示；并入成功的变色由 change 事件触发重绘。
        if (res && !res.added && res.reason && WB.UI) {
          WB.UI.toast(WB.UI.reasonHint(res.reason));
        }
      }
    },

    /* 抬手：拖拽态走 dragEnd 结算；未进入拖拽态且位移很小，按点击走 tapCell。 */
    _onUp: function (e) {
      if (this._dragging) {
        this._dragging = false;
        WB.Render.pointer.active = false;

        var hit = this.hitTest(e.clientX, e.clientY);
        var index = hit ? hit.index : null;
        var res = this._call('dragEnd', index);
        this._handleDragEnd(res);
        this._resetTap();
        return;
      }

      // 点击兜底：按下与抬起几乎同点，视为一次点按。AI 行动中 / 已结算的棋盘静默忽略，
      // 不弹“不是我的回合”；首都期与玩家回合交给 tapCell 判定并上屏正确提示。
      var dx = e.clientX - this._downX;
      var dy = e.clientY - this._downY;
      var slop = (WB.CONFIG.ui && WB.CONFIG.ui.tapSlop) || 10;
      var phase = this._phase();
      var livePhase = phase !== 'aiTurn' && phase !== 'over' && !this._blockingModal();
      if (this._isMoveMode()) {
        if (livePhase) this._handleMoveTap(this._downIndex);
        this._resetTap();
        return;
      }
      if (this._downIndex !== null && livePhase && dx * dx + dy * dy <= slop * slop) {
        this._handleDragEnd(this._call('tapCell', this._downIndex));
      }
      this._resetTap();
    },

    /* 拖拽被中断（如来电切后台）：整盘取消，不留半截选中态。 */
    _cancel: function () {
      if (this._dragging) this._call('dragEnd', null);
      this._resetTap();
      this._moveSource = null;
      if (WB.Render) WB.Render.pointer.active = false;
    },

    _resetTap: function () {
      this._dragging = false;
      this._downIndex = null;
      this._lastEntered = null;
      this._moved = false;
    },

    /* 调兵模式点选：先点己方格选中，再点相邻己方格调兵；非法目标给具体提示，不静默。 */
    _handleMoveTap: function (index) {
      var phase = this._phase();
      if (phase !== 'player') {
        var guard = this._call('beginDrag', -1); // 借阶段守卫拿阶段提示
        if (guard && guard.message) WB.UI.toast(guard.message);
        return;
      }
      if (index === null || index === undefined) { this._moveSource = null; return; }
      var cell = WB.Game.state.cells[index];
      if (!cell) return;
      // 源格已失效（被夺走 / 回合切换）：清掉旧选中，按新点重新起手。
      var srcCell = WB.Game.state.cells[this._moveSource];
      if (!srcCell || srcCell.owner !== 0) { this._moveSource = null; this._call('clearSelection'); }
      // 未选源格：仅己方格可作为源，点敌方/空格给提示。
      if (this._moveSource === null) {
        if (cell.owner !== 0) { WB.UI.toast(WB.UI.reasonHint('notOwn')); return; }
        this._moveSource = index;
        this._call('selectSourceForMove', index);
        return;
      }
      // 再点当前源格：保持选中，不取消也不报错。
      if (index === this._moveSource) return;
      var res = this._call('moveTroop', this._moveSource, index);
      this._moveSource = null;
      if (res && res.type === 'moved') {
        this._call('clearSelection');
      } else if (res && res.reason) {
        // 目标非法：清源高亮并给可辨识提示（不相邻 / 非己方 / 次数已用等）。
        this._call('clearSelection');
        WB.UI.toast(WB.UI.reasonHint(res.reason));
        return;
      }
      if (res && res.message) WB.UI.toast(res.message);
      if (res && res.type === 'gameover' && WB.Game) WB.UI.showGameOver(WB.Game.snapshot());
    },

    /* 抬手结果：常规攻下不弹战报文案（翻色/数字/脉冲由 render 走）；
     * 稀疏事件叙事文案由逻辑层经 bus 的 toast 事件上屏；gameover 直接弹结算面板。 */
    _handleDragEnd: function (res) {
      if (!res) return;
      if (!res.combat && res.message && WB.UI) {
        WB.UI.toast(res.message);
      }
      if (res.type === 'gameover' && WB.Game) {
        WB.UI.showGameOver(WB.Game.snapshot());
      }
    },

    _updatePointer: function (e) {
      if (!WB.Render || !WB.Render.geometry()) return;
      var rect = this.canvas.getBoundingClientRect();
      WB.Render.pointer.x = e.clientX - rect.left;
      WB.Render.pointer.y = e.clientY - rect.top;
      WB.Render.pointer.active = true;
    },

    /* 统一兜底：逻辑层未接入（演示态）时静默返回，不抛错阻断交互。实参原样转发（moveTroop 需两个下标）。 */
    _call: function (method) {
      if (!WB.Game || typeof WB.Game[method] !== 'function') return null;
      return WB.Game[method].apply(WB.Game, Array.prototype.slice.call(arguments, 1));
    },

    /* 命中判定：按格中心归属——先按坐标折算行列，再校验是否落在该格矩形内；
     * 棋盘留白区一律判空，点空白不误判。返回 { index, x, y }（相对 canvas 逻辑像素）。 */
    hitTest: function (clientX, clientY) {
      var geo = WB.Render && WB.Render.geometry();
      if (!geo) return null;
      var rect = this.canvas.getBoundingClientRect();
      var x = clientX - rect.left;
      var y = clientY - rect.top;

      var col = Math.floor((x - geo.ox) / geo.cell);
      var row = Math.floor((y - geo.oy) / geo.cell);
      if (col < 0 || row < 0 || col >= geo.cols || row >= geo.rows) return null;

      // 二次确认点在格内（格中心半格半径内），留白边距不会被算成命中。
      var cx = geo.ox + col * geo.cell + geo.cell / 2;
      var cy = geo.oy + row * geo.cell + geo.cell / 2;
      if (Math.abs(x - cx) > geo.cell / 2 || Math.abs(y - cy) > geo.cell / 2) return null;

      return { index: row * geo.cols + col, x: x, y: y };
    }
  };

  WB.Input = Input;
})(window);
