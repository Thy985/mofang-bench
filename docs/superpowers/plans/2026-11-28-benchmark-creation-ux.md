# 按参照长度档位创建题集 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 题集创建从暴露 scramble depth 改为按用户目标选择预设，并按 2x2/3x3 独立的参照解长度档位确定性生成题集。

**Architecture:** 后端保留旧深度生成器给 CLI/脚本，新增档位定义、depth 池、配置摘要 ID 与按档生成器；API 改为 `bands/per_band` 契约。前端采用左侧预设、右侧配置的主从布局，所有配置编辑切换为自定义。

**Tech Stack:** Python、FastAPI、Pydantic、SQLite、pytest、React、TypeScript、TanStack Query、Vitest、Playwright。

**Spec:** `docs/superpowers/specs/2026-11-28-run-deletion-leaderboard-benchmark-ux-design.md`（第 3.3、6、7、8.3、9、11 节）

## Global Constraints

- 2x2 档位：`entry=1–3`、`basic=4–5`、`advanced=6–10`、`challenge=11+`。
- 3x3 档位：`entry=1–10`、`basic=11–13`、`advanced=14–16`、`challenge=17–20`。
- 2x2 必须 `table` solver，3x3 必须 `rubik` solver；3x3 `reference_kind` 保持 `near_optimal`。
- 保留 `generate_benchmark(...)` 深度契约给 CLI 和脚本，不修改其行为。
- 使用 `random.Random(seed)`；全局状态去重；任务 ID 为 `<cube>-<band_id>-<index>`。
- 每档尝试上限 `max(200, per_band * 50)`；任一档不足则整次失败，不写数据库。
- ID 为 `<name>-<cube>-<seed>-<digest[:10]>`，digest 来自规范化 JSON SHA-256。
- `bands` 摘要前按 `entry / basic / advanced / challenge` 排序。
- 预设：快速冒烟（四档 × 1）、标准评测（四档 × 3）、单档深诊（单档 × 8）、自定义。
- 修改名称、尺寸、档位、每档题数或 seed 后切换自定义；自动名称只在用户未手动编辑时更新。
- seed 默认随机；同步生成期间禁用提交并显示加载状态。
- 不修改 DB schema、SSE 契约、模型可见信息或 solver 子进程边界；不提交、不推送。

---

## File Structure

- Modify `src/mofang/tasks/generator.py`：档位定义、摘要、按档生成器。
- Modify `src/mofang/api/schemas.py`：`BenchmarkCreate` 改为 `bands/per_band`。
- Modify `src/mofang/api/routes/benchmarks.py`：使用按档生成器与摘要 ID。
- Modify `tests/tasks/test_generator.py`：保留旧测试并新增档位测试。
- Modify `tests/api/test_benchmarks_api.py`：迁移到新契约。
- Modify `frontend/src/api/types.ts`：`BenchmarkCreate` 与档位类型。
- Rewrite `frontend/src/pages/BenchmarksPage.tsx`：预设主从布局。
- Rewrite `frontend/src/pages/BenchmarksPage.test.tsx`：新交互测试。
- Modify `frontend/e2e/workbench.spec.ts`：新创建流程。

### Task 1: 档位定义、边界与配置摘要

**Files:**
- Modify: `src/mofang/tasks/generator.py`
- Modify: `tests/tasks/test_generator.py`

**Interfaces:**
- Produces:
  - `BAND_ORDER: tuple[str, ...]`
  - `BAND_DEFINITIONS: dict[str, dict[str, dict]]`
  - `normalize_bands(cube: str, bands: list[str]) -> list[str]`
  - `band_for_length(cube: str, length: int) -> str | None`
  - `benchmark_config_digest(*, name, cube, bands, per_band, seed, solver) -> str`
  - `band_benchmark_id(...) -> str`

- [ ] **Step 1: Add failing tests**

在 `tests/tasks/test_generator.py` 增加：

```python
import json

import pytest

from mofang.tasks.generator import (
    BAND_ORDER,
    band_benchmark_id,
    band_for_length,
    benchmark_config_digest,
    normalize_bands,
)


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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/tasks/test_generator.py -k band -v`

Expected: FAIL，符号未定义。

- [ ] **Step 3: Implement definitions and digest**

在 `src/mofang/tasks/generator.py` 顶部增加：

```python
import hashlib
import json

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
```

`name` 不进入 digest 输入，但进入最终 ID 前缀；这与设计文档一致。

- [ ] **Step 4: Run band tests**

Run: `uv run pytest tests/tasks/test_generator.py -k band -v`

Expected: PASS。

### Task 2: 按档位确定性生成

**Files:**
- Modify: `src/mofang/tasks/generator.py`
- Modify: `tests/tasks/test_generator.py`

**Interfaces:**
- Consumes: `ReferenceSolver`、`BAND_DEFINITIONS`、`band_for_length`、`band_benchmark_id`。
- Produces: `generate_benchmark_by_bands(...) -> Benchmark`。

- [ ] **Step 1: Add failing generator tests**

在 `tests/tasks/test_generator.py` 增加：

```python
from mofang.tasks.generator import generate_benchmark_by_bands


class ConstantSolver:
    def __init__(self, length, kind="exact"):
        self.length = length
        self.reference_kind = kind

    def distance(self, state):
        return self.length


def test_generate_by_bands_is_reproducible_and_deduplicated():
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


def test_generate_by_bands_fails_without_partial_result():
    with pytest.raises(RuntimeError) as exc:
        generate_benchmark_by_bands(
            name="demo", cube="2x2", bands=["entry"], per_band=1,
            seed=7, solver=ConstantSolver(20),
        )
    message = str(exc.value)
    assert "entry" in message
    assert "attempts=200" in message


def test_3x3_band_keeps_near_optimal_marker():
    benchmark = generate_benchmark_by_bands(
        name="demo", cube="3x3", bands=["advanced"], per_band=1,
        seed=7, solver=ConstantSolver(14, "near_optimal"),
    )
    assert benchmark.tasks[0].reference_kind == "near_optimal"
    assert benchmark.tasks[0].bin == "advanced"
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/tasks/test_generator.py -k generate_by_bands -v`

Expected: FAIL，函数未定义。

- [ ] **Step 3: Implement band generator**

在 `src/mofang/tasks/generator.py` 增加：

```python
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
            key = state.key()
            if key in seen:
                continue
            seen.add(key)
            length = solver.distance(state)
            if length is None or band_for_length(cube, length) != band:
                continue
            created += 1
            tasks.append(
                Task(
                    id=f"{cube}-{band}-{created}",
                    cube=cube,
                    scramble=scramble,
                    scramble_depth=depth,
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
```

- [ ] **Step 4: Run generator tests**

Run: `uv run pytest tests/tasks/test_generator.py -v`

Expected: 旧深度生成器测试与新档位测试全部 PASS。

### Task 3: 创建 API 迁移到档位契约

**Files:**
- Modify: `src/mofang/api/schemas.py`
- Modify: `src/mofang/api/routes/benchmarks.py`
- Modify: `tests/api/test_benchmarks_api.py`

**Interfaces:**
- Consumes: `generate_benchmark_by_bands`、`band_benchmark_id`。
- Produces: `POST /api/benchmarks` 接受 `bands/per_band`，返回带摘要 ID 的详情。

- [ ] **Step 1: Update failing API tests**

将 `tests/api/test_benchmarks_api.py` 中创建 payload 改为：

```python
def band_payload(**overrides):
    payload = {
        "name": "demo", "cube": "2x2", "bands": ["entry"],
        "per_band": 1, "seed": 3, "solver": "table",
    }
    payload.update(overrides)
    return payload
```

关键断言改为：

```python
def test_generate_and_get_benchmark(tmp_path):
    client = make_client(tmp_path)
    with client:
        response = client.post("/api/benchmarks", json=band_payload())
        assert response.status_code == 201
        body = response.json()
        assert body["id"].startswith("demo-2x2-3-")
        assert len(body["id"].rsplit("-", 1)[1]) == 10
        assert body["tasks"][0]["bin"] == "entry"


def test_duplicate_benchmark_returns_conflict(tmp_path):
    client = make_client(tmp_path)
    with client:
        assert client.post("/api/benchmarks", json=band_payload()).status_code == 201
        second = client.post("/api/benchmarks", json=band_payload())
        assert second.status_code == 409
        assert second.json()["detail"]["id"].startswith("demo-2x2-3-")


def test_same_name_seed_with_different_band_config_is_allowed(tmp_path):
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


def test_band_shortfall_does_not_save_benchmark(tmp_path):
    client = make_client(tmp_path)
    with client:
        response = client.post(
            "/api/benchmarks", json=band_payload(bands=["challenge"])
        )
        assert response.status_code == 400
        assert "challenge" in response.json()["detail"]
        assert client.get("/api/benchmarks").json() == []
```

名称放行测试的 ID 断言改为 `startswith("demo 基准-v1-2x2-3-")`。

- [ ] **Step 2: Run API tests to verify they fail**

Run: `uv run pytest tests/api/test_benchmarks_api.py -v`

Expected: FAIL，旧 schema 拒绝 `bands`。

- [ ] **Step 3: Update schema and route**

在 `src/mofang/api/schemas.py` 替换 `BenchmarkCreate`：

```python
class BenchmarkCreate(BaseModel):
    name: str = Field(min_length=1)
    cube: Literal["2x2", "3x3"]
    bands: list[Literal["entry", "basic", "advanced", "challenge"]] = Field(
        default_factory=lambda: ["entry", "basic", "advanced", "challenge"]
    )
    per_band: int = Field(default=3, ge=1)
    seed: int
    solver: Literal["table", "rubik"]
```

在 `src/mofang/api/routes/benchmarks.py` 导入新函数并替换创建逻辑：

```python
from ...tasks.generator import band_benchmark_id, generate_benchmark_by_bands


@router.post("", response_model=BenchmarkDetail, status_code=201)
def create(payload: BenchmarkCreate, request: Request) -> BenchmarkDetail:
    if not payload.bands:
        raise HTTPException(400, "bands must not be empty")
    if payload.cube == "2x2" and payload.solver != "table":
        raise HTTPException(400, "2x2 requires table solver")
    if payload.cube == "3x3" and payload.solver != "rubik":
        raise HTTPException(400, "3x3 requires rubik solver")
    if any(char in payload.name for char in ("/", "#", "?")):
        raise HTTPException(400, "name must not contain / # or ?")

    benchmark_id = band_benchmark_id(
        name=payload.name,
        cube=payload.cube,
        bands=payload.bands,
        per_band=payload.per_band,
        seed=payload.seed,
        solver=payload.solver,
    )
    if get_benchmark(request.app.state.db, benchmark_id) is not None:
        raise HTTPException(
            409,
            {"message": "benchmark already exists", "id": benchmark_id},
        )

    solver = None
    try:
        solver = request.app.state.solver_factory(payload.cube)
        benchmark = generate_benchmark_by_bands(
            name=payload.name,
            cube=payload.cube,
            bands=payload.bands,
            per_band=payload.per_band,
            seed=payload.seed,
            solver=solver,
        )
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(400, str(exc)) from exc
    finally:
        close = getattr(solver, "close", None)
        if close is not None:
            close()

    benchmark.content_hash = benchmark.compute_hash()
    save_benchmark(request.app.state.db, benchmark, payload.model_dump())
    return _detail(benchmark)
```

- [ ] **Step 4: Run API tests**

Run: `uv run pytest tests/api/test_benchmarks_api.py -v`

Expected: PASS，包括重复配置 409、不同配置共存、短档不落库。

### Task 4: 前端契约与档位元数据

**Files:**
- Modify: `frontend/src/api/types.ts`
- Test: `frontend/src/api/client.test.ts`

**Interfaces:**
- Produces: `BandId`、`BenchmarkCreate.bands/per_band`、档位标签与范围常量。

- [ ] **Step 1: Update TypeScript contract**

在 `frontend/src/api/types.ts` 增加：

```ts
export type BandId = 'entry' | 'basic' | 'advanced' | 'challenge'

export interface BenchmarkCreate {
  name: string
  cube: CubeKind
  bands: BandId[]
  per_band: number
  seed: number
  solver: 'table' | 'rubik'
}
```

删除 `depths` 与 `per_depth` 字段。

- [ ] **Step 2: Add frontend band metadata**

在 `frontend/src/pages/BenchmarksPage.tsx` 顶部定义：

```ts
const BAND_ORDER: BandId[] = ['entry', 'basic', 'advanced', 'challenge']

const BANDS: Record<CubeKind, Record<BandId, { label: string; range: string }>> = {
  '2x2': {
    entry: { label: '入门', range: '1–3 步' },
    basic: { label: '基础', range: '4–5 步' },
    advanced: { label: '进阶', range: '6–10 步' },
    challenge: { label: '挑战', range: '11 步以上' },
  },
  '3x3': {
    entry: { label: '入门', range: '1–10 步' },
    basic: { label: '基础', range: '11–13 步' },
    advanced: { label: '进阶', range: '14–16 步' },
    challenge: { label: '挑战', range: '17–20 步' },
  },
}
```

- [ ] **Step 3: Run typecheck**

Run: `cd frontend && npm run typecheck`

Expected: 0 error；旧测试中的 `depths/per_depth` 报错需在 Task 6 同步迁移。

### Task 5: 预设主从创建页

**Files:**
- Rewrite: `frontend/src/pages/BenchmarksPage.tsx`
- Rewrite: `frontend/src/pages/BenchmarksPage.test.tsx`

**Interfaces:**
- Consumes: `onCreate(payload: BenchmarkCreate)`、`benchmarks`、`loading`、`error`。
- Produces: 四预设入口、配置摘要、档位多选、自动名称、随机 seed、加载与错误状态。

- [ ] **Step 1: Write failing interaction tests**

重写 `frontend/src/pages/BenchmarksPage.test.tsx`，核心用例：

```tsx
it('applies a fixed preset and switches to custom after editing', async () => {
  const user = userEvent.setup()
  render(<BenchmarksView benchmarks={[]} loading={false} error={null} onCreate={vi.fn()} />)

  await user.click(screen.getByRole('button', { name: /快速冒烟/ }))
  expect(screen.getByLabelText('每档题数')).toHaveValue(1)
  expect(screen.getAllByRole('checkbox', { name: /入门|基础|进阶|挑战/ }))
    .toHaveLength(4)

  await user.clear(screen.getByLabelText('每档题数'))
  await user.type(screen.getByLabelText('每档题数'), '2')
  expect(screen.getByRole('button', { name: /自定义/ })).toHaveAttribute('aria-pressed', 'true')
})

it('auto-updates name until the user edits it', async () => {
  const user = userEvent.setup()
  render(<BenchmarksView benchmarks={[]} loading={false} error={null} onCreate={vi.fn()} />)

  const name = screen.getByLabelText('名称')
  expect(name).toHaveValue('2x2 标准评测')
  await user.selectOptions(screen.getByLabelText('尺寸'), '3x3')
  expect(name).toHaveValue('3x3 自定义评测')

  await user.clear(name)
  await user.type(name, '我的题集')
  await user.click(screen.getByRole('button', { name: /快速冒烟/ }))
  expect(name).toHaveValue('我的题集')
})

it('submits bands and per_band and shows loading', async () => {
  const user = userEvent.setup()
  const onCreate = vi.fn().mockReturnValue(new Promise(() => {}))
  render(<BenchmarksView benchmarks={[]} loading={false} error={null} onCreate={onCreate} />)

  await user.click(screen.getByRole('button', { name: /快速冒烟/ }))
  await user.click(screen.getByRole('button', { name: '生成基准集' }))

  expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
    cube: '2x2',
    bands: ['entry', 'basic', 'advanced', 'challenge'],
    per_band: 1,
    solver: 'table',
  }))
  expect(screen.getByRole('button', { name: /生成中/ })).toBeDisabled()
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd frontend && npm run test:run -- src/pages/BenchmarksPage.test.tsx`

Expected: FAIL，旧页面没有预设与档位。

- [ ] **Step 3: Implement preset state machine**

类型与初始状态：

```tsx
type PresetId = 'smoke' | 'standard' | 'deep' | 'custom'

interface FormState {
  preset: PresetId
  name: string
  nameEdited: boolean
  cube: CubeKind
  bands: BandId[]
  perBand: string
  seed: string
}

function randomSeed() {
  return String(Math.floor(Math.random() * 1_000_000))
}

function presetConfig(preset: Exclude<PresetId, 'custom'>, cube: CubeKind) {
  if (preset === 'smoke') {
    return { bands: [...BAND_ORDER], perBand: '1' }
  }
  if (preset === 'standard') {
    return { bands: [...BAND_ORDER], perBand: '3' }
  }
  return { bands: ['entry'], perBand: '8' }
}

function autoName(cube: CubeKind, preset: PresetId) {
  const label = {
    smoke: '快速冒烟', standard: '标准评测',
    deep: '单档深诊', custom: '自定义评测',
  }[preset]
  return `${cube} ${label}`
}

const [form, setForm] = useState<FormState>(() => ({
  preset: 'standard',
  name: autoName('2x2', 'standard'),
  nameEdited: false,
  cube: '2x2',
  bands: [...BAND_ORDER],
  perBand: '3',
  seed: randomSeed(),
}))
```

预设与编辑动作：

```tsx
function choosePreset(preset: Exclude<PresetId, 'custom'>) {
  setForm((current) => {
    const config = presetConfig(preset, current.cube)
    return {
      ...current,
      preset,
      bands: config.bands,
      perBand: config.perBand,
      name: current.nameEdited ? current.name : autoName(current.cube, preset),
    }
  })
}

function markCustom() {
  setForm((current) => ({ ...current, preset: 'custom' }))
}

function updateName(value: string) {
  setForm((current) => ({
    ...current,
    preset: 'custom',
    name: value,
    nameEdited: true,
  }))
}

function changeCube(cube: CubeKind) {
  setForm((current) => ({
    ...current,
    cube,
    preset: 'custom',
    bands: [...BAND_ORDER],
    name: current.nameEdited ? current.name : autoName(cube, 'custom'),
  }))
}

function toggleBand(band: BandId) {
  setForm((current) => ({
    ...current,
    preset: 'custom',
    bands: current.bands.includes(band)
      ? current.bands.filter((item) => item !== band)
      : BAND_ORDER.filter((item) => item === band || current.bands.includes(item)),
  }))
}
```

提交校验与 payload：

```tsx
const perBand = readPositiveInt(form.perBand)
const seed = readInteger(form.seed)
if (form.bands.length === 0) errors.bands = '至少选择一个难度档位'
if (perBand === null) errors.per_band = '每档题数必须是正整数'
if (seed === null) errors.seed = 'seed 必须是整数'
setFieldErrors(errors)
focusFirstError(errors)
if (perBand === null || seed === null || Object.keys(errors).length > 0) return

await onCreate({
  name: form.name,
  cube: form.cube,
  bands: form.bands,
  per_band: perBand,
  seed,
  solver: form.cube === '2x2' ? 'table' : 'rubik',
})
```

- [ ] **Step 4: Render master-detail layout**

左侧四个按钮，`aria-pressed={form.preset === id}`：

```tsx
<div className="grid gap-4 md:grid-cols-[220px_1fr]">
  <nav aria-label="题集预设" className="grid content-start gap-2">
    {([
      ['smoke', '快速冒烟', '四档各 1 题'],
      ['standard', '标准评测', '四档各 3 题'],
      ['deep', '单档深诊', '单档 8 题'],
      ['custom', '自定义', '自由组合'],
    ] as const).map(([id, label, hint]) => (
      <button
        key={id}
        type="button"
        aria-pressed={form.preset === id}
        onClick={() => id === 'custom' ? markCustom() : choosePreset(id)}
      >
        <b>{label}</b><span>{hint}</span>
      </button>
    ))}
  </nav>

  <section className="grid gap-4 rounded border border-line bg-surface p-4">
    <p data-testid="benchmark-summary">
      {form.cube} · {form.preset} · {form.bands.length} 档 · 共 {form.bands.length * (Number(form.perBand) || 0)} 题
    </p>
    <label>
      名称
      <input value={form.name} onChange={(event) => updateName(event.target.value)} required />
    </label>
    <label>
      尺寸
      <select value={form.cube} onChange={(event) => changeCube(event.target.value as CubeKind)}>
        <option value="2x2">2x2</option>
        <option value="3x3">3x3</option>
      </select>
    </label>
    <fieldset>
      <legend>难度档位（按参照解长度）</legend>
      {BAND_ORDER.map((band) => (
        <label key={band}>
          <input
            type="checkbox"
            checked={form.bands.includes(band)}
            onChange={() => toggleBand(band)}
          />
          {BANDS[form.cube][band].label} · {BANDS[form.cube][band].range}
        </label>
      ))}
    </fieldset>
    <label>
      每档题数
      <input type="number" min={1} value={form.perBand}
        onChange={(event) => setForm((current) => ({ ...current, preset: 'custom', perBand: event.target.value }))} />
    </label>
    <label>
      seed
      <input type="number" value={form.seed}
        onChange={(event) => setForm((current) => ({ ...current, preset: 'custom', seed: event.target.value }))} />
    </label>
    {form.cube === '3x3' && (
      <p role="note">3x3 使用近优参照解，首次生成需要已构建求解表，可能较慢。</p>
    )}
    <Button variant="primary" type="submit" loading={submitting}>生成基准集</Button>
  </section>
</div>
```

保留现有题集列表、409 冲突回链、表单错误聚焦与 toast 行为；将 `FIELD_IDS` 更新为 `name/bands/per_band/seed`，将 `FIELD_ORDER` 更新为 `['name', 'bands', 'per_band', 'seed']`，`focusFirstError` 对 `bands` 聚焦第一个档位复选框，其余字段聚焦对应 input。错误信息改为 `bands/per_band` 字段。

- [ ] **Step 5: Run page tests and typecheck**

Run: `cd frontend && npm run test:run -- src/pages/BenchmarksPage.test.tsx && npm run typecheck`

Expected: PASS，0 TypeScript error。

### Task 6: E2E 与全量门禁

**Files:**
- Modify: `frontend/e2e/workbench.spec.ts`

- [ ] **Step 1: Update benchmark creation E2E**

将旧深度选择步骤替换为：

```ts
await page.getByRole('button', { name: /快速冒烟/ }).click()
await expect(page.getByLabelText('名称')).toHaveValue('2x2 快速冒烟')
await page.getByLabelText('seed').fill('3')
await page.getByRole('button', { name: '生成基准集' }).click()
await expect(page).toHaveURL(/\/benchmarks\/e2e-2x2-3-/)
await expect(page.getByText('4 题')).toBeVisible()
```

若现有 E2E 题名不是 `e2e`，先将名称改为 `e2e`，避免依赖旧 ID。

- [ ] **Step 2: Run backend gate**

Run: `uv run pytest -m "not slow"`

Expected: 全绿；旧 CLI/脚本深度生成测试必须仍通过。

- [ ] **Step 3: Run frontend gates**

Run: `cd frontend && npm run typecheck && npm run test:run && npm run build`

Expected: 0 TypeScript error，Vitest 全绿，构建成功。

- [ ] **Step 4: Run E2E**

Run: `cd frontend && npm run e2e`

Expected: 全绿；三端口须空闲。

- [ ] **Step 5: Record real 3x3 spot check**

在求解表已构建的环境执行一次小预算 3x3 标准或单档生成，记录：
- 请求 payload；
- 返回 ID；
- 各档题数；
- `reference_kind=near_optimal`；
- 耗时。

若本机无 `twophase/` 表，明确记录“3x3 真机生成未验证：缺求解表”，不得用 fake 结果替代。
