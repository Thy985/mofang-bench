import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mofang.api.app import create_app
from mofang.cube.solver import RubikTwoPhaseClient
from mofang.models.provider import FakeProvider, ModelTurn
from mofang.store.db import Database


class EmptyTurnProvider(FakeProvider):
    async def chat(self, messages, tools, params):
        self.calls.append(list(messages))
        return ModelTurn()


@pytest.mark.slow
def test_real_3x3_benchmark_generation_and_small_budget_run(tmp_path: Path) -> None:
    db = Database(tmp_path / "3x3-smoke.db")
    db.initialize()
    app = create_app(
        db=db,
        provider_factory=lambda record: EmptyTurnProvider([]),
        solver_factory=lambda cube: RubikTwoPhaseClient(),
        env={},
    )
    with TestClient(app) as client:
        response = client.post(
            "/api/benchmarks",
            json={
                "name": "3x3 smoke",
                "cube": "3x3",
                "solver": "rubik",
                "bands": ["entry"],
                "per_band": 1,
                "seed": 106,
            },
        )
        assert response.status_code == 201, response.text
        benchmark = response.json()
        assert len(benchmark["tasks"]) == 1
        assert benchmark["tasks"][0]["reference_kind"] == "near_optimal"
        assert benchmark["tasks"][0]["reference_length"] > 0

        provider_id = client.post(
            "/api/providers",
            json={
                "name": "fake",
                "base_url": "http://127.0.0.1:1/v1",
                "model": "fake",
                "api_key_ref": "UNUSED",
            },
        ).json()["id"]
        created = client.post(
            "/api/runs",
            json={
                "provider_id": provider_id,
                "benchmark_id": benchmark["id"],
                "budget": {
                    "max_moves": 2,
                    "max_tool_calls": 2,
                    "max_seconds": 30,
                    "turn_timeout": 10,
                },
            },
        )
        assert created.status_code == 202, created.text
        run_id = created.json()["id"]
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            run = client.get(f"/api/runs/{run_id}").json()["run"]
            if run["status"] not in ("queued", "running"):
                break
            time.sleep(0.05)
        assert run["status"] == "finished", run
        detail = client.get(f"/api/runs/{run_id}").json()
        assert len(detail["episodes"]) == 1
        report = client.get(f"/api/runs/{run_id}/report").json()
        assert report["partial"] is False
        assert report["attribution"]["env"] == 0
        assert report["attribution"]["model"] == 1
        assert report["attribution"]["codes"] == {"stopped_unsolved": 1}
