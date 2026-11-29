from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, Request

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
