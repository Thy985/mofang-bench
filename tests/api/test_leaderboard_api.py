from copy import deepcopy

import pytest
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
        assert body["config"] == {
            "solver": "off",
            "skill": "none",
            "tool_mode": "both",
            "require_plan": False,
            "prompt_version": "v1",
        }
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


@pytest.mark.parametrize("view", ["single", "matrix"])
@pytest.mark.parametrize(
    "field_path",
    [
        pytest.param(("totals", "ci95", 0), id="ci95-low"),
        pytest.param(("totals", "ci95", 1), id="ci95-high"),
        pytest.param(("episodes", 0, "moves_used"), id="moves-used"),
        pytest.param(("episodes", 0, "reference_length"), id="reference-length"),
        pytest.param(("episodes", 0, "progress_ratio"), id="progress-ratio"),
    ],
)
def test_leaderboard_ignores_newer_incomplete_finished_report(tmp_path, view, field_path):
    client = make_client(tmp_path)
    db = client.app.state.db
    provider = create_provider(
        db, name="P", base_url="http://localhost:1/v1", model="m",
        api_key_ref="KEY",
    )
    valid_totals = {
        "partial": False,
        "totals": {"tasks": 1, "solved": 1, "ci95": [0.2, 1.0]},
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
    set_run_status(db, valid_id, "finished", totals=valid_totals)
    malformed_id = create_run(
        db, provider_id=provider.id, benchmark_id="b", tool_mode="both",
        prompt_version="v1", params={}, budget={},
    )
    malformed_totals = deepcopy(valid_totals)
    target = malformed_totals
    for key in field_path[:-1]:
        target = target[key]
    target[field_path[-1]] = 10 ** 400
    set_run_status(db, malformed_id, "finished", totals=malformed_totals)

    with client:
        response = client.get(
            "/api/leaderboard",
            params={"view": view, "benchmark_id": "b"},
        )
        assert response.status_code == 200
        body = response.json()
        cell = body["rows"][0] if view == "single" else body["rows"][0]["cells"][0]
        assert cell["run_id"] == valid_id
        assert cell["solve_rate"] == 1.0
        assert cell["solved"] == 1
        assert cell["anomaly"] == "incomplete_report"
        assert cell["anomaly_run_id"] == malformed_id
