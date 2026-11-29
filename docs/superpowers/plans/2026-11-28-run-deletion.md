# Run 终态删除 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run 历史按 Provider 配置分组，并支持单条与批量硬删除终态 Run，级联清理关联数据。

**Architecture:** 后端在单个 SQLite 事务内先去重、逐条校验存在性与终态，再逐条删除，复用现有外键级联。前端保留现有排序与筛选，在其上增加 Provider 分组、选择操作栏和自适应确认弹窗。

**Tech Stack:** FastAPI、SQLite、pytest、React、TypeScript、TanStack Query、Vitest、Playwright。

**Spec:** `docs/superpowers/specs/2026-11-28-run-deletion-leaderboard-benchmark-ux-design.md`（第 3.1、4、7、8.1、9、11 节）

## Global Constraints

- 终态仅为 `finished / cancelled / interrupted / failed`；`queued` 与 `running` 不可删除。
- 批量删除必须全有或全无；任意 ID 缺失返回 `404`，任意 ID 非终态返回 `409`。
- 删除 Run 时级联删除 `episodes`、`steps`、`artifacts`，保留 Provider 与题集。
- 按 `provider_id` 分组，组头使用当前 Provider 记录，不新增 Provider 配置快照。
- 不修改 DB schema、SSE 契约、episode 状态机或 solver 边界。
- 不提交、不推送；验证命令必须实际执行并记录结果。

---

## File Structure

- Modify `src/mofang/store/runs.py`：新增事务内批量删除函数。
- Modify `src/mofang/api/schemas.py`：新增 `RunDeleteRequest` / `RunDeleteResult`。
- Modify `src/mofang/api/routes/runs.py`：注册 `DELETE /api/runs`。
- Modify `tests/api/test_runs_api.py`：覆盖单条、批量、级联、缺失、非终态与原子性。
- Modify `frontend/src/api/types.ts`：同步删除请求与响应类型。
- Modify `frontend/src/api/client.ts`：新增 `api.runs.remove`。
- Modify `frontend/src/api/queries.ts`：新增删除 mutation 并刷新 runs / leaderboard。
- Create `frontend/src/components/DeleteRunDialog.tsx`：单条与批量自适应确认弹窗。
- Modify `frontend/src/pages/RunsPage.tsx`：Provider 分组、折叠、选择、删除操作。
- Modify `frontend/src/pages/RunsPage.test.tsx`：覆盖分组、选择约束和删除交互。
- Modify `frontend/e2e/workbench.spec.ts`：覆盖 Run 页面删除。

### Task 1: 存储层原子批量删除

**Files:**
- Modify: `src/mofang/store/runs.py`
- Test: `tests/api/test_runs_api.py`

**Interfaces:**
- Consumes: `Database.transaction()`、现有 `runs` 表与 `ON DELETE CASCADE`。
- Produces: `delete_runs(db: Database, run_ids: list[str]) -> list[str]`；成功返回去重后的 ID，缺失抛出 `KeyError(run_id)`，非终态抛出 `ValueError(run_id)`。

- [ ] **Step 1: Write the failing API tests**

在 `tests/api/test_runs_api.py` 增加辅助函数与测试：

```python
import pytest

from mofang.store.runs import add_steps, create_episode, create_run, get_run
from mofang.runner.episode import StepRecord


def make_terminal_run(client: TestClient, benchmark_id: str, status: str) -> str:
    provider_id = client.post(
        "/api/providers",
        json={
            "name": f"p-{status}",
            "base_url": "http://localhost:1/v1",
            "model": "m",
            "api_key_ref": "KEY",
        },
    ).json()["id"]
    db = client.app.state.db
    run_id = create_run(
        db,
        provider_id=provider_id,
        benchmark_id=benchmark_id,
        tool_mode="both",
        prompt_version="v1",
        params={},
        budget={},
    )
    from mofang.store.runs import set_run_status

    set_run_status(db, run_id, status)
    return run_id


def test_delete_single_terminal_run_cascades(tmp_path) -> None:
    client, benchmark_id = make_app(tmp_path, [])
    with client:
        run_id = make_terminal_run(client, benchmark_id, "finished")
        db = client.app.state.db
        episode_id = create_episode(
            db,
            run_id=run_id,
            task_row_id=f"{benchmark_id}:t1",
            reference_length=1,
            started_at="2026-11-28T00:00:00+00:00",
        )
        add_steps(
            db,
            episode_id,
            [StepRecord(seq=1, kind="model", tool_name=None, arguments=None,
                        result=None, state=None, reference_length_after=None)],
        )
        with db.transaction() as conn:
            conn.execute(
                "INSERT INTO artifacts VALUES (?,?,?,?,?)",
                ("a1", episode_id, "test", "x", "2026-11-28T00:00:00+00:00"),
            )

        response = client.request(
            "DELETE", "/api/runs", json={"run_ids": [run_id, run_id]}
        )

        assert response.status_code == 200
        assert response.json() == {"deleted": 1}
        assert get_run(db, run_id) is None
        with db.connect() as conn:
            assert conn.execute("SELECT COUNT(*) FROM episodes").fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM steps").fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM artifacts").fetchone()[0] == 0


def test_delete_missing_or_running_is_atomic(tmp_path) -> None:
    client, benchmark_id = make_app(tmp_path, [])
    with client:
        terminal_id = make_terminal_run(client, benchmark_id, "finished")
        running_id = make_terminal_run(client, benchmark_id, "running")

        missing = client.request(
            "DELETE", "/api/runs", json={"run_ids": [terminal_id, "missing"]}
        )
        assert missing.status_code == 404
        assert get_run(client.app.state.db, terminal_id) is not None

        running = client.request(
            "DELETE", "/api/runs", json={"run_ids": [terminal_id, running_id]}
        )
        assert running.status_code == 409
        assert get_run(client.app.state.db, terminal_id) is not None
        assert get_run(client.app.state.db, running_id) is not None


def test_delete_rejects_empty_list(tmp_path) -> None:
    client, _ = make_app(tmp_path, [])
    with client:
        assert client.request(
            "DELETE", "/api/runs", json={"run_ids": []}
        ).status_code == 400
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/api/test_runs_api.py -k delete -v`

Expected: FAIL，`DELETE /api/runs` 返回 404 或 405。

- [ ] **Step 3: Implement the storage transaction**

在 `src/mofang/store/runs.py` 增加：

```python
TERMINAL_RUN_STATUSES = frozenset(
    {"finished", "cancelled", "interrupted", "failed"}
)


def delete_runs(db: Database, run_ids: list[str]) -> list[str]:
    unique_ids = list(dict.fromkeys(run_ids))
    if not unique_ids:
        raise ValueError("run_ids must not be empty")
    with db.transaction() as conn:
        for run_id in unique_ids:
            row = conn.execute(
                "SELECT status FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            if row is None:
                raise KeyError(run_id)
            if row["status"] not in TERMINAL_RUN_STATUSES:
                raise ValueError(run_id)
        for run_id in unique_ids:
            conn.execute("DELETE FROM runs WHERE id = ?", (run_id,))
    return unique_ids
```

事务上下文在异常时回滚，因此校验阶段不会留下部分删除。

- [ ] **Step 4: Run storage/API tests to verify failure is expected**

Run: `uv run pytest tests/api/test_runs_api.py -k delete -v`

Expected: 仍 FAIL，因为路由尚未注册。

### Task 2: 删除 API 契约

**Files:**
- Modify: `src/mofang/api/schemas.py`
- Modify: `src/mofang/api/routes/runs.py`
- Test: `tests/api/test_runs_api.py`

**Interfaces:**
- Consumes: `delete_runs(db, run_ids) -> list[str]`。
- Produces: `DELETE /api/runs`，请求 `{"run_ids": [...]}`，响应 `{"deleted": n}`。

- [ ] **Step 1: Add request/response schemas**

在 `src/mofang/api/schemas.py` 增加：

```python
class RunDeleteRequest(BaseModel):
    run_ids: list[str] = Field(min_length=1)


class RunDeleteResult(BaseModel):
    deleted: int
```

- [ ] **Step 2: Register the route**

在 `src/mofang/api/routes/runs.py` 导入 `delete_runs`、`RunDeleteRequest`、`RunDeleteResult`，并在 `@router.get("")` 前增加：

```python
@router.delete("", response_model=RunDeleteResult)
def delete_terminal_runs(payload: RunDeleteRequest, request: Request) -> RunDeleteResult:
    try:
        deleted = delete_runs(request.app.state.db, payload.run_ids)
    except KeyError as exc:
        raise HTTPException(404, {"missing_run_ids": [exc.args[0]]}) from exc
    except ValueError as exc:
        raise HTTPException(409, {"non_terminal_run_ids": [exc.args[0]]}) from exc
    return RunDeleteResult(deleted=len(deleted))
```

- [ ] **Step 3: Run delete tests**

Run: `uv run pytest tests/api/test_runs_api.py -k delete -v`

Expected: PASS，覆盖空列表、去重、级联、404、409 与原子性。

### Task 3: 前端 API 与 mutation

**Files:**
- Modify: `frontend/src/api/types.ts`
- Modify: `frontend/src/api/client.ts`
- Modify: `frontend/src/api/queries.ts`
- Test: `frontend/src/api/client.test.ts`

**Interfaces:**
- Consumes: `DELETE /api/runs`。
- Produces: `api.runs.remove(runIds: string[]) -> Promise<{deleted:number}>`、`useDeleteRuns()`。

- [ ] **Step 1: Add TypeScript contracts**

在 `frontend/src/api/types.ts` 增加：

```ts
export interface RunDeleteRequest {
  run_ids: string[]
}

export interface RunDeleteResult {
  deleted: number
}
```

- [ ] **Step 2: Add client method**

在 `frontend/src/api/client.ts` 的 `runs` 对象增加：

```ts
remove: (runIds: string[]) =>
  request<{ deleted: number }>('/runs', {
    method: 'DELETE',
    body: JSON.stringify({ run_ids: runIds }),
  }),
```

- [ ] **Step 3: Add mutation**

在 `frontend/src/api/queries.ts` 导入 `useMutation, useQueryClient`，并增加：

```ts
export function useDeleteRuns() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (runIds: string[]) => api.runs.remove(runIds),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.runs }),
        queryClient.invalidateQueries({ queryKey: ['leaderboard'] }),
      ])
    },
  })
}
```

- [ ] **Step 4: Add client contract test**

在 `frontend/src/api/client.test.ts` 增加：

```ts
it('deletes runs through the bulk endpoint', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ deleted: 2 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  )

  await expect(api.runs.remove(['a', 'b'])).resolves.toEqual({ deleted: 2 })

  expect(fetchMock).toHaveBeenCalledWith(
    '/api/runs',
    expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({ run_ids: ['a', 'b'] }),
    }),
  )
})
```

- [ ] **Step 5: Run frontend contract tests**

Run: `cd frontend && npm run test:run -- src/api/client.test.ts`

Expected: PASS。

### Task 4: 删除确认弹窗

**Files:**
- Create: `frontend/src/components/DeleteRunDialog.tsx`
- Test: `frontend/src/components/DeleteRunDialog.test.tsx`

**Interfaces:**
- Consumes: `Run`、`Provider`、`BenchmarkSummary`、`onConfirm: () => Promise<void>`。
- Produces: 单条显示明细；批量显示 Run/Provider/题集数量并要求确认复选框。

- [ ] **Step 1: Write the failing component test**

创建 `frontend/src/components/DeleteRunDialog.test.tsx`：

```tsx
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DeleteRunDialog } from './DeleteRunDialog'

const run = {
  id: 'r1', provider_id: 'p1', benchmark_id: 'b1', status: 'finished',
  created_at: '2026-11-28T00:00:00Z',
} as never

it('requires acknowledgement for bulk deletion', async () => {
  const user = userEvent.setup()
  render(
    <DeleteRunDialog
      open
      runs={[run]}
      providers={[{ id: 'p1', name: 'P' }] as never}
      benchmarks={[{ id: 'b1', name: 'B' }] as never}
      onClose={() => {}}
      onConfirm={async () => {}}
    />,
  )

  const confirm = screen.getByRole('button', { name: '确认删除' })
  expect(confirm).toBeDisabled()
  await user.click(screen.getByRole('checkbox'))
  expect(confirm).toBeEnabled()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd frontend && npm run test:run -- src/components/DeleteRunDialog.test.tsx`

Expected: FAIL，模块不存在。

- [ ] **Step 3: Implement the adaptive dialog**

创建组件，核心结构如下：

```tsx
import { useEffect, useState } from 'react'
import type { BenchmarkSummary, Provider, Run } from '../api/types'
import { describeError } from '../lib/errors'
import { formatDate, statusLabel } from '../lib/format'

export function DeleteRunDialog({
  open, runs, providers, benchmarks, onClose, onConfirm,
}: {
  open: boolean
  runs: Run[]
  providers: Provider[]
  benchmarks: BenchmarkSummary[]
  onClose: () => void
  onConfirm: () => Promise<void>
}) {
  const [acknowledged, setAcknowledged] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const bulk = runs.length > 1
  const runKey = runs.map((run) => run.id).join(',')

  useEffect(() => {
    if (open) {
      setAcknowledged(false)
      setError(null)
    }
  }, [open, runKey])

  const providerCount = new Set(runs.map((run) => run.provider_id)).size
  const benchmarkCount = new Set(runs.map((run) => run.benchmark_id)).size

  if (!open) return null

  async function submit() {
    if (bulk && !acknowledged) return
    setSubmitting(true)
    setError(null)
    try {
      await onConfirm()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="delete-run-title">
      <h2 id="delete-run-title">{bulk ? '删除所选 Run' : '删除 Run'}</h2>
      {bulk ? (
        <p>将删除 {runs.length} 个 Run，涉及 {providerCount} 个 Provider、{benchmarkCount} 个题集。</p>
      ) : (
        <dl>
          <dt>Provider</dt><dd>{providers.find((p) => p.id === runs[0].provider_id)?.name}</dd>
          <dt>题集</dt><dd>{benchmarks.find((b) => b.id === runs[0].benchmark_id)?.name}</dd>
          <dt>时间</dt><dd>{formatDate(runs[0].created_at)}</dd>
          <dt>状态</dt><dd>{statusLabel(runs[0].status)}</dd>
        </dl>
      )}
      {bulk && (
        <label>
          <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
          我理解这些 Run 及其关联数据无法恢复
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      <button type="button" onClick={onClose} disabled={submitting}>取消</button>
      <button
        type="button"
        onClick={() => void submit()}
        disabled={submitting || (bulk && !acknowledged)}
      >
        {submitting ? '删除中…' : '确认删除'}
      </button>
    </div>
  )
}
```

实现时使用现有 `Button` / `Alert` 原语替换原生按钮与错误段落，保持视觉一致。

- [ ] **Step 4: Run component test**

Run: `cd frontend && npm run test:run -- src/components/DeleteRunDialog.test.tsx`

Expected: PASS。

### Task 5: Run 页面分组与删除操作

**Files:**
- Modify: `frontend/src/pages/RunsPage.tsx`
- Modify: `frontend/src/pages/RunsPage.test.tsx`
- Test: `frontend/src/pages/RunsPage.test.tsx`

**Interfaces:**
- Consumes: `useRuns`、`useProviders`、`useBenchmarks`、`useDeleteRuns`、`DeleteRunDialog`。
- Produces: Provider 分组列表；恰好 2 条启用对比；至少 1 条启用批量删除；非终态不可选择。

- [ ] **Step 1: Update failing page tests**

将 `rowIds()` 的分组期望改为按 Provider 组顺序；确保测试 fixture 包含 `run-a`、`run-b` 两个终态和 `running-run` 一个运行中 Run，再增加：

```tsx
it('groups runs by provider and disables running rows', () => {
  render(<RunsView runs={runs} providers={providers} benchmarks={benchmarks} />)
  expect(screen.getAllByTestId('run-provider-group')).toHaveLength(2)
  expect(screen.getByLabelText('选择 running-run')).toBeDisabled()
})

it('enables delete for one row and compare only for two', async () => {
  const user = userEvent.setup()
  render(<RunsView runs={runs} providers={providers} benchmarks={benchmarks} />)

  await user.click(screen.getByLabelText('选择 run-a'))
  expect(screen.getByRole('button', { name: '批量删除' })).toBeEnabled()
  expect(screen.getByRole('button', { name: '对比' })).toBeDisabled()

  await user.click(screen.getByLabelText('选择 run-b'))
  expect(screen.getByRole('button', { name: '对比' })).toBeEnabled()
})
```

- [ ] **Step 2: Run page tests to verify they fail**

Run: `cd frontend && npm run test:run -- src/pages/RunsPage.test.tsx`

Expected: FAIL，尚无 Provider 分组和删除按钮。

- [ ] **Step 3: Implement grouping and actions**

在 `RunsView` 中保留现有 `visible` 排序结果，然后按 Provider 分组：

```tsx
const groups = useMemo(() => {
  const map = new Map<string, Run[]>()
  for (const run of visible) {
    const list = map.get(run.provider_id) ?? []
    list.push(run)
    map.set(run.provider_id, list)
  }
  return [...map.entries()].map(([providerId, items]) => ({
    providerId,
    provider: providerById.get(providerId),
    runs: items,
  }))
}, [visible, providerById])

const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
const [deleteIds, setDeleteIds] = useState<string[] | null>(null)
const removeRuns = useDeleteRuns()
const selectedList = [...selected]
const canCompare = selectedList.length === 2
const canDelete = selectedList.length >= 1
```

渲染每个分组：

```tsx
<section key={group.providerId} data-testid="run-provider-group">
  <button
    type="button"
    aria-expanded={!collapsed.has(group.providerId)}
    onClick={() => setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(group.providerId)) next.delete(group.providerId)
      else next.add(group.providerId)
      return next
    })}
  >
    {group.provider?.name ?? group.providerId}
    <span>{group.provider?.model}</span>
    <span>{group.runs.length} Runs</span>
  </button>
  {!collapsed.has(group.providerId) && group.runs.map((run) => (
    <RunRow
      key={run.id}
      run={run}
      providerName={group.provider?.name ?? run.provider_id}
      providerModel={group.provider?.model ?? '—'}
      benchmarkName={benchmarkById.get(run.benchmark_id)?.name ?? run.benchmark_id}
      benchmarkTasks={benchmarkById.get(run.benchmark_id)?.task_count ?? null}
      selected={selected.has(run.id)}
      selectable={run.status !== 'queued' && run.status !== 'running'}
      onToggle={() => toggleRun(run.id)}
      onDelete={() => setDeleteIds([run.id])}
    />
  ))}
</section>
```

`RunRow` 增加 `selectable` 与 `onDelete`：复选框 `disabled={!selectable}`，标题显示“请先取消并等待终态”，行尾增加删除图标，仅终态显示；删除按钮点击必须 `event.stopPropagation()`，避免触发行跳转。

操作栏增加，并将计数文案从 `已选 x/2` 改为 `已选 x`，允许选择超过 2 条：

```tsx
<Button
  type="button"
  variant="danger"
  disabled={!canDelete}
  onClick={() => setDeleteIds(selectedList)}
>
  批量删除
</Button>
```

页面底部挂载：

```tsx
<DeleteRunDialog
  open={deleteIds !== null}
  runs={runs.filter((run) => deleteIds?.includes(run.id))}
  providers={providers}
  benchmarks={benchmarks}
  onClose={() => setDeleteIds(null)}
  onConfirm={async () => {
    if (!deleteIds) return
    await removeRuns.mutateAsync(deleteIds)
    setSelected(new Set())
    setDeleteIds(null)
  }}
/>
```

失败时 `DeleteRunDialog` 捕获并展示错误，不清空选择、不关闭弹窗。

- [ ] **Step 4: Run page tests**

Run: `cd frontend && npm run test:run -- src/pages/RunsPage.test.tsx`

Expected: PASS。

### Task 6: 门禁与 E2E

**Files:**
- Modify: `frontend/e2e/workbench.spec.ts`

- [ ] **Step 1: Extend E2E**

在现有 Run 完成并进入结果页后，返回 Runs 页，删除该 Run：

```ts
await page.goto('/runs')
const row = page.getByTestId('run-row').filter({ hasText: 'e2e' }).first()
await row.getByRole('button', { name: /删除/ }).click()
await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click()
await expect(page.getByTestId('run-row').filter({ hasText: 'e2e' })).toHaveCount(0)
```

- [ ] **Step 2: Run backend gate**

Run: `uv run pytest -m "not slow"`

Expected: 全绿。

- [ ] **Step 3: Run frontend gates**

Run: `cd frontend && npm run typecheck && npm run test:run && npm run build`

Expected: 0 TypeScript error，Vitest 全绿，构建成功。

- [ ] **Step 4: Run E2E**

Run: `cd frontend && npm run e2e`

Expected: 全绿；若端口被占，记录占用进程并重试，不跳过。
