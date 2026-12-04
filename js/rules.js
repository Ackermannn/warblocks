/*
 * rules.js —— 规则纯函数：增长取整、出兵量、胜判定与进驻、公敌阈值、邻接关系。
 * 这里不碰全局状态，输入格子对象/数字，输出结果；方便自检里单独手算对账。
 * 取整全程走整数：方案乙把余数累积在 carry 里，浮点数不进判定与比较。
 */
(function (global) {
  'use strict';

  global.WB = global.WB || {};

  const Rules = {
    // 四邻接（上下左右），纯平地第一版不做斜角、不做地形阻挡。
    neighbors(index, cfg) {
      const cols = cfg.board.cols;
      const rows = cfg.board.rows;
      const x = index % cols;
      const y = Math.floor(index / cols);
      const out = [];
      if (x > 0) out.push(index - 1);
      if (x < cols - 1) out.push(index + 1);
      if (y > 0) out.push(index - cols);
      if (y < rows - 1) out.push(index + cols);
      return out;
    },

    isAdjacent(a, b, cfg) {
      return Rules.neighbors(a, cfg).indexOf(b) !== -1;
    },

    /*
     * 单格增长（方案乙）。
     * 理论产出 g = base * (1 - s/damping)，是个分数；直接存浮点会让兵力对不上账。
     * 改为以 1/damping 为最小单位记账：carry 累计「欠下来的兵的余数」，
     * 每凑满一个 damping 单位就落一名兵，余数留在 carry 里下回合继续攒。
     * s 为己方总格数；返回本回合该格新增兵数（整数）。
     */
    applyGrowth(cell, factionCellCount, cfg) {
      const g = cfg.growth;
      if (factionCellCount >= g.damping) return 0; // 规模触顶后不再产出，防复利滚雪球
      const units = cell.carry + g.base * (g.damping - factionCellCount);
      const gain = Math.floor(units / g.damping);
      cell.carry = units - gain * g.damping;
      cell.troops = Math.min(g.cap, cell.troops + gain);
      return gain;
    },

    // 单格出兵量：floor(troops * ratio)。ratio=0.5 即 floor(troops/2)。
    attackAmount(troops, cfg) {
      return Math.floor(troops * cfg.attack.ratio);
    },

    // 合兵下限：进入胜负结算的 attack_total 下限（契约 §2 attack.minAttackTotal，缺省 1）。
    minAttackTotal(cfg) {
      return cfg.attack.minAttackTotal != null ? cfg.attack.minAttackTotal : 1;
    },

    // 出兵资格：格内兵力达到下限，且 floor(troops/2) ≥ 合兵下限；1 兵格永远不可出兵。
    canSourceAttack(troops, cfg) {
      return troops >= cfg.attack.minAttackTroops && this.attackAmount(troops, cfg) >= this.minAttackTotal(cfg);
    },

    /*
     * 进攻结算。
     * 胜判前置硬条件：attack_total ≥ minAttackTotal；attack_total 低于下限不得进入胜判。
     * 胜判定：attack_total ≥ dst.troops（含相等，数值表 v2 已弃用旧的「严格大于」）。
     * 进驻：max(minGarrison, attack_total - dst.troops)，打赢后目标格至少留 1 兵驻守。
     * 打输时 garrison 为 0，由 game.js 按「攻方损兵、守方损耗」的假设处理。
     */
    resolveAttack(attackTotal, dstTroops, cfg) {
      const win = attackTotal >= this.minAttackTotal(cfg) && attackTotal >= dstTroops;
      const garrison = win
        ? Math.max(cfg.attack.minGarrison, attackTotal - dstTroops)
        : 0;
      return { win, garrison };
    },

    // 公敌阈值 T(N) = ceil(factor * 总格数 / N)。N=3→50、N=4→38、N=5→30（数值表 v2）。
    publicEnemyThreshold(factionCount, cfg) {
      const total = cfg.board.cols * cfg.board.rows;
      return Math.ceil(cfg.publicEnemy.factor * total / factionCount);
    },

    // evenSplit 模式下各方配额：先 floor(总格/N)，余数依次分给前几方，保证各方相差不超过 1。
    evenSplitQuotas(factionCount, cfg) {
      const total = cfg.board.cols * cfg.board.rows;
      const base = Math.floor(total / factionCount);
      const extra = total % factionCount;
      const quotas = [];
      for (let i = 0; i < factionCount; i++) {
        quotas.push(base + (i < extra ? 1 : 0));
      }
      return quotas;
    }
  };

  global.WB.Rules = Rules;
})(typeof window !== 'undefined' ? window : globalThis);
