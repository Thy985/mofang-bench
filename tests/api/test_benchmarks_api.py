import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from mofang.api.app import create_app
from mofang.api.routes import benchmarks as benchmark_routes
from mofang.api.schemas import BenchmarkCreate
from mofang.cube.solver import RubikTwoPhaseClient, SolverError
from mofang.cube.table2x2 import Table2x2Solver, build_table
from mofang.store.db import Database


def make_client(tmp_path, solver_factory=None):
    db = Database(tmp_path / "t.db")
    app = create_app(
        db=db,
        provider_factory=lambda record: None,
        solver_factory=solver_factory or (
            lambda cube: Table2x2Solver(build_table(max_depth=2))
        ),
        env={},
    )
    return TestClient(app)


class TrackingSolver:
    reference_kind = "exact"

    def __init__(self, distance):
        self._distance = distance
        self.close_calls = 0

    def distance(self, state):
        return self._distance

    def close(self):
        self.close_calls += 1


def band_payload(**overrides):
    payload = {
        "name": "demo", "cube": "2x2", "bands": ["entry"],
        "per_band": 1, "seed": 3, "solver": "table",
    }
    payload.update(overrides)
    return payload


def test_generate_and_get_benchmark(tmp_path) -> None:
    client = make_client(tmp_path)
    with client:
        response = client.post("/api/benchmarks", json=band_payload())
        assert response.status_code == 201
        body = response.json()
        assert body["id"].startswith("demo-2x2-3-")
        assert len(body["id"].rsplit("-", 1)[1]) == 10
        assert body["task_count"] == 1
        assert body["tasks"][0]["bin"] == "entry"
        listed = client.get("/api/benchmarks").json()
        assert listed[0]["id"] == body["id"]
        detail = client.get(f"/api/benchmarks/{body['id']}").json()
        assert len(detail["tasks"]) == 1
        assert detail["tasks"][0]["reference_kind"] == "exact"
        assert detail["tasks"][0]["bin"] == "entry"


def test_bad_benchmark_request(tmp_path) -> None:
    client = make_client(tmp_path)
    with client:
        response = client.post("/api/benchmarks", json=band_payload(bands=[]))
        assert response.status_code == 400
        assert client.get("/api/benchmarks").json() == []


def test_duplicate_benchmark_returns_conflict(tmp_path) -> None:
    client = make_client(tmp_path)
    with client:
        assert client.post("/api/benchmarks", json=band_payload()).status_code == 201
        second = client.post("/api/benchmarks", json=band_payload())
        assert second.status_code == 409
        assert second.json()["detail"]["id"].startswith("demo-2x2-3-")


def test_concurrent_duplicate_creation_returns_one_created_and_one_conflict(
    tmp_path, monkeypatch
) -> None:
    client = make_client(tmp_path)
    barrier = threading.Barrier(2)
    original_save = benchmark_routes.save_benchmark

    def synchronized_save(*args, **kwargs):
        barrier.wait(timeout=5)
        return original_save(*args, **kwargs)

    monkeypatch.setattr(benchmark_routes, "save_benchmark", synchronized_save)
    with client:
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(
                pool.map(
                    lambda _: client.post("/api/benchmarks", json=band_payload()),
                    range(2),
                )
            )

    assert sorted(response.status_code for response in responses) == [201, 409]
    conflict = next(response for response in responses if response.status_code == 409)
    assert conflict.json()["detail"]["id"].startswith("demo-2x2-3-")
    assert len(client.get("/api/benchmarks").json()) == 1


def test_same_name_seed_with_different_band_config_is_allowed(tmp_path) -> None:
    client = make_client(tmp_path)
    with client:
        first = client.post(
            "/api/benchmarks", json=band_payload(per_band=1)
        )
        second = client.post(
            "/api/benchmarks", json=band_payload(per_band=2)
        )
        assert first.status_code == 201
        assert second.status_code == 201
        assert first.json()["id"] != second.json()["id"]


def test_band_shortfall_does_not_save_benchmark(tmp_path) -> None:
    client = make_client(tmp_path)
    with client:
        response = client.post(
            "/api/benchmarks", json=band_payload(bands=["challenge"])
        )
        assert response.status_code == 400
        assert "challenge" in response.json()["detail"]
        assert client.get("/api/benchmarks").json() == []


def test_unavailable_3x3_solver_fails_fast_with_setup_guidance(
    tmp_path,
) -> None:
    class UnavailableSolver(RubikTwoPhaseClient):
        def __init__(self) -> None:
            super().__init__()
            self.distance_calls = 0

        def solve(self, state) -> list[str]:
            self.distance_calls += 1
            raise SolverError(
                "3x3 tables missing: twophase/phase1_prun; "
                "run scripts/build_3x3_tables.py from the project root"
            )

    solver = UnavailableSolver()
    client = make_client(tmp_path, solver_factory=lambda cube: solver)
    with client:
        response = client.post(
            "/api/benchmarks",
            json=band_payload(cube="3x3", solver="rubik"),
        )

    assert response.status_code == 400
    assert "3x3 tables missing" in response.json()["detail"]
    assert "scripts/build_3x3_tables.py" in response.json()["detail"]
    assert solver.distance_calls == 1
    assert client.get("/api/benchmarks").json() == []


def test_legacy_create_payload_is_rejected(tmp_path) -> None:
    client = make_client(tmp_path)
    payload = band_payload()
    del payload["bands"]
    del payload["per_band"]
    payload["depths"] = [1]
    payload["per_depth"] = 1
    with client:
        assert client.post("/api/benchmarks", json=payload).status_code == 422


@pytest.mark.parametrize(
    ("overrides", "status"),
    [
        ({"per_band": 0}, 422),
        ({"bands": ["unknown"]}, 422),
        ({"solver": "rubik"}, 400),
        ({"cube": "3x3", "solver": "table"}, 400),
    ],
)
def test_band_create_validation(tmp_path, overrides, status) -> None:
    client = make_client(tmp_path)
    with client:
        response = client.post("/api/benchmarks", json=band_payload(**overrides))
        assert response.status_code == status
        assert client.get("/api/benchmarks").json() == []


@pytest.mark.parametrize("missing", ["seed", "solver"])
def test_band_create_independently_requires_seed_and_solver(tmp_path, missing) -> None:
    client = make_client(tmp_path)
    payload = band_payload()
    del payload[missing]
    with client:
        response = client.post("/api/benchmarks", json=payload)
        assert response.status_code == 422
        assert client.get("/api/benchmarks").json() == []


def test_benchmark_create_schema_defaults() -> None:
    payload = BenchmarkCreate(name="demo", cube="2x2", seed=3, solver="table")
    assert payload.bands == ["entry", "basic", "advanced", "challenge"]
    assert payload.per_band == 3


def test_benchmark_solver_closes_after_success_and_duplicate_skips_factory(tmp_path) -> None:
    solver = TrackingSolver(distance=1)
    factory = Mock(return_value=solver)
    client = make_client(tmp_path, solver_factory=factory)
    with client:
        created = client.post("/api/benchmarks", json=band_payload())
        assert created.status_code == 201
        benchmark_id = created.json()["id"]
        assert factory.call_count == 1
        assert solver.close_calls == 1

        duplicate = client.post("/api/benchmarks", json=band_payload())
        assert duplicate.status_code == 409
        assert duplicate.json()["detail"]["id"] == benchmark_id
        assert factory.call_count == 1
        assert solver.close_calls == 1


def test_benchmark_solver_closes_after_band_shortfall(tmp_path) -> None:
    solver = TrackingSolver(distance=None)
    factory = Mock(return_value=solver)
    client = make_client(tmp_path, solver_factory=factory)
    with client:
        response = client.post(
            "/api/benchmarks", json=band_payload(bands=["challenge"])
        )
        assert response.status_code == 400
        assert "challenge" in response.json()["detail"]
        assert client.get("/api/benchmarks").json() == []
        assert factory.call_count == 1
        assert solver.close_calls == 1


def test_benchmark_name_with_path_characters_is_rejected(tmp_path) -> None:
    client = make_client(tmp_path)
    with client:
        for char in ("/", "#", "?"):
            response = client.post(
                "/api/benchmarks",
                json=band_payload(name=f"bad{char}name"),
            )
            assert response.status_code == 400, char
            assert response.json()["detail"] == "name must not contain / # or ?"
            # 被拒的名字一条都没落库
            assert client.get("/api/benchmarks").json() == []
        # 对照用例：空格、中文、连字符都要放行——连字符本来就出现在每个拼出来的 id 里
        ok = client.post(
            "/api/benchmarks",
            json=band_payload(name="demo 基准-v1"),
        )
        assert ok.status_code == 201
        assert ok.json()["id"].startswith("demo 基准-v1-2x2-3-")


def test_benchmark_selfcheck(tmp_path) -> None:
    client = make_client(tmp_path)
    with client:
        created = client.post(
            "/api/benchmarks", json=band_payload(name="check")
        ).json()
        response = client.post(f"/api/benchmarks/{created['id']}/selfcheck")
        assert response.status_code == 200
        body = response.json()
        assert body["ok"] is True
        assert body["checked"] == 1
        assert body["items"][0]["ok"] is True
        assert body["items"][0]["moves"] == 1
        assert (
            client.post("/api/benchmarks/nope/selfcheck").status_code == 404
        )
