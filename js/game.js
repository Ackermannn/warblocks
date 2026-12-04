/*
 * game.js —— 对局状态机与对外 API（契约 §3/§4/§4.5/§4.6）。
 * 表现层只通过 WB.Game 的方法读写状态，订阅 WB.bus 事件，不直接改 state。
 * 拖拽与两点式点选共用同一个 _settleAttack 结算函数，禁止两份实现。
 */
(function (global) {
  'use strict';

  global.WB = global.WB || {};

  // ---------- 事件总线（契约 §5） ----------
  const bus = {
    _handlers: {},
    on(evt, fn) {
      (this._handlers[evt] = this._handlers[evt] || []).push(fn);
    },
    off(evt, fn) {
      if (!this._handlers[evt]) return;
      this._handlers[evt] = this._handlers[evt].filter(h => h !== fn);
    },
    emit(evt, payload) {
      const list = this._handlers[evt];
      if (!list) return;
      for (const fn of list.slice()) fn(payload);
    }
  };
  global.WB.bus = bus;

  const Rules = global.WB.Rules;
  const Map = global.WB.Map;
  const AI = global.WB.AI;

  const PLAYER_ID = 0;
  const LOG_LIMIT = 200;

  const Game = {
    state: null,
    _rngMap: null,
    _rngAI: null,
    _ops: [],
    _aiQueue: [],
    _history: [],
    // 调兵每回合限 1 次：纯内存标记，不进快照与存档序列，endTurn / newGame 时复位。
    _movedThisTurn: false,
    _settings: null,
    // 文案槽位去重标记：纯内存态，不进 state 快照、不进存档序列，重放/换局各自重建。
    _copyFired: null,
    _lastCopyNotices: [],

    // ---------- 建局 ----------

    // 建一局：只搭骨架与首都候选，phase='capital'，等玩家选首都。
    newGame(seed) {
      const cfg = global.WB.CONFIG;
      const n = cfg.faction.count;
      const seedNorm = (typeof seed === 'number' && isFinite(seed)) ? seed >>> 0 : 0;

      // 地图流与 AI 流从同一主种子派生，互不干扰（契约 §0.7）。
      const master = global.WB.RNG.create(seedNorm);
      this._rngMap = master.derive('map');
      this._rngAI = master.derive('ai');

      // 敌方启用集：名池/色板同下标 slice(0, count-1)，预留第 4 家不被单独前移补位。
      const aiNames = cfg.faction.names.slice(0, n - 1);
      const aiColors = cfg.faction.colors.slice(0, n - 1);
      const factions = [];
      for (let i = 0; i < n; i++) {
        const isPlayer = i === PLAYER_ID;
        factions.push({
          id: i,
          // 玩家色名走独立 player 字段，不占池位；敌方按 id-1 在启用集内同下标取。
          name: isPlayer ? cfg.player.name : aiNames[i - 1],
          color: isPlayer ? cfg.player.color : aiColors[i - 1],
          isPlayer,
          alive: true,
          cellCount: 0,
          troopsTotal: 0,
          isPublicEnemy: false
        });
      }

      this.state = {
        seed: seedNorm,
        turn: 1,
        maxTurn: cfg.turn.max,
        phase: 'capital',
        factions,
        cells: Map.buildCells(cfg),
        selection: { sources: [], dragActive: false, dragPath: [] },
        threats: [],
        publicEnemy: null,
        log: [],
        winner: null,
        candidates: Map.genCandidates(this._rngMap, 3, cfg)
      };

      this._ops = [];
      this._aiQueue = [];
      this._history = [];
      this._movedThisTurn = false;
      this._copyFired = {};
      this._lastCopyNotices = [];
      this._settings = {
        initialCellsMode: cfg.start.initialCellsMode,
        comboForAI: cfg.combo.forAI
      };

      bus.emit('change', this.snapshot());
    },

    // 玩家选完首都：落位 AI、发牌，phase 转 'player'。
    startWithCapital(index) {
      const st = this.state;
      if (!st || st.phase !== 'capital') return;
      if (st.candidates.indexOf(index) === -1) return;

      this._record({ type: 'capital', index });
      Map.setupFactions(st, index, this._rngMap, this._rngAI, global.WB.CONFIG);
      st.phase = 'player';
      this._log('首都已定，回合 1 开始');
      bus.emit('turnStart', { turn: st.turn });
      bus.emit('change', this.snapshot());
    },

    // ---------- 拖拽交互（契约 §4.5 / §4.7） ----------

    // 低兵提示：文案走 CONFIG.copy，{n} 填 attack.minAttackTroops，业务层不写死中文串。
    _lowTroopsMsg(cfg) {
      const tpl = cfg.copy && cfg.copy.hintTroopsLow;
      if (!tpl) return '';
      return tpl.replace('{n}', String(cfg.attack.minAttackTroops));
    },

    // 起手：按在己方格上，入首源，进入拖拽状态。
    // 仅在玩家回合、目标为己方格、且兵力达到出兵下限时返回 begun。
    beginDrag(index) {
      const st = this.state;
      if (!this._inBoard(index)) {
        return { ok: false, type: 'invalid', message: '格子下标越界', sources: [], affected: [] };
      }
      if (!st || st.phase !== 'player') {
        const g = this._phaseGuard(st);
        return { ok: false, type: 'ignored', reason: g.reason, message: g.message, sources: [], affected: [] };
      }
      const cfg = global.WB.CONFIG;
      const cell = st.cells[index];
      if (cell.owner !== PLAYER_ID) {
        return { ok: false, type: 'invalid', message: '只能从自己的格子起手', sources: [], affected: [] };
      }
      if (!Rules.canSourceAttack(cell.troops, cfg)) {
        return { ok: false, type: 'invalid', message: this._lowTroopsMsg(cfg), sources: [], affected: [] };
      }
      st.selection = { sources: [index], dragActive: true, dragPath: [index] };
      bus.emit('change', this.snapshot());
      return {
        ok: true,
        type: 'begun',
        message: '滑过相邻己方格可合击，或拖到相邻敌格进攻',
        sources: [index],
        affected: [index]
      };
    },

    // 拖拽途经某格。己方且通过并入校验才并入；reason 供表现层区分拒绝原因，added 做当场高亮。
    dragEnter(index) {
      const st = this.state;
      if (!st || st.phase !== 'player') {
        const g = this._phaseGuard(st);
        return { ok: false, type: 'ignored', added: false, reason: g.reason, message: g.message, sources: [] };
      }
      if (!st.selection.dragActive) {
        // 非拖拽态不隐式起手（契约 §4.7）。
        return { ok: false, type: 'ignored', added: false, reason: '', message: '', sources: st.selection.sources.slice() };
      }
      if (!this._inBoard(index)) {
        return { ok: false, type: 'rejected', added: false, reason: 'notOwn', message: '目标格越界', sources: st.selection.sources.slice() };
      }
      const cfg = global.WB.CONFIG;
      const cell = st.cells[index];
      if (cell.owner !== PLAYER_ID) {
        return { ok: false, type: 'rejected', added: false, reason: 'notOwn', message: '只能并入己方格', sources: st.selection.sources.slice() };
      }
      const sel = st.selection;
      if (sel.sources.indexOf(index) !== -1) {
        return { ok: false, type: 'rejected', added: false, reason: 'same', message: '该格已在兵源中', sources: sel.sources.slice() };
      }
      if (sel.sources.length >= cfg.combo.maxSources) {
        return { ok: false, type: 'rejected', added: false, reason: 'full', message: '兵源已达上限', sources: sel.sources.slice() };
      }
      // 并入校验：默认要求与路径末格相邻；开关关掉后不在途中校验，留到抬手时统一对目标校验。
      if (cfg.combo.joinRequiresAdjacency) {
        const last = sel.dragPath[sel.dragPath.length - 1];
        if (!Rules.isAdjacent(last, index, cfg)) {
          return { ok: false, type: 'rejected', added: false, reason: 'notAdjacent', message: '只能并入相邻己方格', sources: sel.sources.slice() };
        }
      }
      sel.sources.push(index);
      sel.dragPath.push(index);
      bus.emit('change', this.snapshot());
      return {
        ok: true,
        type: 'joined',
        added: true,
        reason: '',
        message: '已并入兵源，继续拖到相邻敌格进攻',
        sources: sel.sources.slice(),
        affected: [index]
      };
    },

    // 抬手：相邻敌格 → 结算；同一格 → 粘着选中；其余任何位置（含棋盘外 null）→ 整盘取消。
    dragEnd(index) {
      const st = this.state;
      if (!st) {
        return { ok: false, type: 'invalid', message: '对局尚未开始', sources: [], target: null, combat: null, affected: [] };
      }
      if (st.phase !== 'player') {
        const g = this._phaseGuard(st);
        return { ok: false, type: 'ignored', reason: g.reason, message: g.message, sources: [], target: this._inBoard(index) ? index : null, combat: null, affected: [] };
      }
      const sel = st.selection;
      if (!sel.dragActive) {
        return { ok: false, type: 'ignored', message: '', sources: sel.sources.slice(), target: this._inBoard(index) ? index : null, combat: null, affected: [] };
      }
      const sources = sel.sources.slice();

      // 零位移点击：按下即抬起同一格，转粘着选中，等价于两点式兜底。
      if (sources.length === 1 && sources[0] === index) {
        st.selection = { sources, dragActive: false, dragPath: [] };
        bus.emit('change', this.snapshot());
        return {
          ok: true,
          type: 'selected',
          message: '已选中，点相邻敌格进攻',
          sources,
          target: index,
          combat: null,
          affected: sources
        };
      }

      // 棋盘外抬起或越界：整盘取消，不做半截结算。
      if (!this._inBoard(index)) {
        this._clearSelection();
        bus.emit('change', this.snapshot());
        return { ok: false, type: 'cancelled', message: '已取消选择', sources: [], target: null, combat: null, affected: [] };
      }

      const cfg = global.WB.CONFIG;
      const cell = st.cells[index];
      const adjacent = sources.some(s => Rules.isAdjacent(s, index, cfg));
      const canAttack = cell.owner !== PLAYER_ID && adjacent;

      if (canAttack) {
        const result = this._settleAttack(sources, index, PLAYER_ID);
        if (result.invalid) {
          this._clearSelection();
          bus.emit('change', this.snapshot());
          return {
            ok: false, type: 'invalid', message: result.message,
            sources: [], target: index, combat: null, copyNotices: [], affected: result.affected
          };
        }
        this._clearSelection();
        this._record({ type: 'drag', from: sources[0], joined: sources.slice(1), to: index });
        bus.emit('change', this.snapshot());
        const type = st.phase === 'over' ? 'gameover' : 'attacked';
        return {
          ok: true,
          type,
          message: result.message,
          sources: [],
          target: index,
          combat: result.combat,
          copyNotices: result.copyNotices,
          affected: result.affected
        };
      }

      // 落在己方格（含已在 sources 里的那格）：不清空，转 dragActive:false 的粘着选中，保留源。
      // 边界：手势语义这轮不改——拖到己方格＝加源，不做调兵/合并驻军。
      if (cell.owner === PLAYER_ID) {
        st.selection = { sources, dragActive: false, dragPath: [] };
        bus.emit('change', this.snapshot());
        return {
          ok: true,
          type: 'selected',
          message: '已选 ' + sources.length + ' 源，点相邻敌格进攻',
          sources,
          target: index,
          combat: null,
          affected: sources
        };
      }

      // 空白、非相邻敌格：整个选择取消，源格兵力一格不动。
      this._clearSelection();
      bus.emit('change', this.snapshot());
      return { ok: false, type: 'cancelled', message: '已取消选择', sources: [], target: index, combat: null, affected: [] };
    },

    // ---------- 兜底两点式（与拖拽共用结算） ----------

    tapCell(index) {
      const st = this.state;
      if (!st) return { ok: false, type: 'ignored', message: '对局尚未开始', affected: [] };
      if (!this._inBoard(index)) {
        return { ok: false, type: 'invalid', message: '格子下标越界', affected: [] };
      }

      // 首都选择期
      if (st.phase === 'capital') {
        if (st.candidates.indexOf(index) !== -1) {
          this.startWithCapital(index);
          return { ok: true, type: 'capitalChosen', message: '首都已定', affected: [index] };
        }
        return { ok: false, type: 'invalid', message: '请从三个候选格中选择首都', affected: [] };
      }

      if (st.phase !== 'player') {
        const g = this._phaseGuard(st);
        return { ok: false, type: 'ignored', reason: g.reason, message: g.message, affected: [] };
      }

      const cfg = global.WB.CONFIG;
      const cell = st.cells[index];
      const sel = st.selection;

      if (cell.owner === PLAYER_ID) {
        const pos = sel.sources.indexOf(index);
        if (pos !== -1) {
          // 再点已选源格：移除该源；剩 0 回空闲。
          sel.sources.splice(pos, 1);
          sel.dragPath = sel.dragPath.filter(p => p !== index);
          this._record({ type: 'tap', index });
          bus.emit('change', this.snapshot());
          return { ok: true, type: 'sourceRemoved', message: sel.sources.length === 0 ? '已撤回全部兵源' : '已撤回一个兵源', affected: [index] };
        }
        if (sel.sources.length >= cfg.combo.maxSources) {
          return { ok: false, type: 'ignored', message: '兵源已达上限', affected: [] };
        }
        if (!Rules.canSourceAttack(cell.troops, cfg)) {
          return { ok: false, type: 'invalid', message: this._lowTroopsMsg(cfg), affected: [index] };
        }
        sel.sources.push(index);
        sel.dragPath.push(index);
        this._record({ type: 'tap', index });
        bus.emit('change', this.snapshot());
        return { ok: true, type: 'sourceSelected', message: sel.sources.length === 1 ? '再点相邻敌格进攻，或滑过另一己方格合击' : '已选两个兵源，点相邻敌格进攻', affected: [index] };
      }

      // 中立空地：与兵源相邻则按目标占领；不相邻视为点空，整盘取消选择。
      if (cell.owner === -1) {
        if (sel.sources.length === 0) {
          return { ok: false, type: 'invalid', message: '先点一个己方格出兵', affected: [] };
        }
        if (!sel.sources.some(s => Rules.isAdjacent(s, index, cfg))) {
          this._clearSelection();
          bus.emit('change', this.snapshot());
          return { ok: false, type: 'cancelled', message: '已取消选择', affected: [] };
        }
      } else {
        // 敌方目标格
        if (sel.sources.length === 0) {
          return { ok: false, type: 'invalid', message: '先点一个己方格出兵', affected: [] };
        }
        const adjacent = sel.sources.some(s => Rules.isAdjacent(s, index, cfg));
        if (!adjacent) {
          return { ok: false, type: 'invalid', message: '只能进攻与兵源相邻的目标', affected: [] };
        }
      }
      this._pushHistory();
      const result = this._settleAttack(sel.sources.slice(), index, PLAYER_ID);
      if (result.invalid) {
        this._clearSelection();
        bus.emit('change', this.snapshot());
        return this._attackReply(result);
      }
      this._clearSelection();
      this._record({ type: 'tap', index });
      bus.emit('change', this.snapshot());
      return this._attackReply(result);
    },

    // 调兵（合并驻军，契约 §4.10）：仅玩家回合；源/目标均己方且四邻接；每回合限 1 次。
    // 源格兵力全部转入目标格，目标封顶 growth.cap，溢出退回源格（两格总数守恒、不蒸发）；
    // 源格清零后仍归我方。不进入 resolveAttack 胜判链路；操作记入存档序列供重放。
    moveTroop(fromIndex, toIndex) {
      const st = this.state;
      if (!st || st.phase !== 'player') {
        const g = this._phaseGuard(st);
        return { ok: false, type: 'invalid', reason: g.reason, message: g.message, affected: [] };
      }
      const cfg = global.WB.CONFIG;
      if (!this._inBoard(fromIndex) || !this._inBoard(toIndex)) {
        return { ok: false, type: 'invalid', message: '格子下标越界', affected: [] };
      }
      if (fromIndex === toIndex) {
        return { ok: false, type: 'invalid', reason: 'same', message: '源格与目标格是同一格', affected: [fromIndex] };
      }
      const src = st.cells[fromIndex];
      const dst = st.cells[toIndex];
      if (src.owner !== PLAYER_ID || dst.owner !== PLAYER_ID) {
        return { ok: false, type: 'invalid', reason: 'notOwn', message: '源格与目标格都必须是己方格', affected: [fromIndex, toIndex] };
      }
      if (!Rules.isAdjacent(fromIndex, toIndex, cfg)) {
        return { ok: false, type: 'invalid', reason: 'notAdjacent', message: '两格必须四邻接', affected: [fromIndex, toIndex] };
      }
      if (this._movedThisTurn) {
        return { ok: false, type: 'invalid', reason: 'oncePerTurn', message: '本回合已调过兵', affected: [fromIndex, toIndex] };
      }
      if (src.troops <= 0) {
        return { ok: false, type: 'invalid', reason: 'empty', message: '源格没有兵力可调', affected: [fromIndex] };
      }

      const cap = cfg.growth.cap;
      const total = src.troops + dst.troops;
      const afterDst = Math.min(cap, total);
      const afterSrc = total - afterDst;

      this._pushHistory();
      dst.troops = afterDst;
      src.troops = afterSrc;
      this._movedThisTurn = true;
      this._record({ type: 'moveTroop', from: fromIndex, to: toIndex });
      this._recalcStats();
      this._log('调兵：' + fromIndex + ' → ' + toIndex);
      bus.emit('change', this.snapshot());
      return { ok: true, type: 'moved', message: '驻军已合并', sources: [fromIndex], affected: [fromIndex, toIndex] };
    },

    // ---------- AI 节拍 ----------

    // 推进一步 AI：一个势力出一次手。done=true 表示本轮 AI 全部动完，由表现层调 endTurn。
    aiStep() {
      const st = this.state;
      if (!st || st.phase === 'over') return { done: true, factionId: null, action: null };

      if (this._aiQueue.length === 0) {
        this._aiQueue = st.factions.filter(f => !f.isPlayer && f.alive).map(f => f.id);
      }
      if (this._aiQueue.length === 0) return { done: true, factionId: null, action: null };

      const factionId = this._aiQueue.shift();
      st.phase = 'aiTurn';
      const action = AI.pickAction(st, factionId, global.WB.CONFIG);
      if (action) {
        this._settleAttack(action.sources, action.target, factionId);
        // 合击（双源及以上）留一条威胁标记，供界面画角标与连线（契约 §4.6）。
        if (action.sources.length >= 2) {
          st.threats.push({ factionId, sources: action.sources.slice(), target: action.target, turn: st.turn });
        }
        this._checkElimination();
      }
      const done = this._aiQueue.length === 0;
      bus.emit('change', this.snapshot());
      return { done, factionId, action };
    },

    // ---------- 回合收尾 ----------

    endTurn() {
      const st = this.state;
      if (!st) return { ok: false, type: 'ignored', reason: 'wrongPhase', message: '对局尚未开始' };
      // 合法入口只有 player（玩家收尾）与 aiTurn（AI 一轮结束后收尾）；其余阶段一律忽略。
      if (st.phase === 'over') return { ok: false, type: 'ignored', reason: 'gameOver', message: '这局已经结束' };
      if (st.phase === 'capital') return { ok: false, type: 'ignored', reason: 'capitalPhase', message: '请先从三个高亮候选格里选一个首都' };

      this._evaluatePublicEnemy();

      // 增长按各势力当前格数算阻尼，逐格走方案乙整数取整。
      for (const cell of st.cells) {
        if (cell.owner !== -1) {
          Rules.applyGrowth(cell, st.factions[cell.owner].cellCount, global.WB.CONFIG);
        }
      }
      this._recalcStats();

      st.turn += 1;
      this._movedThisTurn = false;

      if (st.turn > st.maxTurn) {
        this._finishByScore();
      } else if (!this._checkElimination()) {
        st.phase = 'player';
        bus.emit('turnStart', { turn: st.turn });
      }
      bus.emit('change', this.snapshot());
      return { ok: true, type: 'turnEnded' };
    },

    // ---------- 快照 / 回放 / 撤销 ----------

    // 只读深拷贝：表现层所有绘制只吃这个快照，不回写 state。
    // newGame 之前 state 为空，这里返回合法空壳（phase='idle'、130 格全中立、factions 空），
    // 避免表现层拿到 null 后读 snap.phase 直接抛 TypeError。
    snapshot() {
      if (!this.state) return this._idleShell();
      return JSON.parse(JSON.stringify(this.state));
    },

    _idleShell() {
      const cfg = global.WB.CONFIG;
      const total = cfg.board.cols * cfg.board.rows;
      const cells = [];
      for (let i = 0; i < total; i++) {
        cells.push({
          i,
          x: i % cfg.board.cols,
          y: Math.floor(i / cfg.board.cols),
          owner: -1,
          troops: 0,
          carry: 0,
          isCapital: false
        });
      }
      return {
        seed: 0,
        turn: 1,
        maxTurn: cfg.turn.max,
        phase: 'idle',
        factions: [],
        cells,
        selection: { sources: [], dragActive: false, dragPath: [] },
        threats: [],
        publicEnemy: null,
        log: [],
        winner: null,
        candidates: []
      };
    },

    // 本回合调兵是否已用（纯内存态，不进快照/存档）；供 HUD 置灰与提示。
    moveUsedThisTurn() { return !!this._movedThisTurn; },

    // 公开清选中：调兵成功后清掉源格高亮。
    clearSelection() { this._clearSelection(); bus.emit('change', this.snapshot()); },

    // 调兵模式下点选源格：只摆选中高亮，不进入合击拖拽态（表现层选中，规则层不改归属）。
    selectSourceForMove(index) {
      if (!this.state || this.state.phase !== 'player') return;
      this.state.selection = { sources: [index], dragActive: false, dragPath: [] };
      bus.emit('change', this.snapshot());
    },

    // 已记录的玩家操作序列（存档用）。
    getOps() { return this._ops.slice(); },
    getSettings() { return JSON.parse(JSON.stringify(this._settings)); },

    // 最近一次结算产生的文案通知（只读；内存态，不进快照与存档序列）。
    lastCopyNotices() { return this._lastCopyNotices.slice(); },

    canUndo() { return this._history.length > 0; },

    // 回退一步玩家操作：弹出上一份快照与操作序列。撤销不影响确定性，被撤掉的操作不再进存档。
    undo() {
      if (!this.state) return { ok: false, type: 'ignored', reason: 'wrongPhase', message: '对局尚未开始' };
      if (this.state.phase !== 'player') {
        const g = this._phaseGuard(this.state);
        return { ok: false, type: 'ignored', reason: g.reason, message: g.message };
      }
      const prev = this._history.pop();
      if (!prev) return { ok: false, type: 'ignored', reason: 'wrongPhase', message: '没有可撤销的操作' };
      this.state = prev.state;
      this._ops = prev.ops;
      bus.emit('change', this.snapshot());
      return { ok: true, type: 'undone' };
    },

    // ---------- 内部实现 ----------

    _stateForPlay() {
      const st = this.state;
      return st && st.phase === 'player' ? st : null;
    },

    // 非玩家阶段的统一守卫：按当前阶段给 reason 与中文提示，避免通用文案掩盖真实阶段。
    // 新增 reason：capitalPhase / aiTurn / gameOver；其余异常状态回退 wrongPhase。
    _phaseGuard(st) {
      if (!st) return { reason: 'wrongPhase', message: '对局尚未开始' };
      switch (st.phase) {
        case 'capital': return { reason: 'capitalPhase', message: '请先从三个高亮候选格里选一个首都' };
        case 'aiTurn': return { reason: 'aiTurn', message: '等对手行动结束' };
        case 'over': return { reason: 'gameOver', message: '这局已经结束' };
        default: return { reason: 'wrongPhase', message: '当前阶段不可操作' };
      }
    },

    // 下标合法性：必须是 0..总格数-1 的整数；null/浮点/越界一律按非法处理（契约 §4.7）。
    _inBoard(index) {
      const total = global.WB.CONFIG.board.cols * global.WB.CONFIG.board.rows;
      return Number.isInteger(index) && index >= 0 && index < total;
    },

    // 稀疏事件文案：每槽每势力每局最多触发一次；模板只从 CONFIG.copy 取，占位符仅 {name}/{n}。
    // 去重标记存内存（this._copyFired），不写进 state、不进存档序列，换局/重放时随实例重建。
    _fireCopy(slot, factionId, ctx) {
      const cfg = global.WB.CONFIG;
      const fired = this._copyFired[slot] || (this._copyFired[slot] = {});
      if (fired[factionId]) return null;
      const tpl = (cfg.copy.slots[slot] || {})[factionId];
      if (!tpl) return null;
      const faction = this.state.factions[factionId];
      const name = faction ? faction.name : '';
      const n = ctx && ctx.n != null ? ctx.n : '';
      const text = tpl.replace('{name}', name).replace('{n}', String(n));
      fired[factionId] = true;
      bus.emit('toast', text);
      return { slot, factionId, text };
    },

    // 结算后按槽位判定触发：S1 首攻 / S2 破防（成功占领）/ S3 合击（双源及以上）/ S4 危局。
    _collectCopyNotices(sources, attackerId, won) {
      const cfg = global.WB.CONFIG;
      const notices = [];
      const push = (slot, fid, ctx) => {
        const notice = this._fireCopy(slot, fid, ctx);
        if (notice) notices.push(notice);
      };
      push('S1', attackerId);
      if (sources.length >= 2) push('S3', attackerId);
      if (won) push('S2', attackerId);
      for (const f of this.state.factions) {
        if (f.alive && f.cellCount <= cfg.copy.dangerCells) push('S4', f.id, { n: f.cellCount });
      }
      this._lastCopyNotices = notices;
      return notices;
    },

    // 拖拽/点选共用的唯一结算路径。返回 { win, message, affected, combat, copyNotices }。
    // combat 结构按契约 §4.7 定死，dragEnd 原样回传给表现层。
    _settleAttack(sources, target, attackerId) {
      const st = this.state;
      const cfg = global.WB.CONFIG;
      const cells = st.cells;

      let total = 0;
      const commits = [];
      for (const s of sources) {
        const amt = Rules.attackAmount(cells[s].troops, cfg);
        if (amt > 0) { total += amt; commits.push({ s, amt }); }
      }

      // 胜判前置硬条件：attack_total 低于出兵下限直接拒绝，禁止进入结算（源格/目标格一格不动）。
      if (total < Rules.minAttackTotal(cfg)) {
        return { win: false, invalid: true, message: '兵力不足，无法出兵', affected: sources.concat([target]), combat: null, copyNotices: [] };
      }

      const dst = cells[target];
      const defenderId = dst.owner;
      const defendBefore = dst.troops;
      const res = Rules.resolveAttack(total, dst.troops, cfg);
      const affected = sources.concat([target]);

      if (res.win) {
        for (const c of commits) cells[c.s].troops -= c.amt;
        dst.owner = attackerId;
        dst.troops = res.garrison;
        dst.carry = 0;
        dst.isCapital = false; // 被占领格不继承原首都标记
        this._recalcStats();
        const combat = {
          attackerId,
          defenderId,
          sources: sources.slice(),
          attackTotal: total,
          defend: defendBefore,
          won: true,
          garrison: res.garrison,
          captured: true,
          defendersLeft: dst.troops
        };
        const copyNotices = this._collectCopyNotices(sources, attackerId, true);
        return { win: true, message: '占领成功', affected, combat, copyNotices };
      }

      // 进攻未果：攻方交出的兵力损耗；守方按损耗削兵，owned 格至少留保底兵。
      for (const c of commits) cells[c.s].troops -= c.amt;
      if (dst.owner !== -1) {
        dst.troops = Math.max(cfg.attack.minGarrison, dst.troops - total);
      }
      this._recalcStats();
      const combat = {
        attackerId,
        defenderId,
        sources: sources.slice(),
        attackTotal: total,
        defend: defendBefore,
        won: false,
        garrison: 0,
        captured: false,
        defendersLeft: dst.troops
      };
      const copyNotices = this._collectCopyNotices(sources, attackerId, false);
      return { win: false, message: '进攻未果', affected, combat, copyNotices };
    },

    _attackReply(result) {
      const st = this.state;
      if (result.invalid) {
        return { ok: false, type: 'invalid', message: result.message, affected: result.affected, combat: null, copyNotices: [] };
      }
      const type = st.phase === 'over' ? 'gameover' : 'attacked';
      return {
        ok: true,
        type,
        message: result.message,
        affected: result.affected,
        combat: result.combat,
        copyNotices: result.copyNotices
      };
    },

    _clearSelection() {
      this.state.selection = { sources: [], dragActive: false, dragPath: [] };
    },

    _evaluatePublicEnemy() {
      const st = this.state;
      const cfg = global.WB.CONFIG;
      const threshold = Rules.publicEnemyThreshold(st.factions.length, cfg);
      let enemy = null;
      for (const f of st.factions) {
        f.isPublicEnemy = f.alive && f.cellCount >= threshold;
        if (f.isPublicEnemy && !enemy) enemy = { factionId: f.id, sinceTurn: st.turn };
      }
      st.publicEnemy = enemy;

      // 威胁标记按 aiMarkTurns 过期：早于 当前回合 - 标记保留回合数 的条目清掉。
      st.threats = st.threats.filter(t => t.turn >= st.turn - cfg.combo.aiMarkTurns);
    },

    _recalcStats() {
      const st = this.state;
      for (const f of st.factions) { f.cellCount = 0; f.troopsTotal = 0; }
      for (const c of st.cells) {
        if (c.owner !== -1) {
          const f = st.factions[c.owner];
          f.cellCount += 1;
          f.troopsTotal += c.troops;
        }
      }
      for (const f of st.factions) f.alive = f.cellCount > 0;
    },

    // 灭国判定：只剩一家存活即结束。返回 true 表示对局已结束。
    _checkElimination() {
      const st = this.state;
      const alive = st.factions.filter(f => f.alive);
      if (alive.length <= 1) {
        st.winner = alive.length === 1 ? alive[0].id : null;
        st.phase = 'over';
        bus.emit('gameover', { winner: st.winner });
        bus.emit('change', this.snapshot());
        return true;
      }
      return false;
    },

    // 打满回合未灭国：按 turn.tiebreak 顺序（格数 → 总兵力 → id）定胜者（契约 §4.8）。
    _finishByScore() {
      const st = this.state;
      const cfg = global.WB.CONFIG;
      const alive = st.factions.filter(f => f.alive);
      if (alive.length === 0) {
        st.winner = null;
        st.phase = 'over';
        bus.emit('gameover', { winner: null });
        bus.emit('change', this.snapshot());
        return;
      }

      const winner = alive.reduce((a, b) => this._tiebreakBetter(b, a, cfg.turn.tiebreak) ? b : a, alive[0]);

      // 记录是凭哪一项领先的：格数压过所有家算凭格数；格数打平的人里兵力更高算凭兵力；再否则比编号。
      const winsOnCells = alive.every(f => f.id === winner.id || winner.cellCount > f.cellCount);
      const tiedOnCells = alive.filter(f => f.id !== winner.id && f.cellCount === winner.cellCount);
      const winsOnTroops = tiedOnCells.every(f => winner.troopsTotal > f.troopsTotal);
      const criterion = winsOnCells ? '格数' : (winsOnTroops ? '兵力' : '编号');

      st.winner = winner.id;
      st.phase = 'over';
      this._log('回合数用尽，' + winner.name + ' 凭' + criterion + '领先获胜（' +
        winner.cellCount + ' 格 / ' + winner.troopsTotal + ' 兵）');
      bus.emit('gameover', { winner: st.winner });
      bus.emit('change', this.snapshot());
    },

    // 按 tiebreak 顺序比较两方：a 优于 b 返回 true。id 平手时取小者，其余项取大者。
    _tiebreakBetter(a, b, tiebreak) {
      for (const key of tiebreak) {
        if (key === 'id') {
          if (a.id < b.id) return true;
          if (a.id > b.id) return false;
        } else {
          if (a[key] > b[key]) return true;
          if (a[key] < b[key]) return false;
        }
      }
      return false;
    },

    _record(op) {
      this._ops.push(op);
    },

    _log(text) {
      const st = this.state;
      st.log.push({ turn: st.turn, text });
      if (st.log.length > LOG_LIMIT) st.log.shift();
    }
  };

  // 撤销用：在一次会改变状态的玩家操作前存快照；undo 弹出上一份快照与操作序列。
  Game._pushHistory = function () {
    this._history.push({ state: this.snapshot(), ops: this._ops.slice() });
  };

  global.WB.Game = Game;
})(typeof window !== 'undefined' ? window : globalThis);
