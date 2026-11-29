from __future__ import annotations

import hashlib
import json
import random

from ..cube.colors import FACE_ORDER
from ..cube.moves import apply_moves, format_move, turn
from ..cube.scramble import generate_scramble
from ..cube.solver import ReferenceSolver
from ..cube.state import CubeState
from .models import Benchmark, Task

BAND_ORDER = ("entry", "basic", "advanced", "challenge")

BAND_DEFINITIONS = {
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


def normalize_bands(cube: str, bands: list[str]) -> list[str]:
    if cube not in BAND_DEFINITIONS:
        raise ValueError("cube must be 2x2 or 3x3")
    selected = set(bands)
    if not selected:
        raise ValueError("bands must not be empty")
    unknown = selected - set(BAND_ORDER)
    if unknown:
        raise ValueError(f"unknown bands: {', '.join(sorted(unknown))}")
    return [band for band in BAND_ORDER if band in selected]


def band_for_length(cube: str, length: int) -> str | None:
    for band in BAND_ORDER:
        definition = BAND_DEFINITIONS[cube][band]
        if length >= definition["min"] and (
            definition["max"] is None or length <= definition["max"]
        ):
            return band
    return None


def benchmark_config_digest(
    *, name: str, cube: str, bands: list[str], per_band: int,
    seed: int, solver: str,
) -> str:
    payload = {
        "generator": "band-v1",
        "cube": cube,
        "bands": normalize_bands(cube, bands),
        "per_band": per_band,
        "seed": seed,
        "solver": solver,
    }
    raw = json.dumps(
        payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def band_benchmark_id(
    *, name: str, cube: str, bands: list[str], per_band: int,
    seed: int, solver: str,
) -> str:
    digest = benchmark_config_digest(
        name=name, cube=cube, bands=bands, per_band=per_band,
        seed=seed, solver=solver,
    )
    return f"{name}-{cube}-{seed}-{digest[:10]}"


def bin_for_length(length: int) -> str:
    if length <= 3:
        return str(length)
    if length <= 5:
        return "4-5"
    if length <= 10:
        return "6-10"
    return "11-20"


def generate_benchmark(
    *,
    name: str,
    cube: str,
    depths: list[int],
    per_depth: int,
    seed: int,
    solver: ReferenceSolver,
) -> Benchmark:
    if cube not in ("2x2", "3x3"):
        raise ValueError("cube must be 2x2 or 3x3")
    size = 2 if cube == "2x2" else 3
    rng = random.Random(seed)
    tasks: list[Task] = []
    seen: set[str] = set()
    for depth in depths:
        created = 0
        attempts = 0
        while created < per_depth and attempts < per_depth * 200:
            attempts += 1
            scramble = generate_scramble(size, depth, rng)
            state = apply_moves(CubeState.solved(size), scramble)
            if state.is_solved():
                continue
            key = state.key()
            if key in seen:
                continue
            length = solver.distance(state)
            if length is None:
                continue
            seen.add(key)
            created += 1
            tasks.append(
                Task(
                    id=f"{cube}-{depth}-{created}",
                    cube=cube,
                    scramble=scramble,
                    scramble_depth=depth,
                    state=state.to_json(),
                    reference_length=length,
                    reference_kind=solver.reference_kind,
                    bin=bin_for_length(length),
                )
            )
        if created < per_depth:
            raise RuntimeError(
                f"could not generate {per_depth} unique tasks at depth {depth}"
            )
    return Benchmark(
        id=f"{name}-{cube}-{seed}",
        name=name,
        cube=cube,
        tasks=tasks,
    )


def _extend_2x2_challenge(
    scramble: list[str],
    state: CubeState,
    length: int,
    rng: random.Random,
    solver: ReferenceSolver,
) -> tuple[list[str], CubeState, int]:
    moves = list(scramble)
    while length < 11:
        candidates = [(face, amount) for face in FACE_ORDER for amount in (1, 2, 3)]
        rng.shuffle(candidates)
        for face, amount in candidates:
            neighbor = turn(state, face, amount)
            neighbor_length = solver.distance(neighbor)
            if neighbor_length == length + 1:
                moves.append(format_move(face, amount))
                state = neighbor
                length = neighbor_length
                break
        else:
            break
    return moves, state, length


def generate_benchmark_by_bands(
    *,
    name: str,
    cube: str,
    bands: list[str],
    per_band: int,
    seed: int,
    solver: ReferenceSolver,
) -> Benchmark:
    if cube not in BAND_DEFINITIONS:
        raise ValueError("cube must be 2x2 or 3x3")
    if per_band < 1:
        raise ValueError("per_band must be positive")
    normalized = normalize_bands(cube, bands)
    size = 2 if cube == "2x2" else 3
    rng = random.Random(seed)
    tasks: list[Task] = []
    seen: set[str] = set()
    max_attempts = max(200, per_band * 50)

    for band in normalized:
        created = 0
        attempts = 0
        depths = BAND_DEFINITIONS[cube][band]["depths"]
        while created < per_band and attempts < max_attempts:
            attempts += 1
            depth = depths[rng.randrange(len(depths))]
            scramble = generate_scramble(size, depth, rng)
            state = apply_moves(CubeState.solved(size), scramble)
            if state.is_solved():
                continue
            length = solver.distance(state)
            if (
                cube == "2x2"
                and band == "challenge"
                and length is not None
                and length < 11
            ):
                scramble, state, length = _extend_2x2_challenge(
                    scramble, state, length, rng, solver
                )
            key = state.key()
            if key in seen:
                continue
            if length is None or band_for_length(cube, length) != band:
                continue
            seen.add(key)
            created += 1
            tasks.append(
                Task(
                    id=f"{cube}-{band}-{created}",
                    cube=cube,
                    scramble=scramble,
                    scramble_depth=len(scramble),
                    state=state.to_json(),
                    reference_length=length,
                    reference_kind=solver.reference_kind,
                    bin=band,
                )
            )
        if created < per_band:
            raise RuntimeError(
                f"band {band} shortfall: target={per_band} "
                f"actual={created} attempts={attempts}"
            )

    benchmark_id = band_benchmark_id(
        name=name, cube=cube, bands=normalized, per_band=per_band,
        seed=seed, solver="table" if cube == "2x2" else "rubik",
    )
    return Benchmark(id=benchmark_id, name=name, cube=cube, tasks=tasks)
