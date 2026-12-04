/*
 * ai.js —— 纯启发式打分，选一个势力的下一次行动。
 * 约束（契约 §4.6）：不上通用 AI、不搜索、不前瞻；合击只在「与目标敌格直接相邻的己方格」里凑兵。
 * 权重全部来自 WB.CONFIG.ai，调平衡只改配置，不在这里写死分值。
 */
(function (global) {
  'use strict';

  global.WB = global.WB || {};

  const AI = {
    // 返回 { sources:[格下标…], target:格下标 }；无兵可出时返回 null。
    pickAction(state, factionId, cfg) {
      const cells = state.cells;
      const own = [];
      cells.forEach((c, i) => {
        if (c.owner === factionId && global.WB.Rules.attackAmount(c.troops, cfg) > 0) own.push(i);
      });
      if (own.length === 0) return null;

      // 收集所有可打目标：任一己方格的四邻，且不属于本方。
      const targets = [];
      const seenTarget = new Set();
      for (const s of own) {
        for (const nb of global.WB.Rules.neighbors(s, cfg)) {
          if (cells[nb].owner !== factionId && !seenTarget.has(nb)) {
            seenTarget.add(nb);
            targets.push(nb);
          }
        }
      }
      if (targets.length === 0) return null;

      let bestAction = null;
      let bestScore = -Infinity;

      for (const target of targets) {
        // 凑兵源：aiAdjacentOnly 开启时只取与目标直接相邻的己方格；关闭时才允许跨距离凑兵。
        let sources = cfg.combo.aiAdjacentOnly
          ? own.filter(s => global.WB.Rules.isAdjacent(s, target, cfg))
          : own.slice();
        if (sources.length === 0) continue;

        // 不用合击时，每个源格各自成一次单源行动，逐个打分比较。
        if (!cfg.combo.forAI) {
          for (const s of sources) {
            const score = this._score(state, factionId, [s], target, cfg);
            if (score > bestScore) { bestScore = score; bestAction = { sources: [s], target }; }
          }
          continue;
        }

        // 合击：按可出兵量从大到小取前 maxSources 个，保证集中优势而非平均摊兵。
        sources = sources.slice().sort(
          (a, b) => global.WB.Rules.attackAmount(cells[b].troops, cfg) -
                     global.WB.Rules.attackAmount(cells[a].troops, cfg)
        ).slice(0, cfg.combo.maxSources);

        const score = this._score(state, factionId, sources, target, cfg);
        if (score > bestScore) { bestScore = score; bestAction = { sources, target }; }
      }

      return bestAction;
    },

    // 一次候选行动的启发式分。纯只读计算，不改动任何状态。
    _score(state, factionId, sources, target, cfg) {
      const cells = state.cells;
      const total = sources.reduce((sum, s) => sum + global.WB.Rules.attackAmount(cells[s].troops, cfg), 0);
      if (total <= 0) return -Infinity;

      const dst = cells[target];
      let score = 0;

      // 目标守军越少越好，1/(守军+1) 归一到 0..1。
      score += cfg.ai.wTargetWeakness / (dst.troops + 1);

      // 胜算高的行动优先：啃不动的目标不碰。
      if (total >= dst.troops) score += cfg.ai.wWinBonus;

      // 打公敌有额外动机：接壤势力优先压过线强者。
      const owner = dst.owner === -1 ? null : state.factions[dst.owner];
      if (owner && owner.isPublicEnemy) score += cfg.ai.wPublicEnemy;

      // 占中立空地的扩张分。
      if (dst.owner === -1) score += cfg.ai.wNeutralCapture;

      // 出兵充足度：交出的兵力占源格总兵力比例越高，越是有效主力。
      const sourceTotal = sources.reduce((sum, s) => sum + cells[s].troops, 0);
      score += cfg.ai.wSourceCommit * (total / sourceTotal);

      // 掏空老家惩罚：任一源格交兵后留守低于保底就扣分。
      for (const s of sources) {
        const left = cells[s].troops - global.WB.Rules.attackAmount(cells[s].troops, cfg);
        if (left < cfg.attack.minGarrison) score -= cfg.ai.wUndermined;
      }

      return score;
    }
  };

  global.WB.AI = AI;
})(typeof window !== 'undefined' ? window : globalThis);
