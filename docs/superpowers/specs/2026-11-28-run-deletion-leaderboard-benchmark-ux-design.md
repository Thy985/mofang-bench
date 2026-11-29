# Run 删除、严格排行榜与题集创建体验设计

- 日期：2026-11-28
- 状态：设计已确认，待用户审阅
- 范围：Run 历史删除、排行榜资格与展示、题集创建流程

## 1. 背景与目标

当前 Run 历史是平铺列表，无法删除；排行榜按「Provider × 题集」取最新已完成 Run，但没有区分环境侧失败、部分覆盖和模型侧失败；题集创建暴露 scramble depth，用户难以按评测目标创建题集，也无法直观理解难度。

本设计统一解决三个问题：

1. Run 历史按 Provider 配置分组，并支持终态 Run 的单条与批量硬删除。
2. 排行榜只比较同一 Harness 配置下的有效成绩，单题集排名与全部题集矩阵共存，不制造全局加权总分。
3. 题集创建改为按用户目标选择预设，按参照解长度划分难度，隐藏 scramble depth。

## 2. 非目标

- 不提供回收站、软删除或删除撤销。
- 不创建跨题集的全局综合分或加权平均排名。
- 不修改 DB schema、SSE 契约、episode 状态机、Provider 适配或 solver 子进程边界。
- 不把 CLI 和现有脚本的深度生成契约改为档位契约。
- 不改变模型可见信息，不向 prompt 或工具结果泄露参照解、参照长度、打乱序列或距离字段。

## 3. 已确认的产品规则

### 3.1 Run 历史

- 按 `provider_id` 分组，组头代表当前 Provider 记录中的配置，而不是裸模型名。
- Run 不额外快照 Provider 配置；Provider 被编辑后，历史 Run 的组头显示当前 Provider 配置。
- 分组可折叠，默认展开。
- 终态 Run 支持单条与批量硬删除。
- 删除 Run 时级联删除 `episodes`、`steps`、`artifacts`。
- Provider 与题集保留。
- `queued` 和 `running` Run 不可删除，必须先取消并等待终态。

### 3.2 排行榜

- 默认视图为单题集排名；全部题集是矩阵，不是全局排行榜。
- 排名按 Harness 配置隔离。
- 排名键为 `solver + skill + tool_mode + require_plan + prompt_version`。
- Provider 参数与 Run budget 不参与排名键。
- 默认纯模型基线为 `solver=off`、`skill=none`、`tool_mode=both`、`require_plan=false`、`prompt_version=v1`。
- 严格资格要求完整覆盖且无环境侧失败。
- 模型侧失败计为未解出，不失去排名资格。
- 每个「Provider × 题集 × 配置」取最近一次有效 Run。
- 最近一次终态 Run 无效时，保留最近有效成绩并显示异常标记。
- 正在运行的 Run 不覆盖有效成绩，也不触发异常标记。

### 3.3 题集创建

- 采用左侧预设列表、右侧配置面板的主从布局。
- 预设固定，调整任意配置字段即切换为自定义。
- 预设包括快速冒烟、标准评测、单档深诊、自定义。
- 同时支持 2x2 与 3x3。
- 难度按参照解长度划分，2x2 与 3x3 使用独立边界。
- 用户可编辑名称、尺寸、难度档位、每档题数与 seed。
- 名称自动生成且可编辑；seed 默认随机。
- 同名、同尺寸、同 seed 但配置不同允许创建；ID 加入配置摘要。
- 同步生成，期间显示明确加载状态。
- 任一档位无法在 bounded retries 内填满，则整次失败，不保存部分题集。

## 4. Run 删除

### 4.1 API

新增：

```http
DELETE /api/runs
Content-Type: application/json

{
  "run_ids": ["run-a", "run-b"]
}
```

请求规则：

- `run_ids` 不能为空。
- 重复 ID 先去重。
- 单条与批量共用同一端点。

响应：

```json
{
  "deleted": 2
}
```

错误规则：

- 任意 ID 不存在：`404`，返回缺失 ID，不删除任何记录。
- 任意 ID 不是终态：`409`，返回不可删除 ID，不删除任何记录。
- 终态定义为 `finished / cancelled / interrupted / failed`。
- 批量操作在一个事务内完成，保证原子性。

### 4.2 存储层

在 `store/runs.py` 增加批量删除函数：

- 在事务内逐条读取并校验状态，避免 SQLite 参数数量限制。
- 全部校验通过后逐条删除 Run。
- 依赖现有 `ON DELETE CASCADE` 清理 `episodes`、`steps`、`artifacts`。
- 不修改 Provider 或题集记录。

### 4.3 Run 页面

- 按 `provider_id` 分组，组内沿用当前排序。
- 组头展示 Provider 名称、模型和 Run 数。
- 分组默认展开，折叠状态仅保存在页面本地。
- 行选择同时服务以下操作：
  - 选中恰好 2 条时启用「对比」。
  - 选中至少 1 条时启用「批量删除」。
  - 选中超过 2 条时禁用「对比」，但仍允许批量删除。
- `queued` 和 `running` 行不可勾选，并显示不可删除原因。
- 单行删除图标与批量删除共用自适应确认弹窗。
- 单条弹窗展示题集、Provider、时间和结果摘要。
- 批量弹窗展示 Run 数、Provider 数、题集数，并要求勾选「我理解这些 Run 及其关联数据无法恢复」。
- 删除成功后清空选择、关闭弹窗、刷新 Run 列表和排行榜查询。
- 删除失败时保留选择与弹窗，并展示错误信息。

## 5. 严格排行榜

### 5.1 读取 API

新增：

```http
GET /api/leaderboard?view=single&benchmark_id=<id>&solver=off&skill=none&tool_mode=both&require_plan=false&prompt_version=v1
GET /api/leaderboard?view=matrix&solver=off&skill=none&tool_mode=both&require_plan=false&prompt_version=v1
```

参数规则：

- `view` 取 `single` 或 `matrix`，默认 `single`。
- `single` 必须提供 `benchmark_id`。
- `matrix` 返回全部题集列。
- 配置参数使用纯模型基线作为默认值。
- `require_plan` 与 `prompt_version` 必须一致：非计划为 `false/v1`，计划为 `true/v2-plan`；不一致返回 `400`。
- 题集不存在返回 `404`。

### 5.2 排名模块

新增 `eval/leaderboard.py`，作为唯一排名口径：

- `config_key(run)`：生成排名配置键。
- `eligibility(run, benchmark)`：返回是否有效及原因。
- `select_latest(runs)`：选择最近有效 Run 与最近终态无效 Run。
- `build_single_board(...)`：生成单题集排名行。
- `build_matrix(...)`：生成全部题集矩阵。

### 5.3 严格资格

Run 必须同时满足以下条件才能进入排名：

1. `status == "finished"`。
2. `totals` 存在。
3. `totals.partial == false`。
4. `totals.totals.tasks == benchmark.task_count`。
5. `totals.attribution` 存在。
6. `totals.attribution.env == 0`。

说明：

- `stopped_unsolved`、`budget_exceeded`、`model_truncation_loop`、`protocol_error` 属于模型侧失败，计为未解出。
- `provider_error`、`timeout`、`interrupted` 属于环境侧失败，Run 无效。
- `cancelled` 属于用户侧，Run 无效。
- 缺少 `totals` 或 `attribution` 的旧 Run 仅作诊断，不进入严格排名。

### 5.4 最近有效 Run 与异常标记

对每个「Provider × 题集 × 配置」：

1. 从终态 Run 中筛选有效 Run，取 `created_at` 最新的一条。
2. 取全部终态 Run 中 `created_at` 最新的一条作为异常检查对象。
3. 如果最新终态 Run 无效，则展示最近有效成绩，并附加异常标记。
4. 如果不存在有效 Run，但存在无效终态 Run，则该组合不进入排名，只保留诊断信息。
5. `queued` 与 `running` 不参与最近终态判断。

异常原因优先级：

1. 非 `finished` 状态：使用 `cancelled / interrupted / failed`。
2. 报告字段不完整：`incomplete_report`。
3. 部分覆盖或题数不符：`partial_coverage`。
4. 环境侧失败：`environment_failure`。

### 5.5 单题集响应

```json
{
  "view": "single",
  "config": {
    "solver": "off",
    "skill": "none",
    "tool_mode": "both",
    "require_plan": false,
    "prompt_version": "v1"
  },
  "benchmark": {
    "id": "benchmark-id",
    "name": "3x3 标准评测",
    "cube": "3x3",
    "task_count": 12
  },
  "rows": [
    {
      "provider_id": "provider-id",
      "provider_name": "远程模型",
      "model": "example/gpt",
      "run_id": "run-id",
      "solve_rate": 0.8333,
      "ci95": [0.55, 0.95],
      "solved": 10,
      "tasks": 12,
      "mean_efficiency": 1.12,
      "mean_progress": 0.91,
      "protocol_errors": 2,
      "small_sample": false,
      "anomaly": null
    }
  ]
}
```

指标口径：

- `solve_rate`：已解出数 / 完整题数。
- `ci95`：Wilson 95% 置信区间。
- `mean_efficiency`：全部 episode 的 `moves_used / reference_length` 均值。
- `mean_progress`：全部 episode 的 `progress_ratio` 均值。
- `protocol_errors`：全部 episode 的协议错误总数。
- `small_sample`：`tasks < 10`。

排序规则：

1. `solve_rate` 降序。
2. `mean_efficiency` 升序。
3. `mean_progress` 降序。
4. Provider 名称升序。
5. `provider_id` 升序。

### 5.6 矩阵响应

```json
{
  "view": "matrix",
  "config": {
    "solver": "off",
    "skill": "none",
    "tool_mode": "both",
    "require_plan": false,
    "prompt_version": "v1"
  },
  "benchmarks": [
    {
      "id": "benchmark-id",
      "name": "3x3 标准评测",
      "cube": "3x3",
      "task_count": 12
    }
  ],
  "rows": [
    {
      "provider_id": "provider-id",
      "provider_name": "远程模型",
      "model": "example/gpt",
      "cells": [
        {
          "benchmark_id": "benchmark-id",
          "run_id": "run-id",
          "solve_rate": 0.8333,
          "solved": 10,
          "tasks": 12,
          "anomaly": null
        }
      ]
    }
  ]
}
```

矩阵规则：

- 行 = Provider。
- 列 = 题集。
- 单元格只展示最近有效成绩与异常标记。
- 无有效成绩但存在无效终态 Run 的单元格显示「无有效成绩」与异常标记，不进入单题集排名。
- 不计算跨题集平均值、加权总分或矩阵内排名。
- 点击有效单元格进入对应 Run 详情；点击异常标记进入最近无效 Run 详情。

### 5.7 页面布局

- 顶部 Tab：「单题集排名 / 全部题集矩阵」。
- 共用 Harness 配置筛选栏。
- 单题集视图提供题集选择。
- 矩阵视图展示全部题集。
- 有效成绩展示解出率、CI95、效率、平均进度、协议错误与样本量提示。
- 异常标记展示最近无效 Run 的原因，点击可进入该 Run 详情。
- 无有效成绩时展示空状态，不伪造零分排名。

## 6. 题集创建

### 6.1 API 契约

`BenchmarkCreate` 改为：

```json
{
  "name": "3x3 标准评测",
  "cube": "3x3",
  "bands": ["entry", "basic", "advanced", "challenge"],
  "per_band": 3,
  "seed": 123456,
  "solver": "rubik"
}
```

规则：

- `bands` 至少包含一个档位。
- `per_band >= 1`。
- 2x2 必须使用 `table` solver，3x3 必须使用 `rubik` solver。
- 名称继续禁止包含 `/`、`#`、`?`。

### 6.2 难度档位

| 尺寸 | 档位 ID | 名称 | 参照解长度 |
|---|---|---|---|
| 2x2 | `entry` | 入门 | 1–3 |
| 2x2 | `basic` | 基础 | 4–5 |
| 2x2 | `advanced` | 进阶 | 6–10 |
| 2x2 | `challenge` | 挑战 | 11+ |
| 3x3 | `entry` | 入门 | 1–10 |
| 3x3 | `basic` | 基础 | 11–13 |
| 3x3 | `advanced` | 进阶 | 14–16 |
| 3x3 | `challenge` | 挑战 | 17–20 |

新题集的 `Task.bin` 使用档位 ID。前端将已知 ID 映射为中文名称与范围；旧题集继续显示原 bin 值。

### 6.3 预设

| 预设 | 档位 | 每档题数 | 总题数 |
|---|---|---:|---:|
| 快速冒烟 | 四档全选 | 1 | 4 |
| 标准评测 | 四档全选 | 3 | 12 |
| 单档深诊 | 用户选择一档 | 8 | 8 |
| 自定义 | 用户选择 | 用户设置 | 动态 |

预设行为：

- 选择预设时写入固定配置。
- 修改名称、尺寸、档位、每档题数或 seed 后，当前预设切换为自定义。
- 名称未被用户手动编辑时，随尺寸与预设自动更新；手动编辑后不再自动覆盖。
- seed 默认随机，用户可编辑。

### 6.4 配置摘要 ID

生成器版本标识为 `band-v1`。摘要输入为规范化 JSON：

```json
{
  "generator": "band-v1",
  "cube": "3x3",
  "bands": ["entry", "basic", "advanced", "challenge"],
  "per_band": 3,
  "seed": 123456,
  "solver": "rubik"
}
```

ID 格式：

```text
<name>-<cube>-<seed>-<digest[:10]>
```

- `bands` 在计算摘要前按 `entry / basic / advanced / challenge` 固定顺序规范化。
- `digest` 为规范化 JSON 的 SHA-256。
- 完全相同配置返回 `409`。
- 同名、同尺寸、同 seed 但配置不同允许创建。

### 6.5 按档位生成

保留现有 `generate_benchmark(...)` 深度契约给 CLI 和脚本使用，新增 `generate_benchmark_by_bands(...)`。

初始 depth 池：

| 尺寸 | 档位 | depth 池 |
|---|---|---|
| 2x2 | `entry` | 1, 2, 3 |
| 2x2 | `basic` | 3, 4, 5 |
| 2x2 | `advanced` | 6, 7, 8, 9, 10 |
| 2x2 | `challenge` | 10, 11 |
| 3x3 | `entry` | 5, 6, 7, 8 |
| 3x3 | `basic` | 7, 8, 9, 10 |
| 3x3 | `advanced` | 8, 9, 10, 11, 12 |
| 3x3 | `challenge` | 12, 13, 14, 15, 16 |

生成流程：

1. 使用 `random.Random(seed)` 创建确定性随机源。
2. 按固定档位顺序处理所选档位。
3. 每次尝试从该档位 depth 池随机选择 depth。
4. 生成 scramble 并应用到已解状态。
5. 跳过已解状态和全局重复状态。
6. 调用 `solver.distance(state)`；`None` 时跳过。
7. 参照长度落在目标档位时接受任务。
8. 任务 ID 为 `<cube>-<band_id>-<index>`。
9. 保留 `scramble_depth`、`reference_length`、`reference_kind` 与状态 JSON。
10. 达到每档题数或尝试上限后停止。

尝试上限：

```text
max_attempts = max(200, per_band * 50)
```

任一档位未达到目标题数时：

- 抛出包含档位、目标题数、实际题数与尝试次数的错误。
- API 返回 `400`。
- 不写入数据库。

### 6.6 页面交互

- 左侧四个预设入口，右侧显示配置摘要与表单。
- 配置摘要显示尺寸、预设、档位范围与总题数。
- 尺寸切换后重新计算可选档位与默认配置。
- 3x3 显示求解表与生成耗时提示。
- 同步生成期间禁用提交按钮，显示加载状态。
- 生成成功后跳转题集详情。
- 生成失败时保留表单输入并展示具体错误。

## 7. 架构与文件边界

### 7.1 后端

- `src/mofang/store/runs.py`
  - 新增事务内批量删除。
- `src/mofang/api/routes/runs.py`
  - 新增 `DELETE /api/runs`。
- `src/mofang/eval/leaderboard.py`
  - 新增排名配置键、资格判定、最近有效 Run 与响应构建纯函数。
- `src/mofang/api/routes/leaderboard.py`
  - 新增排行榜读取 API。
- `src/mofang/tasks/generator.py`
  - 新增档位定义、depth 池与按档生成器。
- `src/mofang/api/schemas.py`
  - 更新题集创建 schema，新增删除请求 schema。
- `src/mofang/api/routes/benchmarks.py`
  - 使用按档生成器与配置摘要 ID。

### 7.2 前端

- `frontend/src/api/client.ts`
  - 新增删除与排行榜请求。
- `frontend/src/api/queries.ts`
  - 新增删除 mutation 与排行榜 query。
- `frontend/src/api/types.ts`
  - 同步新 API 契约。
- `frontend/src/pages/RunsPage.tsx`
  - Provider 分组、选择操作栏与删除交互。
- `frontend/src/components/DeleteRunDialog.tsx`
  - 单条与批量共用的自适应确认弹窗。
- `frontend/src/pages/LeaderboardPage.tsx`
  - 顶部 Tab、配置筛选、单榜与矩阵。
- `frontend/src/pages/BenchmarksPage.tsx`
  - 预设主从布局与档位配置。

## 8. 数据流

### 8.1 删除

```text
Run 页面提交 run_ids
  -> DELETE /api/runs
  -> 事务内校验存在性与终态
  -> 删除 Run 并级联清理关联数据
  -> 返回 deleted
  -> 前端刷新 runs 与 leaderboard query
```

### 8.2 排行榜

```text
页面提交 view / benchmark_id / config
  -> GET /api/leaderboard
  -> 加载 runs / providers / benchmarks
  -> eval/leaderboard.py 统一筛选与聚合
  -> 返回单榜行或矩阵单元格
  -> 前端只负责渲染
```

### 8.3 题集创建

```text
表单生成 name / cube / bands / per_band / seed
  -> POST /api/benchmarks
  -> 创建 solver
  -> generate_benchmark_by_bands
  -> 全部档位成功后计算 content_hash 并保存
  -> 返回题集详情
  -> 前端跳转详情页
```

## 9. 错误处理

| 场景 | 后端响应 | 前端行为 |
|---|---|---|
| 删除空 ID 列表 | `400` | 禁用提交并提示 |
| 删除不存在 Run | `404` | 保留弹窗与选择，展示缺失 ID |
| 删除非终态 Run | `409` | 展示不可删除 ID，提示先取消 |
| 排行榜配置不一致 | `400` | 展示配置错误 |
| 排行榜题集不存在 | `404` | 展示题集不存在 |
| 无有效排行榜成绩 | `200` 空行 | 展示空状态 |
| 题集档位无法填满 | `400` | 保留表单，展示档位与尝试次数 |
| 题集配置重复 | `409` | 展示已存在题集 ID |
| 3x3 求解器不可用 | `400` | 展示生成失败与解决提示 |

## 10. 兼容性

- 旧题集继续可读、可运行、可报告。
- 旧 Run 继续可读、可删除。
- 缺少归因字段的旧 Run 不进入严格排行榜。
- CLI 与现有脚本继续使用原深度生成器。
- 不进行 DB schema 迁移或历史数据回填。

## 11. 测试计划

### 11.1 L0 契约

- Run 删除请求与响应 schema。
- 排行榜单榜与矩阵响应 schema。
- 题集创建新 schema。
- 前端 `types.ts`、`client.test.ts` 与相关 API mock。

### 11.2 L1 后端

- 删除：单条、批量、级联清理、缺失 ID、非终态拒绝、批量原子性。
- 排行榜：
  - 完整覆盖与部分覆盖。
  - 环境侧失败与模型侧失败。
  - 取消、中断、failed。
  - 最近有效 Run 与异常标记。
  - 配置隔离与默认基线。
  - 单榜排序、矩阵无全局总分。
  - CI95、小样本与空状态。
- 题集：
  - 档位边界、题数、去重、可复现。
  - depth 池与尝试上限。
  - 任一档失败时整次不保存。
  - 配置摘要 ID 与重复创建。
  - 3x3 `near_optimal` 标记。

### 11.3 L1 前端

- Run 分组、折叠、选择、对比与删除互斥。
- 非终态不可选择。
- 删除确认弹窗与失败保留状态。
- 排行榜 Tab、配置筛选、异常标记、矩阵单元格。
- 题集预设、自定义切换、名称自动更新、随机 seed、加载与错误状态。

### 11.4 E2E 与真机抽查

- mock provider 完成一次 Run。
- 在 Run 页面删除该 Run，确认列表与排行榜刷新。
- 创建快速冒烟题集并确认四档各 1 题。
- 创建标准评测题集并确认四档各 3 题。
- 3x3 使用真实求解表完成一次小预算生成与运行抽查。

### 11.5 门禁命令

后端：

```bash
uv run pytest -m "not slow"
```

前端：

```bash
npm run typecheck
npm run test:run
npm run e2e
```

## 12. 验收标准

1. Run 页面按 Provider 配置分组，终态 Run 可单条和批量硬删除，关联数据被级联清理。
2. 非终态 Run 无法删除，批量删除要么全部成功要么全部失败。
3. 排行榜只比较同一 Harness 配置，严格排除部分覆盖和环境侧失败。
4. 模型侧失败正常计为未解出。
5. 单题集展示最近有效成绩，并在最近终态 Run 无效时显示异常标记。
6. 全部题集矩阵不产生全局加权总分。
7. 题集创建页可通过预设或自定义按参照长度档位生成题集。
8. 同名、同尺寸、同 seed 的不同配置可以共存。
9. 任一档位生成失败时不会保存部分题集。
10. 旧题集、旧 Run 与 CLI 深度生成契约保持可用。
