# mofang

用魔方还原局面测试模型能力的本地工作台（后端 + CLI + Web 工作台）。

## 快速开始

```bash
uv sync --extra dev
uv run pytest -m "not slow"
uv run mofang --help
```

3x3 求解需要额外的 GPLv3+ worker：

```bash
uv sync --extra dev --extra solver
uv run python scripts/build_3x3_tables.py   # 首次约 30 分钟 / 80MB
```

求解表生成在项目根的 `twophase/`（已 gitignore）。

## 2x2 距离表

```bash
uv run python scripts/build_2x2_table.py --max-depth 11 --out data/cache/2x2_distances.pkl
```

完整表按整体旋转归一化，恰好 3,674,160 个状态、最大距离 11；未归一化会膨胀到
88,179,840。测试与演示可先用 `--max-depth 3` 的浅表。

## 状态格式与走法约定

面序固定 `U R F D L B`；每面矩阵按"从面外看，行从上到下、列从左到右"排列。
走法为标准 Singmaster：`U/R/F/D/L/B` 顺时针 90°，`'` 逆时针 90°，`2` 为 180°。
3x3 传给求解器的面片串按 Kociemba 的 URFDLB 顺序导出。

## 运行假 provider（验证链路）

以下为 CLI/legacy 用法（Web 创建契约见「前端工作台」）：

```bash
uv run mofang benchmark --name demo --cube 2x2 --depths 1,2,3 --per-depth 2 \
  --seed 7 --table data/cache/2x2_distances.pkl --out data/benchmarks/demo-2x2.json
uv run mofang run --provider fake --benchmark data/benchmarks/demo-2x2.json \
  --table data/cache/2x2_distances.pkl --out data/reports/demo.json
```

## 真实模型

```bash
export OPENAI_API_KEY=...
uv run mofang run --provider openai --model <model> --base-url <url> \
  --api-key-env OPENAI_API_KEY --benchmark <bench.json> --out <report.json>
```

报告包含逐题状态、步数、效率、协议错误、tokens 与耗时。

3x3 使用 `--solver rubik`，预算自动按 3x3 默认值（100 步 / 15 分钟 /
150 次调用 / 1M tokens），可用 `--max-*` 覆盖：

```bash
uv run mofang run --provider openai --model <model> --solver rubik \
  --benchmark <bench3x3.json> --out <report.json>
```

### 流式 thinking

Provider 默认以 `stream: true` 请求，模型的思考过程（`reasoning_content`
或 `<think>` 段）会实时流到 run 页面的思考面板，并随每个 turn 落库，
回放页可展开查看。网关不支持流式时（4xx 报错含 stream）自动降级为
非流式并把该 provider 记为 `stream: false`；如需强制非流式，在
provider 参数里设 `"stream": false`。注意不要把 `stream` 放进 provider 的
`params.extra`，否则会与 provider 级 stream 开关脱同步；网关的流式怪癖
一律用 params 级 `"stream": false` 或 `params.extra` 里的其他参数兜底。

限流网关（429 后 reset 窗口较长）可在 provider 参数里调大重试退避：
`"retry_delay": 12`（秒，默认 1，只接受正数）。4 次尝试共退避
`retry_delay × (1+2+4)`，例如 12s 可跨过 ~84s 的限流窗口。

## 本地 API

```bash
uv run mofang serve --port 8000
curl -s http://127.0.0.1:8000/api/benchmarks
```

Provider 的 `api_key_ref` 是环境变量名；启动服务前导出该变量：

```bash
export OPENAI_API_KEY=...
uv run mofang serve
```

启动 run 后通过 SSE 观察事件：

```bash
curl -N http://127.0.0.1:8000/api/runs/<id>/events
```

主要端点：`/api/providers`、`/api/benchmarks`、`/api/runs`（含
`snapshot`、`events`、`cancel`、`report`、`export`）、`/api/episodes`、
`/api/compare`、`/api/leaderboard`。默认 DB 为 `data/mofang.db`，2x2 距离表为
`data/cache/2x2_distances.pkl`，可用 `--db` / `--table` 覆盖。

`DELETE /api/runs` 接收 `{"run_ids": [...]}` 批量 ID，只允许删除终态 Run；
删除会级联清理 episodes/steps/artifacts，Provider 与题集保留，数据无法恢复。
`GET /api/leaderboard?view=single|matrix` 的配置身份严格为
`solver + skill + tool_mode + require_plan + prompt_version`，Provider params
与 run budgets 不参与身份。每个 Provider × 题集 × 配置取最新有效 Run；更新的
无效终态 Run 只产生 anomaly 标记，不抹掉此前有效成绩，Running Run 既不替换
成绩也不触发 anomaly。结构不完整的 finished 报告标记为 `incomplete_report`，
同样不能压制旧成绩。模型侧失败仍可上榜，环境侧失败不可上榜；矩阵不提供跨题集
加权总分。

## 前端工作台

一条命令启动开发环境（API + Vite）：

```bash
cd frontend && npm install   # 首次
cd ..
uv run mofang dev
```

打开 `http://127.0.0.1:5173`。`--open` 自动开浏览器；`--port` / `--ui-port`
可改端口。流程：Providers 新建 provider（API key 可直接保存在本机，或用
环境变量名回退）→ Probe → Benchmarks 生成题集 → New Run → 实时 3D →
结果与导出 → Episode 回放。

Web 题集创建使用 `bands` / `per_band` / `seed` / `solver`。2x2 与 3x3 按各自
参照解长度独立分档：2x2 为 1–3 / 4–5 / 6–10 / 11+，3x3 为 1–10 / 11–13 /
14–16 / 17–20（近优参照）。预设为快速冒烟、标准评测、单档深诊、自定义；编辑
名称、尺寸、档位、每档题数或 seed 任意字段都会切到自定义，只有再次点“单档深诊”
才恢复深诊身份（恰好单选一档时记住该档）。题集 ID 含归一化配置摘要；创建同步
执行且全部成功后才落库。`POST /api/benchmarks` 的 Web 契约拒绝 legacy
`depths` / `per_depth`（422）；CLI/legacy 深度示例仍保留原契约。

样式经 `frontend/src/ui` 原语与 `index.css` 的 `@theme` 语义色 token 收敛（正文只用
`text-text` / `text-text-dim` / `text-accent` 等 token，状态语义色集中在
StatusBadge/Alert 等原语内部）；路由均为 lazy 加载，three.js（FaceLegend）单独成
chunk，首屏约 289KB（gzip 91KB），3D 相关约 934KB 仅在需要时按需加载。

`mofang dev` 同时管理 API 与 Vite，Ctrl+C 会一并停止，不遗留后端进程。

单端口演示：

```bash
cd frontend && npm run build
cd ..
uv run mofang serve
```

打开 `http://127.0.0.1:8000`（FastAPI 托管 `frontend/dist`）。

只用 API、不托管前端时：`uv run mofang serve --web-dir ""`。

无真实模型时可用 mock：

```bash
uv run python scripts/fake_openai_server.py --port 20129
uv run mofang dev
```

Provider 填 `http://127.0.0.1:20129/v1`，API key 任填（mock 默认不校验；若给
mock 加 `--api-key test`，则必须填 `test`）。CLI/legacy 深度 1、seed 3 的
2x2 题集 scramble 为 `R'`。mock 每轮返回 `apply_moves ["R'"]`，第三次应用后工具结果
判定解出（`R'` 的阶为 4）。

前端验证：

```bash
cd frontend
npm run typecheck
npm run test:run
npm run build
npx playwright install chromium   # 首次
npm run e2e
```

U1 视觉底座已落地：`@theme` 语义 token 扩容（surface-2 / accent-soft /
font-mono / duration-fast·med / ease-standard），原语层 Button（variant/
size/loading）/ Input·Textarea·Select（label+error）/ Card / Table·Tr /
Toast / EmptyState / PageHeader / Stat；动效统一 motion，
`prefers-reduced-motion` 全局尊重。语义色豁免范围 = run 状态徽章、toast
反馈、表单错误文案（rose）与 logo 装饰（sky）；`accent-soft` /
`duration-med` 为 U2–U4 预留 token。

U2 观测体验已落地：Run live 面板重组为 Stat 卡组（motion 数字滚动）+
四态阶段 stepper + 思考面板（内部滚动、自动跟随、可复制）；3D 画布支持
视角预设（正视/顶视/等轴/重置）与运行中待机自转（尊重
prefers-reduced-motion）；Episode 回放升级为播放器——连播（播完自动进下
一步）、scrubber 拖动选步、`←`/`→` 步进、空格播放/暂停。

U3 操作流反馈已落地：全部 mutation 接入 toast（4 秒自动消失，错误经
`toastError` 统一归因）；Providers/Benchmarks/New Run 三张表单改为字段级
校验（提交时全显、输入即清、聚焦首个错误字段）；三处列表空态接入
EmptyState 引导；四数据页与详情页加载态统一 PageSkeleton（table / cards /
form 三种变体）；Input·Textarea·Select 已改为恒定 wrapper（错误显隐不再
替换 DOM）。

U4 信息密度已落地：Runs 页支持 provider/benchmark/状态筛选与创建时间/解出率
排序（筛选与排序状态进 URL，刷新/分享保留），勾选恰两个 run 可进入
/compare 对比页——解出率差值（bootstrap CI95）+ 逐题 delta、解出状态不同的
行高亮；报告分箱以条形图呈现（含 CI95 须线），逐题表新增 tokens 与耗时列。

## 失败归因（模型问题还是 harness 问题？）

一次 agent 失败的责任判断由三件工具组合回答：

1. **Harness 自检**（题集详情页按钮 / `POST /api/benchmarks/:id/selfcheck`）：
   用参照求解器的解走**同一条**工具链（ToolExecutor + 状态引擎 + 打分），
   不调 LLM。全部通过 = 这套 harness 对「正确的解题者」是可行的，
   工具链/引擎没有 bug；这是最硬的证据。
2. **失败归因报告**（run 报告底部「失败归因」区）：
   `provider_error / timeout / interrupted` 记环境侧（网络、服务端、限流、
   进程中断），`stopped_unsolved / budget_exceeded / protocol_error` 记模型侧；
   信号纠正误判——progress≥0.5 的失败可能是预算太紧（可调大 budget），
   大量协议错误可能是提示词/工具描述不清（harness 侧可改进），
零进展是模型侧证据。episode 级的 `provider_errors` 现在记录真实的
退避重试 + ProviderError 次数（进出场差值）。`provider_error` 会解析错误
原文给出**单一主类别**信号（429 限流 / 凭证无效 / 模型名不识别 / 服务端
5xx / 超时），`timeout` 区分单轮（turn_timeout）与整局（max_seconds）
倒计时；计数类信息（provider 退避次数、协议错误次数）按整局汇总为
`provider_errors_total` / `protocol_errors_total`，不混进 signals 文案。
**思考不算失败**：模型可能思考完一次性给出动作，也可能 ReAct 多轮，只要
没耗尽倒计时就不归因成「未执行任何操作」——失败由超时/预算/协议结果界定。
可重试的 provider 瞬时故障（429 / 网络抖动 / 5xx / httpx 超时）由 episode
内**断点续跑**兜底：保留状态、对话记录与已计 tokens，退避后重发本轮
（上限 2 次，8s→20s）；auth / bad_request 不重试。
3. **对照消融**：计划模式是 per-run 开关（同模型开/关对比）；
   New Run 支持多选模型批量建 run——同一 provider 勾选两次即可重复 N 次测方差。

## GPL 边界

`RubikTwoPhase` 是 GPLv3+。主进程不 `import twophase`；只有
`src/mofang/cube/solver_worker.py` 子进程导入它，通过 JSON lines 通信。
若未来分发本项目，需重新评估该边界与主项目许可证。
