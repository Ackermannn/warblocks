# 填色战争（warblocks）

回合制「地图填色」战争小游戏。竖屏 10 列 × 13 行共 130 格，开局三选一选首都，AI 随机落位，回合内靠出兵和合击把地图染色。

## 怎么跑

双击 `index.html` 即可，不需要装依赖、不需要起服务器。

- 全部用传统 `<script src>` 顺序加载，**没有用 ES module**（`file://` 下 `type="module"` 会被跨域策略拦掉）。
- 不引用任何网络资源（字体、图标、图片均无外链），断网可运行。
- 存档键前缀 `wb.`，写 `localStorage`。

手机上建议加到主屏竖屏玩；桌面端是一个居中的竖屏画板。

## 目录结构

```
index.html          页面结构 + 内联样式（唯一入口）
js/
  config.js         全部数值常量，唯一调参入口
  rng.js            带种子伪随机（可复现，禁止 Math.random）
  rules.js          增长 / 出兵 / 胜负 / 进驻 / 公敌阈值（纯函数）
  map.js            130 格生成、势力落位、开局取格
  ai.js             启发式打分
  save.js           localStorage 存档：种子 + 操作序列
  game.js           状态机与对外 API（WB.Game）
  render.js         Canvas 绘制
  ui.js             HUD、面板、设置
  input.js          指针/触屏 → 格子下标
  main.js           启动、帧循环、AI 回合节拍
tools/
  selftest.js       逻辑层自检：node tools/selftest.js
  e2e/              无头浏览器冒烟、布局探针、复现性探针与截图
  mock/             表现层假数据（逻辑未接入时独立渲染用，不进正式对局）
契约.md             接口契约 v1.2，逻辑层与表现层对接依据
协作分工.md         文件归属与集成顺序
验收报告.md         独立验收记录（验收体维护）
```

加载顺序即依赖顺序：`config → rng → rules → map → ai → save → game → render → ui → input → main`，改动顺序会破坏依赖。

## 调参入口

所有数值集中在 `js/config.js` 的 `WB.CONFIG` 下，业务代码不写魔法数字。以下键名与当前代码一一对应：

| 键 | 管什么 | 当前值 |
|---|---|---|
| `board.cols / board.rows` | 棋盘列数 / 行数 | 10 / 13 |
| `faction.count` | 默认势力数 | 4（限幅 `faction.minCount=3`、`faction.maxCount=5`） |
| `faction.names / faction.colors` | 势力名与配色，按 id 顺序取，id=0 为玩家 | 见 config |
| `start.initialCellsMode` | 开局模式 | `fixed6`；`evenSplit` 为实验对照分支 |
| `start.fixedCells` | fixed6 模式每家起步格数 | 6 |
| `start.capitalRetry` | 首都落位失败换候选的重试上限 | 20 |
| `start.fallbackCells` | 重试后仍凑不齐的兜底格数 | 5 |
| `growth.base / cap / damping` | 增长基数、单格兵力上限、规模阻尼 | 2 / 10 / 260 |
| `attack.ratio` | 出兵比例 `floor(驻军 * ratio)` | 0.5 |
| `attack.minGarrison` | 进驻保底兵力 | 1 |
| `attack.minAttackTroops` | 可作为兵源的最低驻军 | 2 |
| `combo.maxSources` | 合击源格上限 | 2 |
| `combo.forAI` | 合击是否对 AI 开放 | true |
| `combo.aiAdjacentOnly` | AI 是否只在目标相邻己方格凑兵 | true |
| `combo.aiMarkTurns` | AI 威胁标记持续回合数 | 1 |
| `combo.joinRequiresAdjacency` | 拖拽并入是否要求滑过格相邻 | true（纯参数，未进 UI） |
| `publicEnemy.factor` | 公敌阈值系数（T(N)=ceil(factor*总格/N)） | 1.15 |
| `publicEnemy.warnTurns` | 公敌警告回合数（预留） | 1 |
| `turn.max` | 回合硬上限 | 20 |
| `turn.tiebreak` | 打满后的定胜顺序 | `['cellCount','troopsTotal','id']` |
| `save.keyPrefix / save.maxSlots` | 存档键前缀 / 保留最近局数 | `wb.` / 10 |
| `ai.wTargetWeakness` | 目标守军越少分越高 | 1.0 |
| `ai.wWinBonus` | 能一战而定的额外加分 | 2.0 |
| `ai.wPublicEnemy` | 公敌接壤加分 | 1.5 |
| `ai.wNeutralCapture` | 占领中立空地加分 | 0.6 |
| `ai.wSourceCommit` | 出兵充足度 | 0.4 |
| `ai.wUndermined` | 掏空老家惩罚 | 0.3 |
| `ui.*` | 尺寸、配色、点击容差等表现层常量，由 render/ui/input 扩充 | — |

已定案的两项：开局固定每家 6 格；合击对 AI 开放，但 AI 只在与目标相邻的己方格里凑兵，并在界面标出来源格。

## 开发命令

```bash
node tools/selftest.js      # 逻辑自检，全绿才算逻辑层可交付
bash tools/e2e/smoke.sh      # 无头浏览器冒烟：静态检查 + 双视口截图 + 布局探针 + 复现性探针
node tools/e2e/repro.js     # 独立可复现性探针（同种子一致 / 换种子不同 / 快照只读）
```

## 已知问题

### 已修复（保留记录，避免重复踩）

- **启动白屏**：`snapshot()` 在建局前返回 `null`，首帧读 `snap.phase` 抛 `TypeError`。现在 `snapshot()` 返回 `phase:'idle'` 合法空壳，启动流程先 `newGame` 再渲染；双视口控制台无未捕获异常。
- **自检脚本旧接口名**：更名 `beginDrag` 后，旧名 `dragStart` 在实现层已零残留，自检改用新名跑通。
- **`Math.random` 检测误报**：检测器剥行/块注释，只匹配 `Math.random(`，并带「真调用能抓到、注释不误报」两条反向自测。
- **多回合重放不一致**：含 AI 行动与兵力增长的操作序列重放后，逐格快照已对齐（owner/troops/carry/计数/威胁）。

### 未解决

- **结算后没有「换种子」入口**：当前「再来一局」读取上一局种子重开，无法开新随机局。卡在表现层结算按钮与 `main.restart()` 的种子复用逻辑；归属表现体 + 前端联调，入口见 `js/ui.js` `showGameOver`、`js/main.js` `restart`。
- **存档链路未接通**：`save.js` 的存/读/列/删接口与 `game._ops`、`getOps()` 已就绪，但 `main.js` / `ui.js` 里还没有调用 `Save.save()` / `Save.load()` 的地方，也没有读档入口。归属逻辑与表现层联调，存档格式见契约 §5.2。
- **布局与对局内观感待走查**：棋盘上下仍有留白，390 宽视口右缘贴边需复核；拖拽手势即时反馈、AI 威胁标记形态、三档选兵指引文案要进入对局后目视确认。归属表现体；几何探针读数目前为无溢出、格内热区 37–41 CSS px。

> 状态说明：逻辑层自检与复现性探针当前全绿，表现层部分条目仍在联调，未做真机触屏走查。
