/*
 * config.js —— 全工程唯一的数值常量表。
 * 契约 §2 规定的键名一律保留；业务代码里不允许再出现字面量魔法数字（0/1/-1、数组下标除外）。
 * 口径：开局固定每家 6 格；合击对 AI 开放但受限；拖拽连线为主交互，源格上限 2。
 */
(function (global) {
  'use strict';

  global.WB = global.WB || {};

  global.WB.CONFIG = {
    // 版本号：与仓库根 VERSION 文件保持一致，由 tools/release/bump-version.sh 统一回填，不手改两处。
    version: '1.1.2',

    // 棋盘几何：10 列 × 13 行 = 130 格，纯平地，第一版不做地形。
    board: {
      cols: 10,
      rows: 13
    },

    // 玩家单独成项：色名不占势力表索引，清势力表时不许改动这里。
    player: {
      name: '我',
      color: '#38bdf8'
    },

    // 敌方势力配置。count 含玩家；minCount 供设置面板限幅。
    // 四势力名池：默认启用前 count-1 家（赤岩/青蔓/金蝗），蛛网为第 4 家 AI 预留，
    // 随 N=5 模式回归启用；建势力严格按 names/colors 同下标 slice(0, count-1) 取，禁止单独前移补位。
    faction: {
      count: 4,
      minCount: 3,
      names: ['赤岩', '青蔓', '金蝗', '蛛网'],
      colors: ['#f87171', '#34d399', '#fbbf24', '#a78bfa']
    },

    start: {
      // 已拍板：每家固定 fixedCells 格起手，留大片空地让开局抢。
      // 'evenSplit'（按总格平分）只保留在实验分支代码里做对照，不进主设置面板。
      initialCellsMode: 'fixed6',
      fixedCells: 6,
      // 首都落位失败时换候选首都重试的次数；数值表 v2 规定上限 20 次。
      capitalRetry: 20,
      // 20 次重试后仍凑不齐配额时的兜底格数（数值表：仍不足则开局给 5 格）。
      fallbackCells: 5
    },

    // 兵力增长：g = base * (1 - 己方总格数 / damping)，单格兵力上限 cap。
    // damping 取 260 是初值，数值表注明要按第 5–8 局腻点实测回调。
    growth: {
      base: 2,
      cap: 10,
      damping: 260
    },

    // 出兵：attack = floor(src.troops * ratio)；进驻保底 minGarrison 兵。
    // minAttackTroops：起手出兵要求的最低驻军，低于此数的格子不允许作为兵源。
    attack: {
      ratio: 0.5,
      minGarrison: 1,
      minAttackTroops: 2
    },

    combo: {
      // 第一版只做双源；三源留到 v2。改这个数前先确认表现层支持三段拖拽。
      maxSources: 2,
      // 已拍板：合击机制也给 AI 用。
      forAI: true,
      // AI 只在「与目标格直接相邻的己方格」里凑兵，不做跨距离/多跳合击搜索，
      // 避免 AI 表现出读心式全局最优（契约 §4.6）。
      aiAdjacentOnly: true,
      // AI 合击的源格给玩家画威胁标记，持续的回合数（够看出威胁来自哪几格）。
      aiMarkTurns: 1,
      // 拖拽并入是否要求「滑过格与路径末格直接相邻」。
      // 关掉后并入不看相邻，改为抬手时统一校验「所有源都与目标相邻」，
      // 这样能做出「左邻 + 上邻夹击同一格」；代价是滑过一片己方时更容易误并。
      // 第一版默认开（稳、可预测），纯参数，不写进 UI。
      joinRequiresAdjacency: true
    },

    // 公敌阈值 T(N) = ceil(factor * 总格数 / N)；warnTurns 为警告回合数（预留，供 UI/AI 软启动使用）。
    publicEnemy: {
      factor: 1.15,
      warnTurns: 1
    },

    // 目标回合数：max 为硬上限；打满仍未灭国时按 tiebreak 顺序依次比较定胜。
    // tiebreak：先比 cellCount（格数），平手再比 troopsTotal（总兵力），仍平手取 id 小者。
    turn: {
      max: 20,
      tiebreak: ['cellCount', 'troopsTotal', 'id']
    },

    save: {
      keyPrefix: 'wb.',
      maxSlots: 10
    },

    // AI 启发式打分权重。每个权重下面注释写清「为什么给这个值」，调平衡时只动这里。
    // 打分输入是一次候选行动（一个或多个源格 → 一个目标格），输出分数越高越优先。
    ai: {
      // 目标守军越少越好：用 1/(目标兵力+1) 归一到 0..1，避免高兵力目标被误判成肥肉。
      wTargetWeakness: 1.0,
      // 能一战而定的目标额外加分：打上去啃不动等于白送兵，必须让胜算高的行动优先。
      wWinBonus: 2.0,
      // 公敌接壤加分：落实「版图过线者成为众矢之的、接壤势力优先压它」的防平推意图。
      wPublicEnemy: 1.5,
      // 占领中立空地加分：扩张新地盘优先于啃敌方硬骨头；第一版中立格无守军，分不宜过高。
      wNeutralCapture: 0.6,
      // 出兵充足度：源格愿意交出的兵力占自身比例越高，越适合当合击主力。
      wSourceCommit: 0.4,
      // 掏空老家惩罚：源格交兵后留守低于保底时扣分，防止 AI 把边境最后一点兵抽干被反推。
      wUndermined: 0.3
    },

    // 稀疏事件叙事文案：势力 id × 事件槽（S1 首攻 / S2 破防 / S3 合击 / S4 危局）。
    // 占位符只允许 {name}（势力名）与 {n}（数值）；去重/轮换状态只存内存，不进 state 快照与存档序列。
    // S2 / S3 的文学填位尚未定稿，先挂模板占位，定稿后只改这里，不动业务代码。
    copy: {
      dangerCells: 2, // 危局判定：存活势力格数降到该阈值以下触发 S4
      hintTroopsLow: '该格兵力不足 {n}，无法出兵', // 出兵格兵力低于 minAttackTroops 时的提示，{n} 取 attack.minAttackTroops
      slots: {
        S1: {
          0: '{name} 拿下本局首城',
          1: '{name} 拿下本局首城',
          2: '{name} 拿下本局首城',
          3: '{name} 拿下本局首城'
        },
        S2: {
          0: '【待定：{name} 破防填位】',
          1: '【待定：{name} 破防填位】',
          2: '【待定：{name} 破防填位】',
          3: '【待定：{name} 破防填位】'
        },
        S3: {
          0: '【待定：{name} 合击填位】',
          1: '【待定：{name} 合击填位】',
          2: '【待定：{name} 合击填位】',
          3: '【待定：{name} 合击填位】'
        },
        S4: {
          0: '{name} 陷入危局，仅剩 {n} 格',
          1: '{name} 陷入危局，仅剩 {n} 格',
          2: '{name} 陷入危局，仅剩 {n} 格',
          3: '{name} 陷入危局，仅剩 {n} 格'
        }
      }
    },

    // 表现层常量（尺寸、配色、点击容差等）由 render/ui/input 自行扩充，逻辑层不消费。
    ui: {}
  };
})(typeof window !== 'undefined' ? window : globalThis);
