import { render as renderComponent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../api/client'
import {
  useBenchmarks,
  useLeaderboard,
  useProviders,
  useRuns,
} from '../api/queries'
import type {
  BenchmarkSummary,
  LeaderboardConfig,
  LeaderboardMatrix,
  LeaderboardRow,
  LeaderboardSingle,
} from '../api/types'
import LeaderboardPage from './LeaderboardPage'

vi.mock('../api/queries', () => ({
  useBenchmarks: vi.fn(),
  useLeaderboard: vi.fn(),
  useProviders: vi.fn(),
  useRuns: vi.fn(),
}))

const baseline: LeaderboardConfig = {
  solver: 'off',
  skill: 'none',
  tool_mode: 'both',
  require_plan: false,
  prompt_version: 'v1',
}

const benchmarks: BenchmarkSummary[] = [
  {
    id: 'b',
    name: 'B',
    version: 'v1',
    kind: 'frozen',
    cube: '2x2',
    content_hash: 'hash-b',
    frozen_at: '2026-11-28T00:00:00+00:00',
    task_count: 12,
  },
  {
    id: 'b2',
    name: 'B2',
    version: 'v1',
    kind: 'frozen',
    cube: '3x3',
    content_hash: 'hash-b2',
    frozen_at: '2026-11-28T00:00:00+00:00',
    task_count: 4,
  },
]

const row: LeaderboardRow = {
  provider_id: 'p',
  provider_name: 'P',
  model: 'm',
  run_id: 'r',
  solve_rate: 0.5,
  ci95: [0.2, 0.8],
  solved: 6,
  tasks: 12,
  mean_efficiency: 1.1,
  mean_progress: 0.7,
  protocol_errors: 2,
  small_sample: false,
  anomaly: 'environment_failure',
  anomaly_run_id: 'bad',
}

function singleBoard(overrides: Partial<LeaderboardSingle> = {}): LeaderboardSingle {
  return {
    view: 'single',
    config: baseline,
    benchmark: { id: 'b', name: 'B', cube: '2x2', task_count: 12 },
    rows: [row],
    ...overrides,
  }
}

function matrixBoard(overrides: Partial<LeaderboardMatrix> = {}): LeaderboardMatrix {
  return {
    view: 'matrix',
    config: baseline,
    benchmarks: [
      { id: 'b', name: 'B', cube: '2x2', task_count: 12 },
      { id: 'b2', name: 'B2', cube: '3x3', task_count: 4 },
    ],
    rows: [
      {
        provider_id: 'p',
        provider_name: 'P',
        model: 'm',
        cells: [
          {
            benchmark_id: 'b',
            run_id: 'r',
            solve_rate: 0.5,
            solved: 6,
            tasks: 12,
            anomaly: null,
          },
          {
            benchmark_id: 'b2',
            run_id: null,
            solve_rate: null,
            solved: null,
            tasks: 4,
            anomaly: null,
          },
        ],
      },
    ],
    ...overrides,
  }
}

function mockBoard(data: LeaderboardSingle | LeaderboardMatrix | undefined, isPending = false) {
  vi.mocked(useLeaderboard).mockReturnValue({
    data,
    isPending,
    error: null,
  } as never)
}

function render(children: ReactNode) {
  return renderComponent(<MemoryRouter>{children}</MemoryRouter>)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(useBenchmarks).mockReturnValue({
    data: benchmarks,
    isPending: false,
    error: null,
  } as never)
  mockBoard(undefined)
  // 旧页面在 RED 阶段仍消费这两个 query；避免因 QueryClient 缺失而报错，
  // 从而让新断言因“未使用 API 排行榜”这一真实差异失败。
  vi.mocked(useRuns).mockReturnValue({
    data: [],
    isPending: false,
    error: null,
  } as never)
  vi.mocked(useProviders).mockReturnValue({
    data: [],
    isPending: false,
    error: null,
  } as never)
})

describe('LeaderboardPage', () => {
  it('renders strict single-board rows and anomaly link', () => {
    vi.mocked(useLeaderboard).mockReturnValue({
      data: {
        view: 'single',
        config: baseline,
        benchmark: { id: 'b', name: 'B', cube: '2x2', task_count: 12 },
        rows: [{
          provider_id: 'p', provider_name: 'P', model: 'm', run_id: 'r',
          solve_rate: 0.5, ci95: [0.2, 0.8], solved: 6, tasks: 12,
          mean_efficiency: 1.1, mean_progress: 0.7, protocol_errors: 2,
          small_sample: false, anomaly: 'environment_failure', anomaly_run_id: 'bad',
        }],
      },
    } as never)

    render(<LeaderboardPage />)
    expect(screen.getByText('50%')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /environment_failure/ }))
      .toHaveAttribute('href', '/runs/bad')
  })

  it('renders matrix cells without a total column', () => {
    vi.mocked(useLeaderboard).mockReturnValue({
      data: {
        view: 'matrix', config: baseline,
        benchmarks: [{ id: 'b', name: 'B', cube: '2x2', task_count: 12 }],
        rows: [{
          provider_id: 'p', provider_name: 'P', model: 'm',
          cells: [{
            benchmark_id: 'b', run_id: 'r', solve_rate: 0.5,
            solved: 6, tasks: 12, anomaly: null,
          }],
        }],
      },
    } as never)

    render(<LeaderboardPage />)
    expect(screen.queryByRole('columnheader', { name: /总分|加权/ })).toBeNull()
    expect(screen.getByRole('link', { name: /50%/ })).toHaveAttribute('href', '/runs/r')
  })

  it('defaults to the single view with the baseline query disabled until selection', () => {
    mockBoard(undefined, true)
    const { container } = render(<LeaderboardPage />)

    expect(screen.getByRole('button', { name: '单题集排名' })).toHaveClass('bg-accent')
    expect(screen.getByRole('button', { name: '全部题集矩阵' })).toHaveClass('border-line')
    expect(screen.getByRole('button', { name: '单题集排名' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '全部题集矩阵' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('请选择题集')).toBeVisible()
    expect(container.querySelector('[aria-busy="true"]')).not.toBeInTheDocument()
    expect(useLeaderboard).toHaveBeenLastCalledWith('single', undefined, baseline)
  })

  it('queries the selected benchmark and renders its API rows', async () => {
    const user = userEvent.setup()
    vi.mocked(useLeaderboard).mockImplementation(((view: 'single' | 'matrix', benchmarkId: string | undefined, config: LeaderboardConfig) => ({
      data: view === 'single' && benchmarkId === 'b' ? singleBoard({ config }) : undefined,
      isPending: view === 'single' && !benchmarkId,
      error: null,
    })) as never)

    render(<LeaderboardPage />)
    await user.selectOptions(screen.getByLabelText('题集筛选'), 'b')

    expect(useLeaderboard).toHaveBeenLastCalledWith('single', 'b', baseline)
    expect(await screen.findByText('50%')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /P/ })).toHaveAttribute('href', '/runs/r')
  })

  it('switches to the API matrix view', async () => {
    const user = userEvent.setup()
    vi.mocked(useLeaderboard).mockImplementation(((view: 'single' | 'matrix') => ({
      data: view === 'matrix' ? matrixBoard() : undefined,
      isPending: view === 'single',
      error: null,
    })) as never)

    render(<LeaderboardPage />)
    await user.click(screen.getByRole('button', { name: '全部题集矩阵' }))

    expect(useLeaderboard).toHaveBeenLastCalledWith('matrix', undefined, baseline)
    expect(await screen.findByTestId('leaderboard-matrix')).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: /B2/ })).toBeInTheDocument()
  })

  it('updates query config and keeps prompt_version synchronized with require_plan', async () => {
    const user = userEvent.setup()
    vi.mocked(useLeaderboard).mockImplementation(((view: 'single' | 'matrix', benchmarkId: string | undefined, config: LeaderboardConfig) => ({
      data: view === 'single' && benchmarkId ? singleBoard({ config }) : undefined,
      isPending: view === 'single' && !benchmarkId,
      error: null,
    })) as never)

    render(<LeaderboardPage />)
    await user.selectOptions(screen.getByLabelText('题集筛选'), 'b')
    await screen.findByText('50%')
    await user.selectOptions(screen.getByLabelText('求解器配置'), 'assist')
    await user.selectOptions(screen.getByLabelText('方法 Pack'), 'lbl')
    await user.selectOptions(screen.getByLabelText('工具模式'), 'batch_only')
    await user.click(screen.getByLabelText('要求先提交计划'))

    expect(useLeaderboard).toHaveBeenLastCalledWith('single', 'b', {
      solver: 'assist',
      skill: 'lbl',
      tool_mode: 'batch_only',
      require_plan: true,
      prompt_version: 'v2-plan',
    })

    await user.click(screen.getByLabelText('要求先提交计划'))
    expect(useLeaderboard).toHaveBeenLastCalledWith('single', 'b', {
      solver: 'assist',
      skill: 'lbl',
      tool_mode: 'batch_only',
      require_plan: false,
      prompt_version: 'v1',
    })
  })

  it('renders all single-board metrics without creating aggregate rows', () => {
    mockBoard(singleBoard())

    render(<LeaderboardPage />)

    expect(screen.getByRole('columnheader', { name: '排名' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Provider/模型' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'CI95' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '效率' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '平均进度' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '协议错误' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '样本量' })).toBeInTheDocument()
    expect(screen.getByText('20%–80%')).toBeInTheDocument()
    expect(screen.getByText('1.10')).toBeInTheDocument()
    expect(screen.getByText('70%')).toBeInTheDocument()
    expect(screen.getByText('6/12')).toBeInTheDocument()
    expect(screen.getAllByTestId('leaderboard-row')).toHaveLength(1)
  })

  it('shows an explicit empty state when the API has no valid rows', () => {
    mockBoard(singleBoard({ rows: [] }))

    render(<LeaderboardPage />)

    expect(screen.getByText('暂无有效成绩')).toBeInTheDocument()
    expect(screen.queryByTestId('leaderboard-row')).not.toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('marks small samples using the API flag and sample size', () => {
    mockBoard(singleBoard({
      rows: [{ ...row, tasks: 6, solved: 3, small_sample: true }],
    }))

    render(<LeaderboardPage />)

    expect(screen.getByText('小样本 N<10')).toBeInTheDocument()
    expect(screen.getByText('3/6')).toBeInTheDocument()
  })

  it('shows empty matrix cells and links both valid and anomaly runs', () => {
    mockBoard(matrixBoard({
      rows: [{
        provider_id: 'p',
        provider_name: 'P',
        model: 'm',
        cells: [
          {
            benchmark_id: 'b',
            run_id: 'r',
            solve_rate: 0.5,
            solved: 6,
            tasks: 12,
            anomaly: 'cancelled',
            anomaly_run_id: 'bad-valid',
          },
          {
            benchmark_id: 'b2',
            run_id: null,
            solve_rate: null,
            solved: null,
            tasks: 4,
            anomaly: 'environment_failure',
            anomaly_run_id: 'bad-env',
          },
        ],
      }],
    }))

    render(<LeaderboardPage />)

    expect(screen.getByText('无有效成绩')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'cancelled' })).toHaveAttribute(
      'href',
      '/runs/bad-valid',
    )
    expect(screen.getByRole('link', { name: 'environment_failure' })).toHaveAttribute(
      'href',
      '/runs/bad-env',
    )
  })

  it('shows a table skeleton while a selected benchmark query is pending', async () => {
    const user = userEvent.setup()
    vi.mocked(useLeaderboard).mockImplementation(((view: 'single' | 'matrix', benchmarkId: string | undefined) => ({
      data: undefined,
      isPending: view === 'single' && Boolean(benchmarkId),
      error: null,
    })) as never)

    const { container } = render(<LeaderboardPage />)
    await user.selectOptions(screen.getByLabelText('题集筛选'), 'b')

    expect(container.querySelector('[aria-busy="true"]')).toBeInTheDocument()
  })

  it('shows an alert when the leaderboard query fails', async () => {
    const user = userEvent.setup()
    vi.mocked(useLeaderboard).mockImplementation(((view: 'single' | 'matrix') => ({
      data: undefined,
      isPending: false,
      error: view === 'matrix' ? new ApiError(500, 'leaderboard failed') : null,
    })) as never)

    render(<LeaderboardPage />)
    await user.click(screen.getByRole('button', { name: '全部题集矩阵' }))

    expect(screen.getByRole('alert')).toHaveTextContent('leaderboard failed')
  })

  it('shows an alert when the benchmark list query fails', () => {
    vi.mocked(useBenchmarks).mockReturnValue({
      data: undefined,
      isPending: false,
      error: new ApiError(503, 'benchmarks unavailable'),
    } as never)

    render(<LeaderboardPage />)

    expect(screen.getByRole('alert')).toHaveTextContent('benchmarks unavailable')
  })
})
