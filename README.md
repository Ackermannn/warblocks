# 填色战争（warblocks）

回合制「地图填色」战争小游戏。竖屏 10 列 × 13 行共 130 格，开局三选一选首都，AI 随机落位，回合内靠出兵和合击把地图染色。

## 怎么跑

双击 `index.html` 就行，不需要装任何东西、不需要起服务器。

它为什么能直接双击跑：
- 全部用传统 `<script src>` 顺序加载，**没用 ES module**——`file://` 下 `type="module"` 会被跨域策略拦掉，页面会白。
- 不引用任何网络资源（字体、图标、图片都没有外链），断网也能玩。
- 存档只写 `localStorage`，键前缀 `wb.`。

手机上建议加到主屏，竖屏玩；桌面上是一个居中的竖屏画板。

## 目录结构

```
index.html          页面结构 + 内联样式（唯一入口）
契约.md             接口契约 v1.2，逻辑层与表现层唯一的对接依据
协作分工.md          文件归属与集成顺序
验收报告.md          独立验收记录（由验收体维护）
js/
  config.js         全部数值常量，调参入口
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
  e2e/              无头浏览器冒烟与截图
```

加载顺序即依赖顺序：`config → rng → rules → map → ai → save → game → render → ui → input → main`。改顺序会炸，别动。

## 调参入口

所有数值都在 `js/config.js` 的 `WB.CONFIG` 里，业务代码里不写魔法数字，改这一处就够：

| 键 | 管什么 |
|---|---|
| `board.cols / rows` | 棋盘尺寸，默认 10 × 13 |
| `faction.count` | 势力数，默认 4（支持 3–5） |
| `start.initialCellsMode` | 开局模式，默认 `fixed6`（每家 6 格）；`evenSplit` 是实验分支，默认关 |
| `growth.base / cap / damping` | 增长基数 2、单格上限 10、规模阻尼 260 |
| `attack.ratio / minGarrison` | 出兵比例 0.5、进驻下限 1 |
| `combo.maxSources / forAI` | 合击源上限 2、AI 是否可用合击（当前开） |
| `combo.joinRequiresAdjacency` | 拖拽并入是否要求相邻；关掉才能做「左邻+上邻」夹击 |
| `publicEnemy.factor / warnTurns` | 公敌阈值系数 1.15、警告期 1 回合 |
| `turn.max / tiebreak` | 回合硬上限 20；打满按 格数 → 兵力 → id 升序定胜 |
| `ai.*` | AI 启发式权重，成块的 |
| `ui.*` | 尺寸、配色、点击容差等表现层常量 |

两个已定案的项：开局固定每家 6 格；合击对 AI 开放，但只在与目标相邻的己方格凑兵，且必须在界面上标出来源格。

## 开发命令

```bash
node tools/selftest.js      # 逻辑自检，全绿才算能交付
bash tools/e2e/smoke.sh     # 无头浏览器冒烟（390×844 / 1280×800 两视口）
```

## 已知问题

**已修复（保留记录，避免重复踩）**
- 启动白屏：`snapshot()` 在建局前返回 `null`，`main` 的首帧读 `snap.phase` 直接抛 `TypeError`。现在 `snapshot()` 返回 `phase:'idle'` 的合法空壳，且启动流程先 `newGame` 再渲染。
- 自检脚本用旧接口名 `dragStart`：改名 `beginDrag` 后已跑通。
- `Math.random` 检测误报：原来连注释里的字都算命中，现在剥掉行注释与块注释、只匹配 `Math\.random\s*\(`，并加了「注释不误报 / 真调用能抓到」两条反向自测。

**未解决**
- 重放一致性仍有 1 条断言失败：同一操作序列重放后，快照与直接打一局不完全一致。存档可用的前提就是这条，优先级最高。
- 棋盘绘制偏移：`render.js` 里 `ox/oy` 是「在画布内居中」的偏移，但画布本身已经等于棋盘尺寸，导致整体右下偏移、右侧与底部被裁。