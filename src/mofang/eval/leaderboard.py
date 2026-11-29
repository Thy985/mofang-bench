from __future__ import annotations

import math
from typing import Any

from ..tasks.models import Benchmark

MAX_SAFE_INTEGER = 2**53 - 1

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


def _is_integer(value: Any) -> bool:
    return (
        isinstance(value, int)
        and not isinstance(value, bool)
        and 0 <= value <= MAX_SAFE_INTEGER
    )


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(value, int):
        return abs(value) <= MAX_SAFE_INTEGER
    return math.isfinite(value)


def _valid_report_shape(run: dict[str, Any]) -> bool:
    if not isinstance(run, dict):
        return False
    totals = run.get("totals")
    if not isinstance(totals, dict) or not isinstance(totals.get("partial"), bool):
        return False
    report_totals = totals.get("totals")
    attribution = totals.get("attribution")
    episodes = totals.get("episodes")
    if not isinstance(report_totals, dict) or not isinstance(attribution, dict):
        return False
    if not isinstance(episodes, list):
        return False

    tasks = report_totals.get("tasks")
    solved = report_totals.get("solved")
    ci95 = report_totals.get("ci95")
    env = attribution.get("env")
    if not _is_integer(tasks) or tasks == 0 or not _is_integer(solved):
        return False
    if solved > tasks:
        return False
    if (
        not isinstance(ci95, (list, tuple))
        or len(ci95) != 2
        or not all(_is_finite_number(value) and 0 <= value <= 1 for value in ci95)
        or ci95[0] > ci95[1]
    ):
        return False
    if not _is_integer(env):
        return False
    if len(episodes) != tasks:
        return False

    efficiency_sum = 0.0
    progress_sum = 0.0
    protocol_error_sum = 0
    for episode in episodes:
        if not isinstance(episode, dict):
            return False
        moves = episode.get("moves_used")
        reference_length = episode.get("reference_length")
        if not _is_finite_number(moves) or moves < 0:
            return False
        if not _is_finite_number(reference_length) or reference_length < 0:
            return False
        progress = episode.get("progress_ratio")
        if progress is not None and (
            not _is_finite_number(progress) or not 0 <= progress <= 1
        ):
            return False
        protocol_errors = episode.get("protocol_errors")
        if protocol_errors is not None and not _is_integer(protocol_errors):
            return False
        if reference_length > 0:
            try:
                efficiency_sum += moves / reference_length
            except OverflowError:
                return False
            if not math.isfinite(efficiency_sum):
                return False
        progress_sum += float(progress or 0)
        if not math.isfinite(progress_sum):
            return False
        protocol_error_sum += protocol_errors or 0
        if protocol_error_sum > MAX_SAFE_INTEGER:
            return False
    return True


def eligibility(
    run: dict[str, Any], benchmark: Benchmark
) -> tuple[bool, str | None]:
    if run.get("status") != "finished":
        return False, str(run.get("status"))
    if not _valid_report_shape(run):
        return False, "incomplete_report"
    totals = run["totals"]
    if totals["partial"]:
        return False, "partial_coverage"
    if totals["totals"]["tasks"] != len(benchmark.tasks):
        return False, "partial_coverage"
    if totals["attribution"]["env"] != 0:
        return False, "environment_failure"
    return True, None


def anomaly_for(run: dict[str, Any], benchmark: Benchmark) -> str | None:
    valid, reason = eligibility(run, benchmark)
    return None if valid else reason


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
    if (
        not _is_integer(task_count)
        or task_count == 0
        or not _valid_report_shape(run)
        or run["totals"]["totals"]["tasks"] != task_count
    ):
        raise ValueError("incomplete report")
    totals = run["totals"]
    episodes = totals["episodes"]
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
    benchmark_runs = [run for run in runs if run.get("benchmark_id") == benchmark.id]
    selected = select_latest(benchmark_runs, config, {benchmark.id: benchmark})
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
            metrics = row_metrics(valid, len(benchmark.tasks)) if valid else None
            cells.append({
                "benchmark_id": benchmark.id,
                "run_id": valid["id"] if valid else None,
                "solve_rate": metrics["solve_rate"] if metrics else None,
                "solved": metrics["solved"] if metrics else None,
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
