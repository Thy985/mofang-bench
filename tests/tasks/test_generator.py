import json

import pytest

from mofang.cube.solver import FakeSolver
from mofang.cube.state import CubeState
from mofang.tasks.generator import (
    BAND_DEFINITIONS,
    BAND_ORDER,
    band_benchmark_id,
    band_for_length,
    benchmark_config_digest,
    bin_for_length,
    generate_benchmark,
    generate_benchmark_by_bands,
    normalize_bands,
)
from mofang.tasks.models import Benchmark


def test_bin_for_length() -> None:
    assert bin_for_length(1) == "1"
    assert bin_for_length(4) == "4-5"
    assert bin_for_length(7) == "6-10"
    assert bin_for_length(18) == "11-20"


def test_generate_is_reproducible() -> None:
    solver = FakeSolver()
    solver.distance = lambda state: 3  # type: ignore[method-assign]
    first = generate_benchmark(
        name="demo", cube="2x2", depths=[1, 2], per_depth=2, seed=42, solver=solver
    )
    second = generate_benchmark(
        name="demo", cube="2x2", depths=[1, 2], per_depth=2, seed=42, solver=solver
    )
    assert [task.state for task in first.tasks] == [task.state for task in second.tasks]
    assert len(first.tasks) == 4


def test_generate_has_no_duplicate_states() -> None:
    solver = FakeSolver()
    solver.distance = lambda state: 2  # type: ignore[method-assign]
    benchmark = generate_benchmark(
        name="demo", cube="2x2", depths=[1, 2, 3], per_depth=3, seed=7, solver=solver
    )
    keys = [CubeState.from_json(task.state).key() for task in benchmark.tasks]
    assert len(keys) == len(set(keys))


def test_benchmark_hash_and_round_trip(tmp_path) -> None:
    solver = FakeSolver()
    solver.distance = lambda state: 1  # type: ignore[method-assign]
    benchmark = generate_benchmark(
        name="demo", cube="2x2", depths=[1], per_depth=1, seed=1, solver=solver
    )
    path = tmp_path / "bench.json"
    benchmark.save(path)
    loaded = Benchmark.load(path)
    assert loaded.content_hash == benchmark.content_hash
    assert loaded.tasks == benchmark.tasks


@pytest.mark.parametrize(
    ("cube", "length", "expected"),
    [
        ("2x2", 1, "entry"), ("2x2", 3, "entry"),
        ("2x2", 4, "basic"), ("2x2", 5, "basic"),
        ("2x2", 6, "advanced"), ("2x2", 10, "advanced"),
        ("2x2", 11, "challenge"), ("2x2", 20, "challenge"),
        ("3x3", 10, "entry"), ("3x3", 11, "basic"),
        ("3x3", 13, "basic"), ("3x3", 14, "advanced"),
        ("3x3", 16, "advanced"), ("3x3", 17, "challenge"),
        ("3x3", 20, "challenge"), ("3x3", 21, None),
    ],
)
def test_band_boundaries(cube, length, expected):
    assert band_for_length(cube, length) == expected


def test_band_normalization_and_digest():
    assert normalize_bands("2x2", ["challenge", "entry"]) == ["entry", "challenge"]
    assert normalize_bands("2x2", ["entry", "entry"]) == ["entry"]
    first = benchmark_config_digest(
        name="demo", cube="2x2", bands=["challenge", "entry"],
        per_band=1, seed=3, solver="table",
    )
    second = benchmark_config_digest(
        name="demo", cube="2x2", bands=["entry", "challenge"],
        per_band=1, seed=3, solver="table",
    )
    assert first == second
    assert band_benchmark_id(
        name="demo", cube="2x2", bands=["entry"], per_band=1,
        seed=3, solver="table",
    ) == "demo-2x2-3-" + benchmark_config_digest(
        name="demo", cube="2x2", bands=["entry"], per_band=1,
        seed=3, solver="table",
    )[:10]


def test_band_order_is_stable():
    assert BAND_ORDER == ("entry", "basic", "advanced", "challenge")


def test_band_definitions_have_exact_depth_pools():
    assert BAND_DEFINITIONS == {
        "2x2": {
            "entry": {"min": 1, "max": 3, "depths": (1, 2, 3)},
            "basic": {"min": 4, "max": 5, "depths": (3, 4, 5)},
            "advanced": {"min": 6, "max": 10, "depths": (6, 7, 8, 9, 10)},
            "challenge": {"min": 11, "max": None, "depths": (10, 11)},
        },
        "3x3": {
            "entry": {"min": 1, "max": 10, "depths": (5, 6, 7, 8)},
            "basic": {"min": 11, "max": 13, "depths": (7, 8, 9, 10)},
            "advanced": {"min": 14, "max": 16, "depths": (8, 9, 10, 11, 12)},
            "challenge": {"min": 17, "max": 20, "depths": (12, 13, 14, 15, 16)},
        },
    }


def test_band_digest_has_canonical_vector():
    assert benchmark_config_digest(
        name="demo", cube="2x2", bands=["challenge", "entry"],
        per_band=1, seed=3, solver="table",
    ) == "1efd04e73bef56f1a6914dcac76146994babdd8fb5c45ac12273019c78c2d87d"


def test_band_digest_excludes_name():
    first = benchmark_config_digest(
        name="demo", cube="2x2", bands=["challenge", "entry"],
        per_band=1, seed=3, solver="table",
    )
    renamed = benchmark_config_digest(
        name="renamed", cube="2x2", bands=["challenge", "entry"],
        per_band=1, seed=3, solver="table",
    )
    assert renamed == first


@pytest.mark.parametrize(
    ("cube", "bands", "message"),
    [
        ("4x4", ["entry"], "cube must be 2x2 or 3x3"),
        ("2x2", [], "bands must not be empty"),
        ("2x2", ["entry", "unknown"], "unknown bands: unknown"),
    ],
)
def test_normalize_bands_rejects_invalid_inputs(cube, bands, message):
    with pytest.raises(ValueError, match=f"^{message}$"):
        normalize_bands(cube, bands)


class ConstantSolver:
    def __init__(self, length, kind="exact"):
        self.length = length
        self.reference_kind = kind

    def distance(self, state):
        return self.length


def test_generate_by_bands_is_reproducible_and_deduplicated(monkeypatch):
    import mofang.tasks.generator as generator

    candidate_scrambles = [["R"], ["R"], ["R2"], ["R'"]]
    scrambles = iter(candidate_scrambles * 2)
    monkeypatch.setattr(
        generator, "generate_scramble", lambda *_: next(scrambles)
    )

    kwargs = dict(
        name="demo", cube="2x2", bands=["entry"], per_band=3,
        seed=7, solver=ConstantSolver(3),
    )
    first = generate_benchmark_by_bands(**kwargs)
    second = generate_benchmark_by_bands(**kwargs)
    assert [task.model_dump() for task in first.tasks] == [
        task.model_dump() for task in second.tasks
    ]
    assert len(first.tasks) == 3
    assert len({json.dumps(task.state, sort_keys=True) for task in first.tasks}) == 3
    assert [task.id for task in first.tasks] == [
        "2x2-entry-1", "2x2-entry-2", "2x2-entry-3"
    ]
    assert all(task.bin == "entry" for task in first.tasks)
    assert first.id == band_benchmark_id(
        name="demo", cube="2x2", bands=["entry"], per_band=3,
        seed=7, solver="table",
    )


def test_generate_by_bands_fails_without_partial_result():
    with pytest.raises(RuntimeError) as exc:
        generate_benchmark_by_bands(
            name="demo", cube="2x2", bands=["entry"], per_band=1,
            seed=7, solver=ConstantSolver(20),
        )
    message = str(exc.value)
    assert "entry" in message
    assert "attempts=200" in message


def test_generate_by_bands_scales_attempt_cap():
    with pytest.raises(RuntimeError) as exc:
        generate_benchmark_by_bands(
            name="demo", cube="2x2", bands=["entry"], per_band=5,
            seed=7, solver=ConstantSolver(20),
        )
    assert str(exc.value) == (
        "band entry shortfall: target=5 actual=0 attempts=250"
    )


def test_generate_by_bands_later_band_failure_is_atomic(monkeypatch):
    import mofang.tasks.generator as generator
    from mofang.cube.moves import apply_moves
    from mofang.cube.state import CubeState

    entry_state = apply_moves(CubeState.solved(2), ["R"]).key()
    scrambles = iter([["R"], ["R2"], ["R'"]] * 100)
    calls = 0

    def counted_generate_scramble(*args):
        nonlocal calls
        calls += 1
        return next(scrambles)

    monkeypatch.setattr(generator, "generate_scramble", counted_generate_scramble)

    class SelectiveSolver:
        reference_kind = "exact"

        def distance(self, state):
            return 3 if state.key() == entry_state else 20

    with pytest.raises(RuntimeError) as exc:
        generate_benchmark_by_bands(
            name="demo", cube="2x2", bands=["entry", "basic"], per_band=1,
            seed=7, solver=SelectiveSolver(),
        )
    assert str(exc.value) == (
        "band basic shortfall: target=1 actual=0 attempts=200"
    )
    assert calls == 201


def test_3x3_band_keeps_near_optimal_marker():
    benchmark = generate_benchmark_by_bands(
        name="demo", cube="3x3", bands=["advanced"], per_band=1,
        seed=7, solver=ConstantSolver(14, "near_optimal"),
    )
    assert benchmark.tasks[0].reference_kind == "near_optimal"
    assert benchmark.tasks[0].bin == "advanced"


def test_wrong_band_state_can_be_used_by_later_band(monkeypatch):
    import mofang.tasks.generator as generator
    from mofang.cube.moves import apply_moves
    from mofang.cube.state import CubeState

    target = apply_moves(CubeState.solved(2), ["R"]).key()
    scrambles = iter([["R"], ["R2"], ["R"]] * 100)
    monkeypatch.setattr(
        generator, "generate_scramble", lambda *_: next(scrambles)
    )

    class SelectiveSolver:
        reference_kind = "exact"

        def distance(self, state):
            return 4 if state.key() == target else 3

    benchmark = generate_benchmark_by_bands(
        name="demo", cube="2x2", bands=["entry", "basic"], per_band=1,
        seed=7, solver=SelectiveSolver(),
    )
    assert [task.bin for task in benchmark.tasks] == ["entry", "basic"]


def test_2x2_challenge_extends_short_candidate_to_exact_distance(monkeypatch):
    import mofang.tasks.generator as generator
    from mofang.cube.moves import apply_moves
    from mofang.cube.table2x2 import Table2x2Solver, canonical_key_2x2

    path = ["U2", "R2", "D'", "L", "U", "R'", "F", "R2", "D2", "R", "D'"]
    states = [CubeState.solved(2)]
    for move in path:
        states.append(apply_moves(states[-1], [move]))
    table = {canonical_key_2x2(state): depth for depth, state in enumerate(states)}
    monkeypatch.setattr(generator, "generate_scramble", lambda *_: path[:3])

    benchmark = generate_benchmark_by_bands(
        name="demo", cube="2x2", bands=["challenge"], per_band=1,
        seed=7, solver=Table2x2Solver(table),
    )

    assert len(benchmark.tasks) == 1
    task = benchmark.tasks[0]
    assert task.scramble[:3] == path[:3]
    assert task.scramble_depth == len(task.scramble) >= 11
    assert task.reference_length == 11
    assert task.bin == "challenge"
    assert canonical_key_2x2(CubeState.from_json(task.state)) == canonical_key_2x2(
        states[-1]
    )
