from copy import deepcopy

import pytest

from mofang.eval.leaderboard import (
    _is_finite_number,
    anomaly_for,
    build_matrix,
    build_single_board,
    config_key,
    config_matches,
    eligibility,
    row_metrics,
    select_latest,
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


def episode(**overrides):
    return {
        "moves_used": 1,
        "reference_length": 1,
        "progress_ratio": 0.5,
        "protocol_errors": 0,
        **overrides,
    }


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
            "totals": {"tasks": tasks, "solved": 1, "ci95": [0.2, 0.8]},
            "attribution": {"env": env},
            "episodes": [episode() for _ in range(tasks)],
        },
    }
    value.update(overrides)
    return value


CONFIG = {
    "solver": "off",
    "skill": "none",
    "tool_mode": "both",
    "require_plan": False,
    "prompt_version": "v1",
}


def test_config_key_excludes_params_and_budget():
    first = run(params={"temperature": 0}, budget={"max_moves": 10})
    second = run(params={"temperature": 1}, budget={"max_moves": 99})
    assert config_key(first) == config_key(second)


def test_config_key_uses_defaults_for_legacy_runs():
    value = run()
    for field in CONFIG:
        del value[field]
    assert config_key(value) == ("off", "none", "both", False, "v1")


def test_config_matches_uses_all_ranking_fields_only():
    assert config_matches(
        run(params={"temperature": 1}, budget={"max_moves": 99}), CONFIG
    )
    mismatches = {
        "solver": "reference",
        "skill": "ortega",
        "tool_mode": "turn",
        "require_plan": True,
        "prompt_version": "v2",
    }
    for field, value in mismatches.items():
        assert not config_matches(run(**{field: value}), CONFIG), field


def test_eligibility_accepts_model_failures_but_not_env_failures():
    assert eligibility(run(), benchmark()) == (True, None)
    assert eligibility(run(env=1), benchmark()) == (False, "environment_failure")
    assert eligibility(run(partial=True), benchmark()) == (False, "partial_coverage")
    assert eligibility(run(tasks=1), benchmark()) == (False, "partial_coverage")
    assert eligibility(run(status="cancelled"), benchmark()) == (False, "cancelled")


def test_eligibility_keeps_model_side_failures():
    value = run()
    value["totals"]["attribution"]["model"] = 2
    value["totals"]["episodes"] = [
        episode(failure_code="stopped_unsolved"),
        episode(failure_code="stopped_unsolved"),
    ]
    assert eligibility(value, benchmark()) == (True, None)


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


def test_failed_status_precedes_incomplete_report():
    assert anomaly_for(run(status="failed", totals=None), benchmark()) == "failed"
    assert anomaly_for(run(status="cancelled", totals=None), benchmark()) == "cancelled"


def test_finite_number_validator_rejects_unrepresentable_integer():
    assert _is_finite_number(10 ** 400) is False


def test_zero_task_report_is_incomplete():
    value = run(tasks=0)
    value["totals"]["totals"]["solved"] = 0

    assert eligibility(value, benchmark(0)) == (False, "incomplete_report")
    with pytest.raises(ValueError, match="incomplete report"):
        row_metrics(value, 0)


def test_aggregate_efficiency_overflow_is_incomplete():
    value = run()
    value["totals"]["episodes"] = [
        episode(moves_used=1e308, reference_length=1),
        episode(moves_used=1e308, reference_length=1),
    ]

    assert eligibility(value, benchmark()) == (False, "incomplete_report")
    with pytest.raises(ValueError, match="incomplete report"):
        row_metrics(value, 2)


def test_protocol_error_sum_above_safe_integer_is_incomplete():
    value = run()
    value["totals"]["episodes"] = [
        episode(protocol_errors=2**53 - 1),
        episode(protocol_errors=1),
    ]

    assert eligibility(value, benchmark()) == (False, "incomplete_report")
    with pytest.raises(ValueError, match="incomplete report"):
        row_metrics(value, 2)


MISSING = object()
MALFORMED_REPORTS = [
    pytest.param(("totals", "partial"), 0, id="partial-not-boolean"),
    pytest.param(("totals", "totals"), [], id="score-totals-not-dict"),
    pytest.param(("totals", "attribution"), [], id="attribution-not-dict"),
    pytest.param(("totals", "attribution", "env"), MISSING, id="env-missing"),
    pytest.param(("totals", "attribution", "env"), -1, id="env-negative"),
    pytest.param(("totals", "attribution", "env"), 1.5, id="env-not-integer"),
    pytest.param(("totals", "attribution", "env"), True, id="env-boolean"),
    pytest.param(("totals", "totals", "tasks"), MISSING, id="tasks-missing"),
    pytest.param(("totals", "totals", "tasks"), True, id="tasks-boolean"),
    pytest.param(("totals", "totals", "tasks"), 2.0, id="tasks-not-integer"),
    pytest.param(("totals", "totals", "tasks"), 0, id="tasks-zero"),
    pytest.param(("totals", "totals", "solved"), MISSING, id="solved-missing"),
    pytest.param(("totals", "totals", "solved"), None, id="solved-null"),
    pytest.param(("totals", "totals", "solved"), True, id="solved-boolean"),
    pytest.param(("totals", "totals", "solved"), 1.0, id="solved-not-integer"),
    pytest.param(("totals", "totals", "solved"), -1, id="solved-negative"),
    pytest.param(("totals", "totals", "solved"), 3, id="solved-over-tasks"),
    pytest.param(("totals", "totals", "ci95"), MISSING, id="ci95-missing"),
    pytest.param(("totals", "totals", "ci95"), None, id="ci95-null"),
    pytest.param(("totals", "totals", "ci95"), [0.2], id="ci95-too-short"),
    pytest.param(("totals", "totals", "ci95"), [0.2, 0.8, 0.9], id="ci95-too-long"),
    pytest.param(("totals", "totals", "ci95"), [True, 0.8], id="ci95-boolean"),
    pytest.param(("totals", "totals", "ci95"), [-0.1, 0.8], id="ci95-low-out-of-range"),
    pytest.param(("totals", "totals", "ci95"), [0.2, 1.1], id="ci95-high-out-of-range"),
    pytest.param(("totals", "totals", "ci95"), [0.8, 0.2], id="ci95-reversed"),
    pytest.param(("totals", "totals", "ci95"), [float("nan"), 0.8], id="ci95-nan"),
    pytest.param(("totals", "totals", "ci95"), [0.2, float("inf")], id="ci95-infinite"),
    pytest.param(("totals", "totals", "ci95"), [10 ** 400, 0.8], id="ci95-low-huge-integer"),
    pytest.param(("totals", "totals", "ci95"), [0.2, 10 ** 400], id="ci95-high-huge-integer"),
    pytest.param(("totals", "totals", "ci95"), "0.2,0.8", id="ci95-not-sequence"),
    pytest.param(("totals", "episodes"), MISSING, id="episodes-missing"),
    pytest.param(("totals", "episodes"), None, id="episodes-null"),
    pytest.param(("totals", "episodes"), {}, id="episodes-not-list"),
    pytest.param(("totals", "episodes"), [], id="episodes-empty"),
    pytest.param(("totals", "episodes"), [episode()], id="episodes-too-short"),
    pytest.param(("totals", "episodes"), [episode(), "bad"], id="episode-not-dict"),
    pytest.param(("totals", "episodes", 0, "moves_used"), MISSING, id="moves-missing"),
    pytest.param(("totals", "episodes", 0, "moves_used"), None, id="moves-null"),
    pytest.param(("totals", "episodes", 0, "moves_used"), True, id="moves-boolean"),
    pytest.param(("totals", "episodes", 0, "moves_used"), -1, id="moves-negative"),
    pytest.param(("totals", "episodes", 0, "moves_used"), float("inf"), id="moves-infinite"),
    pytest.param(("totals", "episodes", 0, "moves_used"), float("nan"), id="moves-nan"),
    pytest.param(("totals", "episodes", 0, "moves_used"), 10 ** 400, id="moves-huge-integer"),
    pytest.param(("totals", "episodes", 0, "moves_used"), "1", id="moves-not-number"),
    pytest.param(("totals", "episodes", 0, "reference_length"), MISSING, id="reference-missing"),
    pytest.param(("totals", "episodes", 0, "reference_length"), None, id="reference-null"),
    pytest.param(("totals", "episodes", 0, "reference_length"), True, id="reference-boolean"),
    pytest.param(("totals", "episodes", 0, "reference_length"), -1, id="reference-negative"),
    pytest.param(("totals", "episodes", 0, "reference_length"), float("inf"), id="reference-infinite"),
    pytest.param(("totals", "episodes", 0, "reference_length"), float("nan"), id="reference-nan"),
    pytest.param(("totals", "episodes", 0, "reference_length"), 10 ** 400, id="reference-huge-integer"),
    pytest.param(("totals", "episodes", 0, "reference_length"), "1", id="reference-not-number"),
    pytest.param(("totals", "episodes", 0, "progress_ratio"), -0.1, id="progress-negative"),
    pytest.param(("totals", "episodes", 0, "progress_ratio"), 1.1, id="progress-over-one"),
    pytest.param(("totals", "episodes", 0, "progress_ratio"), True, id="progress-boolean"),
    pytest.param(("totals", "episodes", 0, "progress_ratio"), float("inf"), id="progress-infinite"),
    pytest.param(("totals", "episodes", 0, "progress_ratio"), float("nan"), id="progress-nan"),
    pytest.param(("totals", "episodes", 0, "progress_ratio"), 10 ** 400, id="progress-huge-integer"),
    pytest.param(("totals", "episodes", 0, "progress_ratio"), "0.5", id="progress-not-number"),
    pytest.param(("totals", "episodes", 0, "protocol_errors"), -1, id="protocol-negative"),
    pytest.param(("totals", "episodes", 0, "protocol_errors"), True, id="protocol-boolean"),
    pytest.param(("totals", "episodes", 0, "protocol_errors"), 1.5, id="protocol-not-integer"),
    pytest.param(("totals", "episodes", 0, "protocol_errors"), "1", id="protocol-not-number"),
    pytest.param(
        ("totals", "episodes", 0, "protocol_errors"),
        2**53,
        id="protocol-unsafe-integer",
    ),
    pytest.param(
        ("totals", "episodes", 0, "protocol_errors"),
        10**400,
        id="protocol-huge-integer",
    ),
]


@pytest.mark.parametrize(("path", "value"), MALFORMED_REPORTS)
def test_malformed_finished_reports_are_incomplete(path, value):
    malformed = deepcopy(run())
    target = malformed
    for key in path[:-1]:
        target = target[key]
    if value is MISSING:
        del target[path[-1]]
    else:
        target[path[-1]] = value

    assert eligibility(malformed, benchmark()) == (False, "incomplete_report")
    with pytest.raises(ValueError, match="incomplete report"):
        row_metrics(malformed, 2)


def test_optional_episode_metrics_may_be_absent_or_null():
    value = run()
    value["totals"]["episodes"] = [
        {"moves_used": 0, "reference_length": 0},
        {"moves_used": 1, "reference_length": 1, "progress_ratio": None, "protocol_errors": None},
    ]
    assert eligibility(value, benchmark()) == (True, None)
    assert row_metrics(value, 2)["mean_efficiency"] == 1.0


def test_newer_malformed_finished_run_preserves_older_valid_score():
    old_valid = run(id="old", created_at="2026-11-28T00:00:00Z")
    malformed = run(id="new", created_at="2026-11-29T00:00:00Z")
    del malformed["totals"]["totals"]["solved"]

    selected = select_latest(
        [old_valid, malformed], CONFIG, {"b": benchmark()}
    )

    assert selected[("p", "b")]["valid"]["id"] == "old"
    assert selected[("p", "b")]["anomaly"] == "incomplete_report"
    assert selected[("p", "b")]["anomaly_run_id"] == "new"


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
            },
            {
                "moves_used": efficiency * 2,
                "reference_length": 2,
                "progress_ratio": progress,
                "protocol_errors": 0,
            },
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


def test_single_board_ignores_terminal_runs_from_other_benchmarks():
    requested = run(
        id="requested",
        created_at="2026-11-28T00:00:00Z",
        totals={
            "partial": False,
            "totals": {"tasks": 2, "solved": 1, "ci95": [0.2, 0.8]},
            "attribution": {"env": 0},
            "episodes": [episode(), episode()],
        },
    )
    other = run(
        id="other",
        benchmark_id="other",
        created_at="2026-11-29T00:00:00Z",
        totals={
            "partial": False,
            "totals": {"tasks": 2, "solved": 2, "ci95": [0.2, 0.8]},
            "attribution": {"env": 0},
            "episodes": [episode(), episode()],
        },
    )
    providers = [type("P", (), {"id": "p", "name": "P", "model": "m"})()]

    rows = build_single_board([other, requested], benchmark(), providers, CONFIG)

    assert [(row["run_id"], row["solved"]) for row in rows] == [("requested", 1)]


def test_row_metrics_aggregates_multiple_episodes():
    value = run(
        id="multi",
        tasks=3,
        totals={
            "partial": False,
            "totals": {"tasks": 3, "solved": 2, "ci95": [0.2, 0.8]},
            "attribution": {"env": 0},
            "episodes": [
                {
                    "moves_used": 3,
                    "reference_length": 2,
                    "progress_ratio": 0.9,
                    "protocol_errors": 1,
                },
                {
                    "moves_used": 1,
                    "reference_length": 0,
                    "progress_ratio": None,
                    "protocol_errors": 2,
                },
                {
                    "moves_used": 4,
                    "reference_length": 4,
                    "progress_ratio": 0.3,
                },
            ],
        },
    )

    metrics = row_metrics(value, 3)

    assert metrics["mean_efficiency"] == 1.25
    assert metrics["mean_progress"] == pytest.approx(0.4)
    assert metrics["protocol_errors"] == 3


def test_matrix_empty_cell_has_no_score_or_anomaly():
    providers = [type("P", (), {"id": "p", "name": "P", "model": "m"})()]

    rows = build_matrix([], [benchmark()], providers, CONFIG)

    assert rows[0]["cells"] == [
        {
            "benchmark_id": "b",
            "run_id": None,
            "solve_rate": None,
            "solved": None,
            "tasks": 2,
            "anomaly": None,
            "anomaly_run_id": None,
        }
    ]


def test_matrix_invalid_only_terminal_cell_keeps_diagnostic_without_score():
    invalid = run(
        id="invalid",
        status="cancelled",
        totals=None,
        created_at="2026-11-29T00:00:00Z",
    )
    providers = [type("P", (), {"id": "p", "name": "P", "model": "m"})()]

    rows = build_matrix([invalid], [benchmark()], providers, CONFIG)

    assert rows[0]["cells"] == [
        {
            "benchmark_id": "b",
            "run_id": None,
            "solve_rate": None,
            "solved": None,
            "tasks": 2,
            "anomaly": "cancelled",
            "anomaly_run_id": "invalid",
        }
    ]


@pytest.mark.parametrize(
    ("preferred", "other"),
    [
        pytest.param(
            {"provider_id": "p1", "solved": 2},
            {"provider_id": "p2", "solved": 1},
            id="solve-rate",
        ),
        pytest.param(
            {"provider_id": "p2", "moves_used": 1},
            {"provider_id": "p1", "moves_used": 4},
            id="efficiency",
        ),
        pytest.param(
            {"provider_id": "p1", "name": "Zulu", "progress": 0.9},
            {"provider_id": "p2", "name": "Alpha", "progress": 0.8},
            id="progress",
        ),
        pytest.param(
            {"provider_id": "p2", "name": "Alpha"},
            {"provider_id": "p1", "name": "Zulu"},
            id="provider-name",
        ),
        pytest.param(
            {"provider_id": "p1"},
            {"provider_id": "p2"},
            id="provider-id",
        ),
    ],
)
def test_single_board_sort_tie_breakers(preferred, other):
    def fixture(spec):
        provider_id = spec["provider_id"]
        name = spec.get("name", "Same")
        scored_run = run(
            id=f"r-{provider_id}",
            provider_id=provider_id,
            created_at="2026-11-28T00:00:00Z",
            totals={
                "partial": False,
                "totals": {
                    "tasks": 2,
                    "solved": spec.get("solved", 1),
                    "ci95": [0.2, 0.8],
                },
                "attribution": {"env": 0},
                "episodes": [
                    {
                        "moves_used": spec.get("moves_used", 2),
                        "reference_length": 2,
                        "progress_ratio": spec.get("progress", 0.5),
                        "protocol_errors": 0,
                    },
                    {
                        "moves_used": spec.get("moves_used", 2),
                        "reference_length": 2,
                        "progress_ratio": spec.get("progress", 0.5),
                        "protocol_errors": 0,
                    },
                ],
            },
        )
        scored_provider = type(
            "P", (), {"id": provider_id, "name": name, "model": "m"}
        )()
        return scored_run, scored_provider

    preferred_run, preferred_provider = fixture(preferred)
    other_run, other_provider = fixture(other)

    rows = build_single_board(
        [other_run, preferred_run],
        benchmark(),
        [other_provider, preferred_provider],
        CONFIG,
    )

    assert [row["provider_id"] for row in rows] == [
        preferred["provider_id"],
        other["provider_id"],
    ]
