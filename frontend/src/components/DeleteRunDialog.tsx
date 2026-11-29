import { useEffect, useState } from 'react'
import type { BenchmarkSummary, Provider, Run } from '../api/types'
import { describeError } from '../lib/errors'
import { formatDate, statusLabel } from '../lib/format'
import { Alert } from '../ui/Alert'
import { Button } from '../ui/Button'

function resultSummary(run: Run): string {
  if (!run.totals) return `无结果摘要（${statusLabel(run.status)}）`
  const { solved, tasks } = run.totals.totals
  return `已解出 ${solved} / ${tasks}${run.totals.partial ? '，部分结果' : ''}`
}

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

  if (!open || runs.length === 0) return null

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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-run-title"
        className="w-full max-w-md rounded-lg border border-line bg-surface p-5 shadow-xl"
      >
        <h2 id="delete-run-title" className="text-lg font-semibold text-text-strong">
          {bulk ? '删除所选 Run' : '删除 Run'}
        </h2>
        <div className="mt-4 text-sm text-text-dim">
          {bulk ? (
            <p>将删除 {runs.length} 个 Run，涉及 {providerCount} 个 Provider、{benchmarkCount} 个题集。</p>
          ) : (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
              <dt>Provider</dt><dd>{providers.find((p) => p.id === runs[0].provider_id)?.name}</dd>
              <dt>题集</dt><dd>{benchmarks.find((b) => b.id === runs[0].benchmark_id)?.name}</dd>
              <dt>时间</dt><dd>{formatDate(runs[0].created_at)}</dd>
              <dt>状态</dt><dd>{statusLabel(runs[0].status)}</dd>
              <dt>结果</dt><dd>{resultSummary(runs[0])}</dd>
            </dl>
          )}
        </div>
        {bulk && (
          <label className="mt-4 flex items-start gap-2 text-sm text-text">
            <input
              type="checkbox"
              checked={acknowledged}
              disabled={submitting}
              onChange={(event) => setAcknowledged(event.target.checked)}
              className="mt-0.5 accent-accent"
            />
            我理解这些 Run 及其关联数据无法恢复
          </label>
        )}
        {error && <Alert className="mt-4">{error}</Alert>}
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" onClick={onClose} disabled={submitting}>取消</Button>
          <Button
            type="button"
            variant="danger"
            onClick={() => void submit()}
            disabled={submitting || (bulk && !acknowledged)}
            loading={submitting}
          >
            {submitting ? '删除中…' : '确认删除'}
          </Button>
        </div>
      </div>
    </div>
  )
}
