/*
 * map.js —— 棋盘生成：130 格骨架、首都候选、各势力开局取格。
 * 开局取格规则（数值表 v2）：首都 + 全部有效一邻 + 二环 BFS 补足配额，BFS 保证与首都连通；
 * 换候选首都重落位上限 20 次，仍不足则按兜底格数落位。
 * 地图随机只吃 rngMap，AI 落位随机只吃 rngAI，两条子流互不干扰（契约 §0.7）。
 */
(function (global) {
  'use strict';

  global.WB = global.WB || {};

  const Map = {
    // 130 格骨架：owner=-1 为中立空地，troops/carry 清零，capital 标记后置。
    buildCells(cfg) {
      const cells = [];
      const total = cfg.board.cols * cfg.board.rows;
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
      return cells;
    },

    // 生成 count 个互离得比较开的首都候选：第一个随机，后续在抽样里取离已选集合最远的，
    // 避免三个候选挤在同一边，让玩家三选一时有真实的位置取舍。
    genCandidates(rng, count, cfg) {
      const total = cfg.board.cols * cfg.board.rows;
      const chosen = [rng.int(total)];
      while (chosen.length < count) {
        let best = -1;
        let bestScore = -1;
        const sampleSize = Math.min(24, total);
        for (let k = 0; k < sampleSize; k++) {
          const c = rng.int(total);
          if (chosen.indexOf(c) !== -1) continue;
          let d = Infinity;
          for (const cap of chosen) d = Math.min(d, this._manhattan(c, cap, cfg));
          if (d > bestScore) { bestScore = d; best = c; }
        }
        if (best !== -1) chosen.push(best);
      }
      return chosen;
    },

    // 开局落位：玩家首都固定为玩家所选，AI 势力依次挑离现有首都群最远的空地落位。
    setupFactions(state, playerCapital, rngMap, rngAI, cfg) {
      const cells = state.cells;
      const n = state.factions.length;
      const quotas = this._quotas(n, cfg);

      // id=0 是玩家，落所选首都。
      this._placeFaction(state, 0, playerCapital, quotas[0], rngMap, cfg);

      // 其余势力为 AI：首都从空地抽样里挑离已有首都群最远的，落位随机走 rngAI。
      for (let f = 1; f < n; f++) {
        const capital = this._pickAiCapital(cells, cfg, rngAI);
        this._placeFaction(state, f, capital, quotas[f], rngAI, cfg);
      }

      this._recalc(state);
    },

    // 按开局模式算各方配额。fixed6 是主流程；evenSplit 仅实验分支保留对照。
    _quotas(factionCount, cfg) {
      if (cfg.start.initialCellsMode === 'evenSplit') {
        return global.WB.Rules.evenSplitQuotas(factionCount, cfg);
      }
      return state_fixedQuota(factionCount, cfg);
    },

    // 单次落位：BFS 从首都向外按环序取空地，凑满配额即止；失败换候选重试。
    _placeFaction(state, factionId, fixedCapital, quota, rng, cfg) {
      const cells = state.cells;
      let best = { capital: -1, claimed: [] };
      for (let attempt = 0; attempt <= cfg.start.capitalRetry; attempt++) {
        let capital;
        if (attempt === 0 && fixedCapital != null && cells[fixedCapital].owner === -1) {
          capital = fixedCapital;
        } else {
          capital = this._pickAiCapital(cells, cfg, rng);
        }
        if (capital === -1) break;
        const claimed = this._bfsClaim(cells, capital, quota, cfg);
        if (claimed.length > best.claimed.length) best = { capital, claimed };
        if (claimed.length >= quota) break;
      }

      // 20 次重试仍不足时，按兜底格数落位；实际能占多少占多少，不硬凑。
      const list = best.claimed.slice(0, Math.max(quota, cfg.start.fallbackCells));
      for (const idx of list) {
        const c = cells[idx];
        c.owner = factionId;
        // 起手驻防兵力：数值表未单列开局驻军，这里先给一回合基础产出量，待砚哥定稿后回调。
        c.troops = cfg.growth.base;
        c.carry = 0;
        c.isCapital = (idx === best.capital);
      }
      return best.claimed;
    },

    // BFS 环序取空地：先首都，再一邻，再二环，保证与首都连通。
    _bfsClaim(cells, start, quota, cfg) {
      if (start === -1 || cells[start].owner !== -1) return [];
      const visited = new Set([start]);
      const queue = [start];
      const order = [start];
      while (queue.length > 0) {
        const cur = queue.shift();
        for (const nb of global.WB.Rules.neighbors(cur, cfg)) {
          if (!visited.has(nb) && cells[nb].owner === -1) {
            visited.add(nb);
            order.push(nb);
            queue.push(nb);
          }
        }
      }
      return order.slice(0, quota);
    },

    // AI 选首都：在空地里抽样，取离已有首都群曼哈顿距离最大的那格；没有参照首都时随机取一格。
    _pickAiCapital(cells, cfg, rng) {
      const empty = [];
      cells.forEach((c, i) => { if (c.owner === -1) empty.push(i); });
      if (empty.length === 0) return -1;

      const existing = [];
      cells.forEach((c, i) => { if (c.owner !== -1 && c.isCapital) existing.push(i); });

      const sampleSize = Math.min(24, empty.length);
      const sample = rng.shuffle(empty.slice()).slice(0, sampleSize);
      let best = -1;
      let bestD = -1;
      for (const c of sample) {
        let d = Infinity;
        for (const cap of existing) d = Math.min(d, this._manhattan(c, cap, cfg));
        if (existing.length === 0) d = sample.indexOf(c); // 首家无参照，抽样顺序即确定性次序
        if (d > bestD) { bestD = d; best = c; }
      }
      return best;
    },

    _manhattan(a, b, cfg) {
      const cols = cfg.board.cols;
      const ax = a % cols, ay = Math.floor(a / cols);
      const bx = b % cols, by = Math.floor(b / cols);
      return Math.abs(ax - bx) + Math.abs(ay - by);
    },

    _capitalOf(state) {
      const cell = state.cells.find(c => c.isCapital);
      return cell ? cell.i : -1;
    },

    _recalc(state) {
      for (const f of state.factions) { f.cellCount = 0; f.troopsTotal = 0; }
      for (const c of state.cells) {
        if (c.owner !== -1) {
          const f = state.factions[c.owner];
          f.cellCount += 1;
          f.troopsTotal += c.troops;
        }
      }
      for (const f of state.factions) f.alive = f.cellCount > 0;
    }
  };

  function state_fixedQuota(factionCount, cfg) {
    const out = [];
    for (let i = 0; i < factionCount; i++) out.push(cfg.start.fixedCells);
    return out;
  }

  global.WB.Map = Map;
})(typeof window !== 'undefined' ? window : globalThis);
