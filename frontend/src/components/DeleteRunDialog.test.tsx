import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { ApiError } from '../api/client'
import type { Run } from '../api/types'
import { DeleteRunDialog } from './DeleteRunDialog'

const deletionError = new ApiError(409, JSON.stringify({ message: '删除失败' }))
const deletionErrorText = '请求冲突（HTTP 409）：删除失败'

const run: Run = {
  id: 'r1', provider_id: 'p1', benchmark_id: 'b1', status: 'finished',
  tool_mode: 'both', prompt_version: 'v1', totals: null, error: null,
  created_at: '2026-11-28T00:00:00Z', started_at: null, finished_at: null,
  budget: {
    max_moves: 30, max_tool_calls: 50, max_tokens: 300000,
    max_seconds: 300, turn_timeout: 120,
  },
}

it('renders no dialog content when open with no remaining Runs', () => {
  const { container } = render(
    <DeleteRunDialog
      open
      runs={[]}
      providers={[]}
      benchmarks={[]}
      onClose={() => {}}
      onConfirm={async () => {}}
    />,
  )

  expect(container).toBeEmptyDOMElement()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('requires acknowledgement for bulk deletion', async () => {
  const user = userEvent.setup()
  render(
    <DeleteRunDialog
      open
      runs={[run, { id: 'r2', provider_id: 'p1', benchmark_id: 'b1', status: 'finished', created_at: '2026-11-28T00:00:00Z' } as never]}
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

it('shows single-run details without acknowledgement', () => {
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

  expect(screen.getByRole('heading', { name: '删除 Run' })).toBeInTheDocument()
  expect(screen.getByText('P')).toBeInTheDocument()
  expect(screen.getByText('B')).toBeInTheDocument()
  expect(screen.getByText('已完成')).toBeInTheDocument()
  expect(screen.getByText('无结果摘要（已完成）')).toBeInTheDocument()
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '确认删除' })).toBeEnabled()
})

it('shows solved and task counts for a single Run with totals', () => {
  const runWithTotals = {
    ...run,
    totals: {
      partial: true,
      totals: { tasks: 4, solved: 1 },
    },
  } as never

  render(
    <DeleteRunDialog
      open
      runs={[runWithTotals]}
      providers={[{ id: 'p1', name: 'P' }] as never}
      benchmarks={[{ id: 'b1', name: 'B' }] as never}
      onClose={() => {}}
      onConfirm={async () => {}}
    />,
  )

  expect(screen.getByText('已解出 1 / 4，部分结果')).toBeInTheDocument()
})

it('shows a status-aware fallback when a terminal Run has no totals', () => {
  render(
    <DeleteRunDialog
      open
      runs={[{ ...run, status: 'cancelled' } as never]}
      providers={[{ id: 'p1', name: 'P' }] as never}
      benchmarks={[{ id: 'b1', name: 'B' }] as never}
      onClose={() => {}}
      onConfirm={async () => {}}
    />,
  )

  expect(screen.getByText('无结果摘要（已取消）')).toBeInTheDocument()
})

const bulkRuns = [
  run,
  { id: 'r2', provider_id: 'p1', benchmark_id: 'b1', status: 'finished', created_at: '2026-11-28T00:00:00Z' } as never,
]
const defaultProps = {
  open: true,
  runs: bulkRuns,
  providers: [{ id: 'p1', name: 'P' }] as never,
  benchmarks: [{ id: 'b1', name: 'B' }] as never,
  onClose: () => {},
  onConfirm: async () => {},
}

async function acknowledgeAndSubmit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('checkbox'))
  await user.click(screen.getByRole('button', { name: '确认删除' }))
}

it('resets acknowledgement and error when reopened', async () => {
  const user = userEvent.setup()
  const onConfirm = vi.fn().mockRejectedValue(deletionError)
  const { rerender } = render(<DeleteRunDialog {...defaultProps} onConfirm={onConfirm} />)

  await acknowledgeAndSubmit(user)
  expect(await screen.findByRole('alert')).toHaveTextContent(deletionErrorText)
  expect(screen.getByRole('checkbox')).toBeChecked()

  rerender(<DeleteRunDialog {...defaultProps} open={false} onConfirm={onConfirm} />)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  rerender(<DeleteRunDialog {...defaultProps} onConfirm={onConfirm} />)

  expect(screen.getByRole('checkbox')).not.toBeChecked()
  expect(screen.getByRole('button', { name: '确认删除' })).toBeDisabled()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('resets acknowledgement and error when selected Run IDs change', async () => {
  const user = userEvent.setup()
  const onConfirm = vi.fn().mockRejectedValue(deletionError)
  const { rerender } = render(<DeleteRunDialog {...defaultProps} onConfirm={onConfirm} />)

  await acknowledgeAndSubmit(user)
  expect(await screen.findByRole('alert')).toHaveTextContent(deletionErrorText)
  expect(screen.getByRole('checkbox')).toBeChecked()

  rerender(
    <DeleteRunDialog
      {...defaultProps}
      runs={[run, { id: 'r3' } as never]}
      onConfirm={onConfirm}
    />,
  )

  expect(screen.getByRole('checkbox')).not.toBeChecked()
  expect(screen.getByRole('button', { name: '确认删除' })).toBeDisabled()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('disables controls and shows the loading label while confirmation is pending', async () => {
  const user = userEvent.setup()
  let resolveConfirmation!: () => void
  const pending = new Promise<void>((resolve) => { resolveConfirmation = resolve })
  const onConfirm = vi.fn(() => pending)
  render(<DeleteRunDialog {...defaultProps} onConfirm={onConfirm} />)

  await acknowledgeAndSubmit(user)

  expect(onConfirm).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('checkbox')).toBeDisabled()
  expect(screen.getByRole('checkbox')).toBeChecked()
  expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
  const confirm = screen.getByRole('button', { name: '删除中…' })
  expect(confirm).toBeDisabled()
  expect(confirm).toHaveAttribute('aria-busy', 'true')

  await act(async () => {
    resolveConfirmation()
    await pending
  })

  expect(screen.getByRole('checkbox')).toBeEnabled()
  expect(screen.getByRole('checkbox')).toBeChecked()
  expect(screen.getByRole('button', { name: '取消' })).toBeEnabled()
  expect(screen.getByRole('button', { name: '确认删除' })).toBeEnabled()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('surfaces submission errors and restores controls for retry', async () => {
  const user = userEvent.setup()
  const onConfirm = vi.fn().mockRejectedValue(deletionError)
  render(<DeleteRunDialog {...defaultProps} onConfirm={onConfirm} />)

  await acknowledgeAndSubmit(user)

  expect(await screen.findByRole('alert')).toHaveTextContent(deletionErrorText)
  expect(screen.getByRole('button', { name: '确认删除' })).toBeEnabled()
  expect(screen.getByRole('button', { name: '取消' })).toBeEnabled()
  expect(screen.getByRole('checkbox')).toBeEnabled()
})
