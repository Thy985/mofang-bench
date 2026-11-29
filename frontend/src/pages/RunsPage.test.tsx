import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import { ApiError } from '../api/client'
import type { AggregateReport, BenchmarkSummary, Provider, Run } from '../api/types'
import { RunsView } from './RunsPage'

const providers: Provider[] = [
  {
    id: 'p1',
    name: 'local',
    base_url: 'http://127.0.0.1:20129/v1',
    model: 'mock-model',
    api_key_ref: '',
    params: {},
    key_configured: true,
    key_stored: true,
    created_at: '2026-10-26T00:00:00+00:00',
  },
  {
    id: 'p2',
    name: 'local',
    base_url: 'https://api.example.com/v1',
    model: 'mock-model',
    api_key_ref: '',
    params: {},
    key_configured: false,
    key_stored: false,
    created_at: '2026-10-26T00:00:00+00:00',
  },
]

const benchmarks: BenchmarkSummary[] = [
  {
    id: 'b1',
    name: 'demo',
    version: 'v1',
    kind: 'frozen',
    cube: '2x2',
    content_hash: 'hash',
    frozen_at: '2026-10-26T00:00:00+00:00',
    task_count: 4,
  },
  {
    id: 'b2',
    name: 'other',
    version: 'v1',
    kind: 'frozen',
    cube: '3x3',
    content_hash: 'hash2',
    frozen_at: '2026-10-26T00:00:00+00:00',
    task_count: 1,
  },
]

function aggregate(solveRate: number): AggregateReport {
  return {
    benchmark_id: 'b1',
    benchmark_hash: 'hash',
    benchmark_total_tasks: 4,
    partial: false,
    totals: {
      tasks: 4,
      solved: Math.round(solveRate * 4),
      solve_rate: solveRate,
      ci95: [0, 1],
    },
    by_bin: {},
    episodes: [],
  }
}

function makeRun(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    provider_id: 'p1',
    benchmark_id: 'b1',
    tool_mode: 'both',
    prompt_version: 'v1',
    status: 'finished',
    totals: null,
    error: null,
    created_at: '2026-10-26T00:00:00+00:00',
    started_at: null,
    finished_at: null,
    budget: {
      max_moves: 30,
      max_tool_calls: 50,
      max_tokens: 300000,
      max_seconds: 300,
      turn_timeout: 120,
    },
    ...overrides,
  }
}

const runs: Run[] = [
  makeRun('r-older', {
    created_at: '2026-10-25T00:00:00+00:00',
    status: 'failed',
    provider_id: 'p2',
    totals: aggregate(0.75),
  }),
  makeRun('r-newest', {
    created_at: '2026-10-27T00:00:00+00:00',
    totals: aggregate(0.25),
  }),
  makeRun('r-middle', { totals: aggregate(0.5) }),
  makeRun('run-a', { created_at: '2026-10-29T00:00:00+00:00' }),
  makeRun('run-b', {
    created_at: '2026-10-26T00:00:00+00:00',
    provider_id: 'p2',
  }),
  makeRun('running-run', {
    created_at: '2026-10-28T00:00:00+00:00',
    provider_id: 'p2',
    status: 'running',
  }),
  makeRun('run-c', { created_at: '2026-10-24T00:00:00+00:00' }),
]

function LocationProbe() {
  const location = useLocation()
  return <span data-testid="loc">{`${location.pathname}${location.search}`}</span>
}

function renderView(props: Partial<{ runs: Run[] }> = {}, initialEntry = '/runs') {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  })
  const element = (nextProps: Partial<{ runs: Run[] }>) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <RunsView
          runs={nextProps.runs ?? runs}
          providers={providers}
          benchmarks={benchmarks}
        />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  )
  const result = render(element(props))
  return {
    ...result,
    rerenderView: (nextProps: Partial<{ runs: Run[] }>) => result.rerender(element(nextProps)),
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

function rowIds(): string[] {
  return screen
    .getAllByTestId('run-row')
    .map((row) => within(row).getByRole('checkbox').getAttribute('aria-label')!.slice(3))
}

function groupedRowIds(): string[][] {
  return screen.getAllByTestId('run-provider-group').map((group) =>
    within(group).getAllByTestId('run-row').map((row) =>
      within(row).getByRole('checkbox').getAttribute('aria-label')!.slice(3),
    ),
  )
}

describe('RunsView 筛选与排序', () => {
  it('默认全部行按 Provider 分组，组内按创建时间降序', () => {
    renderView()
    expect(groupedRowIds()).toEqual([
      ['run-a', 'r-newest', 'r-middle', 'run-c'],
      ['running-run', 'run-b', 'r-older'],
    ])
    expect(rowIds()).toEqual([
      'run-a', 'r-newest', 'r-middle', 'run-c',
      'running-run', 'run-b', 'r-older',
    ])
  })

  it('按 provider 筛选只剩匹配行', async () => {
    const user = userEvent.setup()
    renderView()
    await user.selectOptions(screen.getByLabelText('provider 筛选'), 'p2')
    expect(rowIds()).toEqual(['running-run', 'run-b', 'r-older'])
  })

  it('组合筛选无结果出无匹配空态，清除后恢复', async () => {
    const user = userEvent.setup()
    renderView()
    await user.selectOptions(screen.getByLabelText('provider 筛选'), 'p2')
    await user.selectOptions(screen.getByLabelText('benchmark 筛选'), 'b2')
    expect(screen.getByTestId('runs-no-match')).toBeInTheDocument()
    expect(screen.queryByTestId('run-row')).not.toBeInTheDocument()
    await user.click(
      within(screen.getByTestId('runs-no-match')).getByRole('button', {
        name: '清除筛选',
      }),
    )
    expect(screen.queryByTestId('runs-no-match')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('run-row')).toHaveLength(7)
  })

  it('初始 URL 参数直接生效', () => {
    renderView({}, '/runs?provider=p2')
    expect(rowIds()).toEqual(['running-run', 'run-b', 'r-older'])
  })

  it('排序 Select 切换解出率降序/升序，并把排序写进 URL', async () => {
    const user = userEvent.setup()
    renderView()
    const sortSelect = screen.getByLabelText('排序')
    await user.selectOptions(sortSelect, 'solve_rate:desc')
    expect(groupedRowIds()).toEqual([
      ['r-older', 'run-b', 'running-run'],
      ['r-middle', 'r-newest', 'run-a', 'run-c'],
    ])
    expect(rowIds()).toEqual([
      'r-older', 'run-b', 'running-run',
      'r-middle', 'r-newest', 'run-a', 'run-c',
    ])
    expect(screen.getByTestId('loc')).toHaveTextContent(
      'sort=solve_rate&order=desc',
    )
    await user.selectOptions(sortSelect, 'solve_rate:asc')
    expect(groupedRowIds()).toEqual([
      ['run-a', 'run-c', 'r-newest', 'r-middle'],
      ['run-b', 'running-run', 'r-older'],
    ])
    expect(rowIds()).toEqual([
      'run-a', 'run-c', 'r-newest', 'r-middle',
      'run-b', 'running-run', 'r-older',
    ])
    expect(screen.getByTestId('loc')).toHaveTextContent(
      'sort=solve_rate&order=asc',
    )
  })
})

describe('RunsView 勾选对比', () => {
  it('未选/选一个时按钮 disabled，已选计数 0 与 1', async () => {
    const user = userEvent.setup()
    renderView()
    const count = screen.getByTestId('runs-selected')
    expect(count).toHaveTextContent('已选 0')
    const disabled = screen.getByRole('button', { name: '对比' })
    expect(disabled).toBeDisabled()
    await user.click(screen.getByLabelText('选择 r-newest'))
    expect(count).toHaveTextContent('已选 1')
    expect(screen.getByRole('button', { name: '对比' })).toBeDisabled()
  })

  it('选满两个出现对比链接且 href 带两个 id，再点取消勾选恢复按钮', async () => {
    const user = userEvent.setup()
    renderView()
    await user.click(screen.getByLabelText('选择 r-newest'))
    await user.click(screen.getByLabelText('选择 r-middle'))
    expect(screen.getByTestId('runs-selected')).toHaveTextContent('已选 2')
    expect(screen.getByRole('link', { name: '对比' })).toHaveAttribute(
      'href',
      '/compare?runs=r-newest,r-middle',
    )
    await user.click(screen.getByLabelText('选择 r-middle'))
    expect(screen.getByRole('button', { name: '对比' })).toBeDisabled()
  })

  it('groups runs by provider_id even when names and models match', () => {
    renderView({ runs: [...runs, makeRun('queued-run', { status: 'queued' })] })
    expect(groupedRowIds()).toEqual([
      ['run-a', 'r-newest', 'r-middle', 'queued-run', 'run-c'],
      ['running-run', 'run-b', 'r-older'],
    ])
    expect(screen.getAllByTestId('run-provider-group')).toHaveLength(2)
    expect(screen.getByLabelText('选择 queued-run')).toBeDisabled()
    expect(screen.getByLabelText('选择 running-run')).toBeDisabled()
    expect(screen.queryByRole('button', { name: '删除 queued-run' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除 running-run' })).not.toBeInTheDocument()
  })

  it('enables delete for one row and compare only for two', async () => {
    const user = userEvent.setup()
    renderView()

    await user.click(screen.getByLabelText('选择 run-a'))
    expect(screen.getByRole('button', { name: '批量删除' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '对比' })).toBeDisabled()

    await user.click(screen.getByLabelText('选择 run-b'))
    expect(screen.getByRole('link', { name: '对比' })).toHaveAttribute(
      'href',
      '/compare?runs=run-a,run-b',
    )
  })

  it('allows more than two selections for bulk delete but disables compare', async () => {
    const user = userEvent.setup()
    renderView()
    for (const id of ['run-a', 'run-b', 'run-c']) {
      await user.click(screen.getByLabelText(`选择 ${id}`))
    }

    expect(screen.getByTestId('runs-selected')).toHaveTextContent('已选 3')
    expect(screen.getByRole('button', { name: '对比' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '批量删除' })).toBeEnabled()
  })

  it('collapses and expands a provider group without losing its runs', async () => {
    const user = userEvent.setup()
    renderView()
    const group = screen.getAllByTestId('run-provider-group')[0]
    const toggle = within(group).getByRole('button', { name: /local/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(within(group).queryByTestId('run-row')).not.toBeInTheDocument()
    await user.click(toggle)
    expect(within(group).getAllByTestId('run-row')).toHaveLength(4)
  })

  it('opens single-run deletion from its row without navigating', async () => {
    const user = userEvent.setup()
    const remove = vi.spyOn(api.runs, 'remove').mockResolvedValue({ deleted: 1 })
    renderView()

    await user.click(screen.getByRole('button', { name: '删除 run-a' }))
    expect(screen.getByTestId('loc')).toHaveTextContent('/runs')
    expect(screen.getByRole('heading', { name: '删除 Run' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '确认删除' }))

    await waitFor(() => {
      expect(remove).toHaveBeenCalledWith(['run-a'])
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })

  it('deletes more than two selected runs and clears the selection after success', async () => {
    const user = userEvent.setup()
    const remove = vi.spyOn(api.runs, 'remove').mockResolvedValue({ deleted: 1 })
    renderView()
    for (const id of ['run-a', 'run-b', 'run-c']) {
      await user.click(screen.getByLabelText(`选择 ${id}`))
    }
    await user.click(screen.getByRole('button', { name: '批量删除' }))
    expect(screen.getByRole('heading', { name: '删除所选 Run' })).toBeInTheDocument()
    await user.click(within(screen.getByRole('dialog')).getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: '确认删除' }))

    await waitFor(() => {
      expect(remove).toHaveBeenCalledWith(['run-a', 'run-b', 'run-c'])
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('runs-selected')).toHaveTextContent('已选 0')
  })

  it('closes deletion and clears stale selection when the selected Run disappears', async () => {
    const user = userEvent.setup()
    const remove = vi.spyOn(api.runs, 'remove').mockResolvedValue({ deleted: 1 })
    const gone = makeRun('gone')
    const survivor = makeRun('survivor')
    const { rerenderView } = renderView({ runs: [gone, survivor] })

    await user.click(screen.getByRole('button', { name: '删除 gone' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    rerenderView({ runs: [survivor] })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('选择 gone')).not.toBeInTheDocument()
    expect(screen.getByTestId('runs-selected')).toHaveTextContent('已选 0')
    expect(remove).not.toHaveBeenCalled()
  })

  it('keeps deletion open for a surviving Run and submits only its ID', async () => {
    const user = userEvent.setup()
    const remove = vi.spyOn(api.runs, 'remove').mockResolvedValue({ deleted: 1 })
    const gone = makeRun('gone')
    const survivor = makeRun('survivor')
    const { rerenderView } = renderView({ runs: [gone, survivor] })

    await user.click(screen.getByLabelText('选择 gone'))
    await user.click(screen.getByLabelText('选择 survivor'))
    await user.click(screen.getByRole('button', { name: '批量删除' }))
    rerenderView({ runs: [survivor] })

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('runs-selected')).toHaveTextContent('已选 1')
    expect(screen.getByLabelText('选择 survivor')).toBeChecked()
    await user.click(screen.getByRole('button', { name: '确认删除' }))

    await waitFor(() => {
      expect(remove).toHaveBeenCalledWith(['survivor'])
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })

  it('keeps the dialog and selection when deletion fails', async () => {
    const user = userEvent.setup()
    const remove = vi.spyOn(api.runs, 'remove').mockRejectedValue(
      new ApiError(409, JSON.stringify({ message: '删除失败' })),
    )
    renderView()
    await user.click(screen.getByLabelText('选择 run-a'))
    await user.click(screen.getByLabelText('选择 run-b'))
    await user.click(screen.getByRole('button', { name: '批量删除' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: '确认删除' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('删除失败')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('runs-selected')).toHaveTextContent('已选 2')
    expect(remove).toHaveBeenCalledWith(['run-a', 'run-b'])
  })
})
