/*
 * input.js — 表现层：指针/触屏 → 格下标 → 逻辑层拖拽 API。
 * 主路径走 beginDrag / dragEnter / dragEnd（契约 §4.7 定死签名）；
 * tapCell 为兜底两点式，保留给桌面鼠标与无障碍场景，本文件不主动调用。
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

    /* 按下：命中格才起手；起手高亮由逻辑层改 state 后 emit change，render 重绘。 */
    _onDown: function (e) {
      var hit = this.hitTest(e.clientX, e.clientY);
      this._downX = e.clientX;
      this._downY = e.clientY;
      this._moved = false;
      if (!hit) return;

      this._downIndex = hit.index;
      this._lastEntered = hit.index;

      var res = this._call('beginDrag', hit.index);
      // 逻辑层拒绝起手（点在不可选格上）就不进入拖拽态，避免出现粘住的连线。
      // 原因优先按 reason 映射成中文提示；逻辑层只给 message 时退回 message 原文。
      if (res && res.ok === false) {
        var text = res.reason ? WB.UI.reasonHint(res.reason) : res.message;
        if (text) WB.UI.toast(text);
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

    /* 抬手：落在哪格交给 dragEnd 统一结算；落在棋盘外按取消处理。 */
    _onUp: function (e) {
      if (!this._dragging) return;
      this._dragging = false;
      WB.Render.pointer.active = false;

      var hit = this.hitTest(e.clientX, e.clientY);
      var index = hit ? hit.index : null;
      var res = this._call('dragEnd', index);
      this._handleDragEnd(res);

      this._downIndex = null;
      this._lastEntered = null;
      this._moved = false;
    },

    /* 拖拽被中断（如来电切后台）：整盘取消，不留半截选中态。 */
    _cancel: function () {
      if (this._dragging) this._call('dragEnd', null);
      this._dragging = false;
      this._downIndex = null;
      this._lastEntered = null;
      this._moved = false;
      if (WB.Render) WB.Render.pointer.active = false;
    },

    /* 抬手结果：战报优先上屏；gameover 直接弹结算面板。 */
    _handleDragEnd: function (res) {
      if (!res) return;
      if (res.combat && WB.UI) {
        WB.UI.toast(WB.UI.combatText(res.combat));
      } else if (res.message && WB.UI) {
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

    /* 统一兜底：逻辑层未接入（演示态）时静默返回，不抛错阻断交互。 */
    _call: function (method, index) {
      if (!WB.Game || typeof WB.Game[method] !== 'function') return null;
      return WB.Game[method](index);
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
