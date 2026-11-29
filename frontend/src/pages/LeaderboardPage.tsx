import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useBenchmarks, useLeaderboard } from '../api/queries'
import type {
  LeaderboardConfig,
  LeaderboardMatrix,
  LeaderboardRow,
  LeaderboardSingle,
  SkillMode,
  SolverMode,
  ToolMode,
} from '../api/types'
import { describeError } from '../lib/errors'
import { formatPercent } from '../lib/format'
import { Alert } from '../ui/Alert'
import { Button } from '../ui/Button'
import { Card } from '../ui/Card'
import { EmptyState } from '../ui/EmptyState'
import { PageHeader } from '../ui/PageHeader'
import { PageSkeleton } from '../ui/PageSkeleton'
import { Select } from '../ui/Select'

function AnomalyLink({
  anomaly,
  runId,
}: {
  anomaly: string | null
  runId?: string | null
}) {
  if (!anomaly) return <span className="text-text-faint">—</span>
  if (!runId) return <span className="text-xs text-warning">{anomaly}</span>
  return (
    <Link
      className="text-xs text-warning hover:underline"
      to={`/runs/${encodeURIComponent(runId)}`}
    >
      {anomaly}
    </Link>
  )
}

function SingleBoardTable({ rows }: { rows: LeaderboardRow[] }) {
  return (
    <div className="overflow-auto">
      <table className="board min-w-[920px]">
        <thead>
          <tr>
            <th scope="col" className="rank">排名</th>
            <th scope="col">Provider/模型</th>
            <th scope="col" className="r">解出率</th>
            <th scope="col" className="r">CI95</th>
            <th scope="col" className="r">效率</th>
            <th scope="col" className="r">平均进度</th>
            <th scope="col" className="r">协议错误</th>
            <th scope="col" className="r">样本量</th>
            <th scope="col">异常</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr
              key={`${row.provider_id}:${row.run_id}`}
              data-testid="leaderboard-row"
              className={index === 0 ? 'top' : undefined}
            >
              <td className="rank">{String(index + 1).padStart(2, '0')}</td>
              <td className="who whitespace-nowrap">
                <Link
                  className="hover:text-accent"
                  title="查看有效 Run"
                  to={`/runs/${encodeURIComponent(row.run_id)}`}
                >
                  <b>{row.provider_name}</b>
                  <span>{row.model}</span>
                </Link>
              </td>
              <td className="r">
                <div className="rate-cell">
                  <b className="font-mono">{formatPercent(row.solve_rate, 0)}</b>
                  <span className="rate-bar" aria-hidden>
                    <i style={{ width: `${row.solve_rate * 100}%` }} />
                  </span>
                </div>
              </td>
              <td className="r ci whitespace-nowrap">
                {formatPercent(row.ci95[0], 0)}–{formatPercent(row.ci95[1], 0)}
              </td>
              <td className="r font-mono">{row.mean_efficiency.toFixed(2)}</td>
              <td className="r font-mono">{formatPercent(row.mean_progress, 0)}</td>
              <td className="r font-mono text-text-dim">{row.protocol_errors}</td>
              <td className="r whitespace-nowrap">
                <span className="font-mono">{row.solved}/{row.tasks}</span>
                {row.small_sample && (
                  <span className="ml-2 text-xs text-warning">小样本 N&lt;10</span>
                )}
              </td>
              <td>
                <AnomalyLink anomaly={row.anomaly} runId={row.anomaly_run_id} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function MatrixBoardTable({ data }: { data: LeaderboardMatrix }) {
  return (
    <div className="overflow-auto">
      <table className="board min-w-[640px]" data-testid="leaderboard-matrix">
        <thead>
          <tr>
            <th scope="col">Provider/模型</th>
            {data.benchmarks.map((benchmark) => (
              <th key={benchmark.id} scope="col">
                {benchmark.name}{' '}
                <span className="ml-2 font-mono text-[10px] text-text-faint">
                  {benchmark.cube} · {benchmark.task_count} 题
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row) => (
            <tr key={row.provider_id} data-testid="leaderboard-matrix-row">
              <td className="who whitespace-nowrap">
                <b>{row.provider_name}</b>
                <span>{row.model}</span>
              </td>
              {data.benchmarks.map((benchmark) => {
                const cell = row.cells.find(
                  (item) => item.benchmark_id === benchmark.id,
                )
                return (
                  <td key={benchmark.id}>
                    {cell?.run_id ? (
                      <Link
                        className="font-mono text-accent hover:underline"
                        to={`/runs/${encodeURIComponent(cell.run_id)}`}
                      >
                        {formatPercent(cell.solve_rate, 0)} · {cell.solved}/{cell.tasks}
                      </Link>
                    ) : (
                      <span className="text-text-faint">无有效成绩</span>
                    )}
                    {cell?.anomaly && cell.anomaly_run_id && (
                      <div className="mt-1">
                        <AnomalyLink
                          anomaly={cell.anomaly}
                          runId={cell.anomaly_run_id}
                        />
                      </div>
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function BoardContent({ data }: { data: LeaderboardSingle | LeaderboardMatrix }) {
  if (data.rows.length === 0) {
    return (
      <EmptyState
        title="暂无有效成绩"
        hint="当前 Harness 配置下没有满足严格资格的评测，请调整筛选条件。"
      />
    )
  }
  return data.view === 'single' ? (
    <SingleBoardTable rows={data.rows} />
  ) : (
    <MatrixBoardTable data={data} />
  )
}

export default function LeaderboardPage() {
  const [view, setView] = useState<'single' | 'matrix'>('single')
  const [benchmarkId, setBenchmarkId] = useState('')
  const [config, setConfig] = useState<LeaderboardConfig>({
    solver: 'off',
    skill: 'none',
    tool_mode: 'both',
    require_plan: false,
    prompt_version: 'v1',
  })
  const board = useLeaderboard(view, benchmarkId || undefined, config)
  const benchmarks = useBenchmarks()

  function setRequirePlan(value: boolean) {
    setConfig((current) => ({
      ...current,
      require_plan: value,
      prompt_version: value ? 'v2-plan' : 'v1',
    }))
  }

  if (benchmarks.isPending) {
    return <PageSkeleton variant="table" rows={6} />
  }
  if (benchmarks.error) {
    return <Alert tone="danger">{describeError(benchmarks.error)}</Alert>
  }

  let content: ReactNode
  if (board.error) {
    content = <Alert tone="danger">{describeError(board.error)}</Alert>
  } else if (view === 'single' && !benchmarkId && !board.data) {
    content = (
      <EmptyState
        title="请选择题集"
        hint="选择题集后，将按当前 Harness 配置展示严格资格下的最近有效 Run。"
      />
    )
  } else if (board.isPending && !board.data) {
    content = <PageSkeleton variant="table" rows={6} />
  } else if (board.data) {
    content = <BoardContent data={board.data} />
  } else {
    content = (
      <EmptyState
        title="暂无有效成绩"
        hint="当前 Harness 配置下没有满足严格资格的评测，请调整筛选条件。"
      />
    )
  }

  return (
    <div>
      <PageHeader
        eyebrow="评测记录"
        title="排行榜"
        subtitle="严格 Harness 资格 · 最近有效 Run · 不设跨题集总分"
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant={view === 'single' ? 'primary' : 'secondary'}
              aria-pressed={view === 'single'}
              onClick={() => setView('single')}
            >
              单题集排名
            </Button>
            <Button
              type="button"
              variant={view === 'matrix' ? 'primary' : 'secondary'}
              aria-pressed={view === 'matrix'}
              onClick={() => setView('matrix')}
            >
              全部题集矩阵
            </Button>
          </div>
        }
      />

      <Card className="mb-4 flex flex-wrap items-end gap-3 p-4">
        {view === 'single' && (
          <Select
            label="题集筛选"
            className="w-56"
            value={benchmarkId}
            onChange={(event) => setBenchmarkId(event.target.value)}
          >
            <option value="">未选择题集</option>
            {(benchmarks.data ?? []).map((benchmark) => (
              <option key={benchmark.id} value={benchmark.id}>
                {benchmark.name}（{benchmark.cube} · {benchmark.task_count} 题）
              </option>
            ))}
          </Select>
        )}
        <Select
          label="求解器配置"
          className="w-32"
          value={config.solver}
          onChange={(event) =>
            setConfig((current) => ({
              ...current,
              solver: event.target.value as SolverMode,
            }))
          }
        >
          <option value="off">关闭</option>
          <option value="assist">辅助</option>
        </Select>
        <Select
          label="方法 Pack"
          className="w-32"
          value={config.skill}
          onChange={(event) =>
            setConfig((current) => ({
              ...current,
              skill: event.target.value as SkillMode,
            }))
          }
        >
          <option value="none">不使用</option>
          <option value="ortega">ortega</option>
          <option value="lbl">lbl</option>
        </Select>
        <Select
          label="工具模式"
          className="w-36"
          value={config.tool_mode}
          onChange={(event) =>
            setConfig((current) => ({
              ...current,
              tool_mode: event.target.value as ToolMode,
            }))
          }
        >
          <option value="both">混合</option>
          <option value="turn_only">单步</option>
          <option value="batch_only">批量</option>
        </Select>
        <label className="flex h-[34px] items-center gap-2 text-[13px] text-text">
          <input
            type="checkbox"
            className="accent-accent"
            checked={config.require_plan}
            onChange={(event) => setRequirePlan(event.target.checked)}
          />
          要求先提交计划
        </label>
        <span className="h-[34px] py-2 font-mono text-xs text-text-faint">
          Prompt {config.prompt_version}
        </span>
      </Card>

      {content}
    </div>
  )
}
