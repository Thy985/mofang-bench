# 严格排行榜 API 与矩阵 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 后端统一计算严格资格、最近有效 Run 与异常标记，前端展示单题集排名和全部题集矩阵，不生成跨题集总分。

**Architecture:** 新增纯函数排名模块，集中处理配置键、资格、异常优先级、指标与排序；API 路由只负责参数校验和数据加载。前端移除本地 Run 聚合，完全消费后端读取模型。

**Tech Stack:** FastAPI、SQLite、pytest、React、TypeScript、TanStack Query、Vitest、Playwright。

**Spec:** `docs/superpowers/specs/2026-11-28-run-deletion-leaderboard-benchmark-ux-design.md`（第 3.2、5、7、8.2、9、11 节）

## Global Constraints

- 排名键仅为 `solver + skill + tool_mode + require_plan + prompt_version`。
- Provider 参数与 Run budget 不参与排名键。
- 默认基线：`solver=off`、`skill=none`、`tool_mode=both`、`require_plan=false`、`prompt_version=v1`。
- 严格资格：`finished`、`totals` 存在、非 partial、题数等于题集题数、`attribution` 存在、`attribution.env == 0`。
- 模型侧失败保持资格并计为未解出；环境侧失败、取消、中断、failed、旧报告仅作诊断。
- 每个 Provider × 题集 × 配置取最近有效 Run；最近终态无效时附加异常标记。
- `queued` / `running` 不参与最近终态判断。
- 异常优先级：状态异常 → `incomplete_report` → `partial_coverage` → `environment_failure`。
- 矩阵不计算跨题集平均、加权总分或排名。
- 不修改 DB schema、SSE 契约、episode 状态机或 solver 边界；不提交、不推送。

---

## File Structure

- Create `src/mofang/eval/leaderboard.py`：配置、资格、选择、指标、排序与矩阵纯函数。
- Create `src/mofang/api/routes/leaderboard.py`：`GET /api/leaderboard`。
- Modify `src/mofang/api/app.py`：注册排行榜路由。
- Create `tests/eval/test_leaderboard.py`：排名口径单测。
- Create `tests/api/test_leaderboard_api.py`：参数与响应契约。
- Modify `frontend/src/api/types.ts`：排行榜类型。
- Modify `frontend/src/api/client.ts`：排行榜请求。
- Modify `frontend/src/api/queries.ts`：排行榜 query。
- Rewrite `frontend/src/pages/LeaderboardPage.tsx`：Tab、配置筛选、单榜与矩阵。
- Rewrite `frontend/src/pages/LeaderboardPage.test.tsx`：API 驱动视图测试。
- Modify `frontend/e2e/workbench.spec.ts`：排行榜基础冒烟。

### Task 1: 排名配置与严格资格纯函数

**Files:**
- Create: `src/mofang/eval/leaderboard.py`
- Create: `tests/eval/test_leaderboard.py`

**Interfaces:**
- Consumes: `list[dict]` 形态的 Run、`Benchmark`、`ProviderRecord`。
- Produces:
  - `config_key(run: dict) -> tuple[str, str, str, bool, str]`
  - `config_matches(run: dict, config: dict) -> bool`
  - `eligibility(run: dict, benchmark: Benchmark) -> tuple[bool, str | None]`
  - `anomaly_for(run: dict, benchmark: Benchmark) -> str | None`

- [ ] **Step 1: Write failing unit tests**

创建 `tests/eval/test_leaderboard.py`：

```python
from mofang.eval.leaderboard import (
    anomaly_for,
    config_key,
    eligibility,
)
from mofang.tasks.models import Benchmark, Task


def benchmark(task_count=2):
    return Benchmark(
        id="b", name="B", cube="2x2",
        tasks=[
            Task(
                id=str(i), cube="2x2", scramble=["R"], scramble_depth=1,
                state={}, reference_length=1, reference_kind="exact", bin="entry",
            )
            for i in range(task_count)
        ],
    )


def run(*, status="finished", partial=False, env=0, tasks=2, **overrides):
    value = {
        "id": "r",
        "provider_id": "p",
        "benchmark_id": "b",
        "solver": "off",
        "skill": "none",
        "tool_mode": "both",
        "require_plan": False,
        "prompt_version": "v1",
        "status": status,
        "totals": {
            "partial": partial,
            "totals": {"tasks": tasks, "solved": 1},
            "attribution": {"env": env},
            "episodes": [],
        },
    }
    value.update(overrides)
    return value


def test_config_key_excludes_params_and_budget():
    first = run(params={"temperature": 0}, budget={"max_moves": 10})
    second = run(params={"temperature": 1}, budget={"max_moves": 99})
    assert config_key(first) == config_key(second)


def test_eligibility_accepts_model_failures_but_not_env_failures():
    assert eligibility(run(), benchmark()) == (True, None)
    assert eligibility(run(env=1), benchmark()) == (False, "environment_failure")
    assert eligibility(run(partial=True), benchmark()) == (False, "partial_coverage")
    assert eligibility(run(tasks=1), benchmark()) == (False, "partial_coverage")
    assert eligibility(run(status="cancelled"), benchmark()) == (False, "cancelled")


def test_missing_report_and_attribution_are_incomplete():
    assert eligibility(run(totals=None), benchmark()) == (False, "incomplete_report")
    value = run()
    del value["totals"]["attribution"]
    assert eligibility(value, benchmark()) == (False, "incomplete_report")


def test_anomaly_priority():
    assert anomaly_for(run(status="interrupted", totals=None), benchmark()) == "interrupted"
    assert anomaly_for(run(totals=None), benchmark()) == "incomplete_report"
    assert anomaly_for(run(partial=True, env=1), benchmark()) == "partial_coverage"
    assert anomaly_for(run(env=1), benchmark()) == "environment_failure"
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/eval/test_leaderboard.py -v`

Expected: FAIL，模块不存在。

- [ ] **Step 3: Implement config and eligibility**

创建 `src/mofang/eval/leaderboard.py`：

```python
from __future__ import annotations

from typing import Any

from ..tasks.models import Benchmark

TERMINAL_STATUSES = frozenset(
    {"finished", "cancelled", "interrupted", "failed"}
)


def config_key(run: dict[str, Any]) -> tuple[str, str, str, bool, str]:
    return (
        run.get("solver", "off"),
        run.get("skill", "none"),
        run.get("tool_mode", "both"),
        bool(run.get("require_plan", False)),
        run.get("prompt_version", "v1"),
    )


def config_matches(run: dict[str, Any], config: dict[str, Any]) -> bool:
    expected = (
        config["solver"],
        config["skill"],
        config["tool_mode"],
        config["require_plan"],
        config["prompt_version"],
    )
    return config_key(run) == expected


def eligibility(
    run: dict[str, Any], benchmark: Benchmark
) -> tuple[bool, str | None]:
    if run.get("status") != "finished":
        return False, str(run.get("status"))
    totals = run.get("totals")
    if not isinstance(totals, dict):
        return False, "incomplete_report"
    if "partial" not in totals or "totals" not in totals:
        return False, "incomplete_report"
    attribution = totals.get("attribution")
    if not isinstance(attribution, dict) or "env" not in attribution:
        return False, "incomplete_report"
    report_totals = totals.get("totals")
    if not isinstance(report_totals, dict) or "tasks" not in report_totals:
        return False, "incomplete_report"
    if totals.get("partial") is not False:
        return False, "partial_coverage"
    if report_totals["tasks"] != len(benchmark.tasks):
        return False, "partial_coverage"
    if attribution["env"] != 0:
        return False, "environment_failure"
    return True, None


def anomaly_for(run: dict[str, Any], benchmark: Benchmark) -> str | None:
    valid, reason = eligibility(run, benchmark)
    return None if valid else reason
```

- [ ] **Step 4: Run unit tests**

Run: `uv run pytest tests/eval/test_leaderboard.py -v`

Expected: PASS。

### Task 2: 最近有效 Run、指标与排序

**Files:**
- Modify: `src/mofang/eval/leaderboard.py`
- Modify: `tests/eval/test_leaderboard.py`

**Interfaces:**
- Produces:
  - `select_latest(runs: list[dict], config: dict, benchmarks_by_id: dict[str, Benchmark]) -> dict[tuple[str, str], dict]`
  - `row_metrics(run: dict, task_count: int) -> dict`
  - `build_single_board(runs, benchmark, providers, config) -> list[dict]`
  - `build_matrix(runs, benchmarks, providers, config) -> list[dict]`

- [ ] **Step 1: Add failing selection and metric tests**

在 `tests/eval/test_leaderboard.py` 增加：

```python
from mofang.eval.leaderboard import build_matrix, build_single_board, select_latest

CONFIG = {
    "solver": "off", "skill": "none", "tool_mode": "both",
    "require_plan": False, "prompt_version": "v1",
}


def test_select_latest_valid_and_latest_terminal_anomaly():
    old_valid = run(id="old", created_at="2026-11-28T00:00:00Z")
    new_invalid = run(
        id="new", status="cancelled", created_at="2026-11-29T00:00:00Z"
    )
    running = run(id="running", status="running", created_at="2026-11-30T00:00:00Z")
    selected = select_latest(
        [old_valid, new_invalid, running], CONFIG, {"b": benchmark()}
    )
    item = selected[("p", "b")]
    assert item["valid"]["id"] == "old"
    assert item["anomaly"] == "cancelled"
    assert item["anomaly_run_id"] == "new"


def test_select_latest_isolates_harness_config():
    baseline = run(id="baseline", created_at="2026-11-28T00:00:00Z")
    assist = run(
        id="assist", solver="assist", created_at="2026-11-29T00:00:00Z"
    )
    selected = select_latest(
        [baseline, assist], CONFIG, {"b": benchmark()}
    )
    assert selected[("p", "b")]["valid"]["id"] == "baseline"


def test_single_board_metrics_sort_and_small_sample():
    def scored(provider_id, name, rate, efficiency, progress, created):
        episodes = [
            {
                "moves_used": efficiency * 2,
                "reference_length": 2,
                "progress_ratio": progress,
                "protocol_errors": 1,
            }
        ]
        return run(
            id=f"r-{provider_id}", provider_id=provider_id,
            created_at=created,
            totals={
                "partial": False,
                "totals": {"tasks": 2, "solved": rate, "ci95": [0.2, 0.8]},
                "attribution": {"env": 0},
                "episodes": episodes,
            },
        ), name

    p1, n1 = scored("p1", "A", 2, 1.0, 0.9, "2026-11-28T00:00:00Z")
    p2, n2 = scored("p2", "B", 2, 1.2, 0.8, "2026-11-28T00:00:00Z")
    providers = [
        type("P", (), {"id": "p1", "name": n1, "model": "m1"})(),
        type("P", (), {"id": "p2", "name": n2, "model": "m2"})(),
    ]
    rows = build_single_board([p2, p1], benchmark(), providers, CONFIG)
    assert [row["provider_id"] for row in rows] == ["p1", "p2"]
    assert rows[0]["mean_efficiency"] == 1.0
    assert rows[0]["mean_progress"] == 0.9
    assert rows[0]["protocol_errors"] == 1
    assert rows[0]["small_sample"] is True


def test_matrix_keeps_invalid_diagnostics_without_global_score():
    valid = run(id="valid", created_at="2026-11-28T00:00:00Z")
    invalid = run(
        id="invalid", status="cancelled", created_at="2026-11-29T00:00:00Z"
    )
    providers = [type("P", (), {"id": "p", "name": "P", "model": "m"})()]
    rows = build_matrix([valid, invalid], [benchmark()], providers, CONFIG)
    assert rows[0]["cells"][0]["run_id"] == "valid"
    assert rows[0]["cells"][0]["anomaly"] == "cancelled"
    assert rows[0]["cells"][0]["anomaly_run_id"] == "invalid"
    assert "total" not in rows[0]
    assert "score" not in rows[0]
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/eval/test_leaderboard.py -v`

Expected: FAIL，函数未定义。

- [ ] **Step 3: Implement selection and board builders**

在 `src/mofang/eval/leaderboard.py` 增加：

```python
def select_latest(
    runs: list[dict[str, Any]],
    config: dict[str, Any],
    benchmarks_by_id: dict[str, Benchmark],
) -> dict[tuple[str, str], dict[str, Any]]:
    grouped: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for run in runs:
        if config_matches(run, config) and run.get("status") in TERMINAL_STATUSES:
            grouped.setdefault((run["provider_id"], run["benchmark_id"]), []).append(run)
    selected = {}
    for key, items in grouped.items():
        ordered = sorted(items, key=lambda item: item["created_at"], reverse=True)
        valid = None
        for run in ordered:
            ok, _ = eligibility(run, benchmarks_by_id[key[1]])
            if ok:
                valid = run
                break
        latest = ordered[0]
        ok, reason = eligibility(latest, benchmarks_by_id[key[1]])
        selected[key] = {
            "valid": valid,
            "anomaly": None if ok else reason,
            "anomaly_run_id": None if ok else latest["id"],
        }
    return selected


def row_metrics(run: dict[str, Any], task_count: int) -> dict[str, Any]:
    totals = run["totals"]
    episodes = totals.get("episodes", [])
    efficiencies = [
        episode["moves_used"] / episode["reference_length"]
        for episode in episodes
        if episode.get("reference_length", 0) > 0
    ]
    progress = [float(episode.get("progress_ratio") or 0) for episode in episodes]
    return {
        "run_id": run["id"],
        "solve_rate": totals["totals"]["solved"] / task_count,
        "ci95": totals["totals"]["ci95"],
        "solved": totals["totals"]["solved"],
        "tasks": task_count,
        "mean_efficiency": sum(efficiencies) / len(efficiencies) if efficiencies else 0.0,
        "mean_progress": sum(progress) / len(progress) if progress else 0.0,
        "protocol_errors": sum(int(episode.get("protocol_errors") or 0) for episode in episodes),
        "small_sample": task_count < 10,
    }


def build_single_board(runs, benchmark, providers, config):
    selected = select_latest(runs, config, {benchmark.id: benchmark})
    provider_by_id = {provider.id: provider for provider in providers}
    rows = []
    for (provider_id, benchmark_id), item in selected.items():
        if benchmark_id != benchmark.id or item["valid"] is None:
            continue
        provider = provider_by_id[provider_id]
        rows.append({
            "provider_id": provider_id,
            "provider_name": provider.name,
            "model": provider.model,
            **row_metrics(item["valid"], len(benchmark.tasks)),
            "anomaly": item["anomaly"],
            "anomaly_run_id": item["anomaly_run_id"],
        })
    return sorted(
        rows,
        key=lambda row: (
            -row["solve_rate"], row["mean_efficiency"], -row["mean_progress"],
            row["provider_name"], row["provider_id"],
        ),
    )


def build_matrix(runs, benchmarks, providers, config):
    by_id = {benchmark.id: benchmark for benchmark in benchmarks}
    selected = select_latest(runs, config, by_id)
    rows = []
    for provider in providers:
        cells = []
        for benchmark in benchmarks:
            item = selected.get((provider.id, benchmark.id))
            if item is None:
                cells.append({
                    "benchmark_id": benchmark.id, "run_id": None,
                    "solve_rate": None, "solved": None,
                    "tasks": len(benchmark.tasks), "anomaly": None,
                    "anomaly_run_id": None,
                })
                continue
            valid = item["valid"]
            cells.append({
                "benchmark_id": benchmark.id,
                "run_id": valid["id"] if valid else None,
                "solve_rate": valid["totals"]["totals"]["solved"] / len(benchmark.tasks) if valid else None,
                "solved": valid["totals"]["totals"]["solved"] if valid else None,
                "tasks": len(benchmark.tasks),
                "anomaly": item["anomaly"],
                "anomaly_run_id": item["anomaly_run_id"],
            })
        rows.append({
            "provider_id": provider.id,
            "provider_name": provider.name,
            "model": provider.model,
            "cells": cells,
        })
    return rows
```

- [ ] **Step 4: Run unit tests**

Run: `uv run pytest tests/eval/test_leaderboard.py -v`

Expected: PASS。

### Task 3: 排行榜 API

**Files:**
- Create: `src/mofang/api/routes/leaderboard.py`
- Modify: `src/mofang/api/app.py`
- Create: `tests/api/test_leaderboard_api.py`

**Interfaces:**
- Consumes: `list_runs`、`list_providers`、`list_benchmarks`、`get_benchmark`、`build_single_board`、`build_matrix`。
- Produces: `GET /api/leaderboard` 单榜与矩阵 JSON。

- [ ] **Step 1: Write failing API tests**

创建 `tests/api/test_leaderboard_api.py`：

```python
from fastapi.testclient import TestClient

from mofang.api.app import create_app
from mofang.cube.state import CubeState
from mofang.store.db import Database
from mofang.tasks.models import Benchmark, Task
from mofang.store.benchmarks import save_benchmark
from mofang.store.providers import create_provider
from mofang.store.runs import create_run, set_run_status


def make_client(tmp_path):
    db = Database(tmp_path / "t.db")
    db.initialize()
    benchmark = Benchmark(
        id="b", name="B", cube="2x2",
        tasks=[Task(id="t", cube="2x2", scramble=["R"], scramble_depth=1,
                    state=CubeState.solved(2).to_json(), reference_length=1,
                    reference_kind="exact", bin="entry")],
    )
    save_benchmark(db, benchmark, {})
    app = create_app(
        db=db,
        provider_factory=lambda record: None,
        solver_factory=lambda cube: None,
        env={},
    )
    return TestClient(app)


def test_leaderboard_defaults_and_empty_rows(tmp_path):
    client = make_client(tmp_path)
    with client:
        response = client.get("/api/leaderboard", params={"benchmark_id": "b"})
        assert response.status_code == 200
        body = response.json()
        assert body["view"] == "single"
        assert body["config"]["prompt_version"] == "v1"
        assert body["rows"] == []

        matrix = client.get("/api/leaderboard", params={"view": "matrix"})
        assert matrix.status_code == 200
        assert matrix.json()["benchmarks"][0]["id"] == "b"


def test_leaderboard_rejects_bad_contract(tmp_path):
    client = make_client(tmp_path)
    with client:
        assert client.get("/api/leaderboard").status_code == 400
        assert client.get(
            "/api/leaderboard", params={"benchmark_id": "missing"}
        ).status_code == 404
        assert client.get(
            "/api/leaderboard",
            params={"benchmark_id": "b", "require_plan": "false", "prompt_version": "v2-plan"},
        ).status_code == 400


def test_leaderboard_returns_valid_row_and_latest_anomaly(tmp_path):
    client = make_client(tmp_path)
    db = client.app.state.db
    provider = create_provider(
        db, name="P", base_url="http://localhost:1/v1", model="m",
        api_key_ref="KEY",
    )
    totals = {
        "partial": False,
        "totals": {"tasks": 1, "solved": 1, "solve_rate": 1.0, "ci95": [0.2, 1.0]},
        "attribution": {"env": 0},
        "episodes": [{
            "moves_used": 1, "reference_length": 1,
            "progress_ratio": 1.0, "protocol_errors": 0,
        }],
    }
    valid_id = create_run(
        db, provider_id=provider.id, benchmark_id="b", tool_mode="both",
        prompt_version="v1", params={}, budget={},
    )
    set_run_status(db, valid_id, "finished", totals=totals)
    invalid_id = create_run(
        db, provider_id=provider.id, benchmark_id="b", tool_mode="both",
        prompt_version="v1", params={}, budget={},
    )
    set_run_status(db, invalid_id, "cancelled")

    with client:
        response = client.get("/api/leaderboard", params={"benchmark_id": "b"})
        assert response.status_code == 200
        row = response.json()["rows"][0]
        assert row["run_id"] == valid_id
        assert row["solve_rate"] == 1.0
        assert row["anomaly"] == "cancelled"
        assert row["anomaly_run_id"] == invalid_id
```

- [ ] **Step 2: Run API tests to verify they fail**

Run: `uv run pytest tests/api/test_leaderboard_api.py -v`

Expected: FAIL，路由不存在。

- [ ] **Step 3: Implement route and register it**

创建 `src/mofang/api/routes/leaderboard.py`：

```python
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request

from ...eval.leaderboard import build_matrix, build_single_board
from ...store.benchmarks import get_benchmark, list_benchmarks
from ...store.providers import list_providers
from ...store.runs import list_runs

router = APIRouter(prefix="/api/leaderboard", tags=["leaderboard"])


@router.get("")
def leaderboard(
    request: Request,
    view: Literal["single", "matrix"] = "single",
    benchmark_id: str | None = None,
    solver: Literal["off", "assist"] = "off",
    skill: Literal["none", "ortega", "lbl"] = "none",
    tool_mode: Literal["both", "turn_only", "batch_only"] = "both",
    require_plan: bool = False,
    prompt_version: str = "v1",
) -> dict:
    expected_prompt = "v2-plan" if require_plan else "v1"
    if prompt_version != expected_prompt:
        raise HTTPException(400, "require_plan and prompt_version must match")
    if view == "single" and not benchmark_id:
        raise HTTPException(400, "benchmark_id is required for single view")

    config = {
        "solver": solver,
        "skill": skill,
        "tool_mode": tool_mode,
        "require_plan": require_plan,
        "prompt_version": prompt_version,
    }
    db = request.app.state.db
    runs = list_runs(db)
    providers = list_providers(db)

    if view == "single":
        benchmark = get_benchmark(db, benchmark_id or "")
        if benchmark is None:
            raise HTTPException(404, "benchmark not found")
        return {
            "view": "single",
            "config": config,
            "benchmark": {
                "id": benchmark.id,
                "name": benchmark.name,
                "cube": benchmark.cube,
                "task_count": len(benchmark.tasks),
            },
            "rows": build_single_board(runs, benchmark, providers, config),
        }

    summaries = list_benchmarks(db)
    benchmarks = [get_benchmark(db, item["id"]) for item in summaries]
    benchmarks = [benchmark for benchmark in benchmarks if benchmark is not None]
    return {
        "view": "matrix",
        "config": config,
        "benchmarks": [
            {
                "id": benchmark.id,
                "name": benchmark.name,
                "cube": benchmark.cube,
                "task_count": len(benchmark.tasks),
            }
            for benchmark in benchmarks
        ],
        "rows": build_matrix(runs, benchmarks, providers, config),
    }
```

在 `src/mofang/api/app.py` 导入并注册：

```python
from .routes import leaderboard

app.include_router(leaderboard.router)
```

必须注册在 SPA catch-all 之前。

- [ ] **Step 4: Run API tests**

Run: `uv run pytest tests/api/test_leaderboard_api.py -v`

Expected: PASS。

### Task 4: 前端契约与 Query

**Files:**
- Modify: `frontend/src/api/types.ts`
- Modify: `frontend/src/api/client.ts`
- Modify: `frontend/src/api/queries.ts`
- Test: `frontend/src/api/client.test.ts`

**Interfaces:**
- Produces: `LeaderboardConfig`、`LeaderboardSingle`、`LeaderboardMatrix`、`api.leaderboard.get`、`useLeaderboard`。

- [ ] **Step 1: Add types**

在 `frontend/src/api/types.ts` 增加：

```ts
export interface LeaderboardConfig {
  solver: SolverMode
  skill: SkillMode
  tool_mode: ToolMode
  require_plan: boolean
  prompt_version: 'v1' | 'v2-plan'
}

export interface LeaderboardRow {
  provider_id: string
  provider_name: string
  model: string
  run_id: string
  solve_rate: number
  ci95: [number, number]
  solved: number
  tasks: number
  mean_efficiency: number
  mean_progress: number
  protocol_errors: number
  small_sample: boolean
  anomaly: string | null
  anomaly_run_id?: string | null
}

export interface LeaderboardSingle {
  view: 'single'
  config: LeaderboardConfig
  benchmark: { id: string; name: string; cube: CubeKind; task_count: number }
  rows: LeaderboardRow[]
}

export interface LeaderboardMatrixCell {
  benchmark_id: string
  run_id: string | null
  solve_rate: number | null
  solved: number | null
  tasks: number
  anomaly: string | null
  anomaly_run_id?: string | null
}

export interface LeaderboardMatrix {
  view: 'matrix'
  config: LeaderboardConfig
  benchmarks: Array<{ id: string; name: string; cube: CubeKind; task_count: number }>
  rows: Array<{
    provider_id: string
    provider_name: string
    model: string
    cells: LeaderboardMatrixCell[]
  }>
}
```

- [ ] **Step 2: Add client and query**

在 `frontend/src/api/client.ts` 顶部类型导入中增加 `LeaderboardSingle` 与 `LeaderboardMatrix`，并增加：

```ts
leaderboard: {
  get: (params: {
    view: 'single' | 'matrix'
    benchmarkId?: string
    config: {
      solver: 'off' | 'assist'
      skill: 'none' | 'ortega' | 'lbl'
      tool_mode: 'both' | 'turn_only' | 'batch_only'
      require_plan: boolean
      prompt_version: 'v1' | 'v2-plan'
    }
  }) => {
    const query = new URLSearchParams({
      view: params.view,
      solver: params.config.solver,
      skill: params.config.skill,
      tool_mode: params.config.tool_mode,
      require_plan: String(params.config.require_plan),
      prompt_version: params.config.prompt_version,
    })
    if (params.benchmarkId) query.set('benchmark_id', params.benchmarkId)
    return request<LeaderboardSingle | LeaderboardMatrix>(`/leaderboard?${query}`)
  },
},
```

在 `frontend/src/api/queries.ts` 顶部类型导入中增加 `LeaderboardConfig`，并增加：

```ts
export function useLeaderboard(
  view: 'single' | 'matrix',
  benchmarkId: string | undefined,
  config: LeaderboardConfig,
) {
  return useQuery({
    queryKey: ['leaderboard', view, benchmarkId ?? '', config],
    queryFn: () => api.leaderboard.get({ view, benchmarkId, config }),
    enabled: view === 'matrix' || Boolean(benchmarkId),
  })
}
```

- [ ] **Step 3: Add client test**

```ts
it('requests the strict leaderboard contract', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ view: 'single', config: {}, rows: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }),
  )
  await api.leaderboard.get({
    view: 'single',
    benchmarkId: 'b',
    config: {
      solver: 'off', skill: 'none', tool_mode: 'both',
      require_plan: false, prompt_version: 'v1',
    },
  })
  expect(fetchMock.mock.calls[0][0]).toContain('/leaderboard?')
  expect(fetchMock.mock.calls[0][0]).toContain('benchmark_id=b')
})
```

- [ ] **Step 4: Run frontend contract tests**

Run: `cd frontend && npm run test:run -- src/api/client.test.ts`

Expected: PASS。

### Task 5: 单榜与矩阵页面

**Files:**
- Rewrite: `frontend/src/pages/LeaderboardPage.tsx`
- Rewrite: `frontend/src/pages/LeaderboardPage.test.tsx`

**Interfaces:**
- Consumes: `useLeaderboard`、`useBenchmarks`。
- Produces: 顶部 Tab、Harness 配置筛选、单榜表格、矩阵表格、异常链接与空状态。

- [ ] **Step 1: Write failing view tests**

新测试通过 mock `useLeaderboard` 返回后端响应，至少覆盖：

```tsx
it('renders strict single-board rows and anomaly link', () => {
  vi.mocked(useLeaderboard).mockReturnValue({
    data: {
      view: 'single',
      config: baseline,
      benchmark: { id: 'b', name: 'B', cube: '2x2', task_count: 12 },
      rows: [{
        provider_id: 'p', provider_name: 'P', model: 'm', run_id: 'r',
        solve_rate: 0.5, ci95: [0.2, 0.8], solved: 6, tasks: 12,
        mean_efficiency: 1.1, mean_progress: 0.7, protocol_errors: 2,
        small_sample: false, anomaly: 'environment_failure', anomaly_run_id: 'bad',
      }],
    },
  } as never)

  render(<LeaderboardPage />)
  expect(screen.getByText('50%')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: /environment_failure/ }))
    .toHaveAttribute('href', '/runs/bad')
})

it('renders matrix cells without a total column', () => {
  vi.mocked(useLeaderboard).mockReturnValue({
    data: {
      view: 'matrix', config: baseline,
      benchmarks: [{ id: 'b', name: 'B', cube: '2x2', task_count: 12 }],
      rows: [{
        provider_id: 'p', provider_name: 'P', model: 'm',
        cells: [{
          benchmark_id: 'b', run_id: 'r', solve_rate: 0.5,
          solved: 6, tasks: 12, anomaly: null,
        }],
      }],
    },
  } as never)

  render(<LeaderboardPage />)
  expect(screen.queryByRole('columnheader', { name: /总分|加权/ })).toBeNull()
  expect(screen.getByRole('link', { name: /50%/ })).toHaveAttribute('href', '/runs/r')
})
```

同时覆盖：默认单榜、切换到矩阵、配置变更触发新 query、无有效成绩空状态、小样本提示。

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd frontend && npm run test:run -- src/pages/LeaderboardPage.test.tsx`

Expected: FAIL，旧页面仍聚合 `useRuns`。

- [ ] **Step 3: Replace page with API-driven views**

页面状态：

```tsx
const [view, setView] = useState<'single' | 'matrix'>('single')
const [benchmarkId, setBenchmarkId] = useState('')
const [config, setConfig] = useState<LeaderboardConfig>({
  solver: 'off', skill: 'none', tool_mode: 'both',
  require_plan: false, prompt_version: 'v1',
})
const board = useLeaderboard(view, benchmarkId || undefined, config)
const benchmarks = useBenchmarks()
```

`require_plan` 变更时同步 `prompt_version`：

```tsx
function setRequirePlan(value: boolean) {
  setConfig((current) => ({
    ...current,
    require_plan: value,
    prompt_version: value ? 'v2-plan' : 'v1',
  }))
}
```

顶部 Tab 使用现有 `Button`：

```tsx
<Button variant={view === 'single' ? 'primary' : 'secondary'} onClick={() => setView('single')}>
  单题集排名
</Button>
<Button variant={view === 'matrix' ? 'primary' : 'secondary'} onClick={() => setView('matrix')}>
  全部题集矩阵
</Button>
```

单榜表列：排名、Provider/模型、解出率、CI95、效率、平均进度、协议错误、样本量、异常。`small_sample` 显示“小样本 N<10”。有效 Run 链接 `/runs/{run_id}`，异常链接 `/runs/{anomaly_run_id}`。

矩阵表列：Provider/模型 + `board.data.benchmarks`。每格：

```tsx
{cell.run_id ? (
  <Link to={`/runs/${encodeURIComponent(cell.run_id)}`}>
    {formatPercent(cell.solve_rate)} · {cell.solved}/{cell.tasks}
  </Link>
) : (
  <span>无有效成绩</span>
)}
{cell.anomaly && cell.anomaly_run_id && (
  <Link to={`/runs/${encodeURIComponent(cell.anomaly_run_id)}`}>
    {cell.anomaly}
  </Link>
)}
```

`rows.length === 0` 时展示 EmptyState；不得生成零分行或跨题集汇总。

- [ ] **Step 4: Run page tests**

Run: `cd frontend && npm run test:run -- src/pages/LeaderboardPage.test.tsx`

Expected: PASS。

### Task 6: 门禁与 E2E

**Files:**
- Modify: `frontend/e2e/workbench.spec.ts`

- [ ] **Step 1: Add leaderboard smoke**

在 mock provider 完成一次 Run 后：

```ts
await page.goto('/leaderboard')
await expect(page.getByRole('button', { name: '单题集排名' })).toBeVisible()
await page.getByLabel('题集筛选').selectOption('e2e-2x2-3')
await expect(page.getByTestId('leaderboard-row')).toHaveCount(1)
await page.getByRole('button', { name: '全部题集矩阵' }).click()
await expect(page.getByTestId('leaderboard-matrix')).toBeVisible()
```

若题集创建批次已改为配置摘要 ID，选择器使用创建响应中的实际 ID，不硬编码旧 ID。

- [ ] **Step 2: Run backend gate**

Run: `uv run pytest -m "not slow"`

Expected: 全绿。

- [ ] **Step 3: Run frontend gates**

Run: `cd frontend && npm run typecheck && npm run test:run && npm run build`

Expected: 0 TypeScript error，Vitest 全绿，构建成功。

- [ ] **Step 4: Run E2E**

Run: `cd frontend && npm run e2e`

Expected: 全绿；端口冲突时先定位并释放，不跳过。
