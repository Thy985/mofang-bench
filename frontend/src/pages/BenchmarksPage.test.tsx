import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
} from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../api/client'
import type {
  BenchmarkCreate,
  BenchmarkDetail,
  BenchmarkSummary,
} from '../api/types'
import BenchmarkDetailPage, {
  BenchmarkDetailView,
} from './BenchmarkDetailPage'
import { ToastProvider } from '../ui/Toast'
import BenchmarksPage, { BenchmarksView } from './BenchmarksPage'

// focusFirstError 会调 scrollIntoView，jsdom 未实现，桩成 no-op。
Element.prototype.scrollIntoView = vi.fn()

const summary: BenchmarkSummary = {
  id: 'demo-2x2-3',
  name: 'demo',
  version: 'v1',
  kind: 'frozen',
  cube: '2x2',
  content_hash: 'abcdef123456',
  frozen_at: '2026-10-26T00:00:00+00:00',
  task_count: 1,
}

const detail: BenchmarkDetail = {
  ...summary,
  tasks: [
    {
      id: '2x2-1-1',
      cube: '2x2',
      scramble: ["R'"],
      scramble_depth: 1,
      state: {
        cube: '2x2',
        faces: {
          U: [['white', 'white'], ['white', 'white']],
          R: [['red', 'red'], ['red', 'red']],
          F: [['green', 'green'], ['green', 'green']],
          D: [['yellow', 'yellow'], ['yellow', 'yellow']],
          L: [['orange', 'orange'], ['orange', 'orange']],
          B: [['blue', 'blue'], ['blue', 'blue']],
        },
      },
      reference_length: 1,
      reference_kind: 'exact',
      bin: '1',
    },
  ],
}

const conflictDetail = (id: string) =>
  JSON.stringify({ message: 'benchmark already exists', id })

function PathProbe() {
  const location = useLocation()
  return <div data-testid="landed-at">{location.pathname}</div>
}

// 站内链接用 Link 渲染，视图必须有 Router 上下文
function renderView({
  benchmarks = [],
  loading = false,
  error = null,
  onCreate = vi.fn(),
}: {
  benchmarks?: BenchmarkSummary[]
  loading?: boolean
  error?: string | null
  onCreate?: (payload: BenchmarkCreate) => Promise<void>
} = {}) {
  return render(
    <MemoryRouter initialEntries={['/benchmarks']}>
      <BenchmarksView
        benchmarks={benchmarks}
        loading={loading}
        error={error}
        onCreate={onCreate}
      />
    </MemoryRouter>,
  )
}

async function fillDemoForm() {
  const user = userEvent.setup()
  await user.clear(screen.getByLabelText('名称'))
  await user.type(screen.getByLabelText('名称'), 'demo')
  await user.click(screen.getByRole('button', { name: /快速冒烟/ }))
  const seed = screen.getByLabelText('seed')
  await user.clear(seed)
  await user.type(seed, '42')
  await user.click(screen.getByRole('button', { name: '生成基准集' }))
  return user
}

async function submitDemoForm(
  onCreate: (payload: BenchmarkCreate) => Promise<void>,
) {
  renderView({ benchmarks: [summary], onCreate })
  return fillDemoForm()
}

async function findFormAlert() {
  const form = await screen.findByTestId('benchmark-form')
  return within(form).findByRole('alert')
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('BenchmarksView', () => {
  it('creates a 2x2 benchmark with all smoke bands and table solver', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn().mockResolvedValue(undefined)
    renderView({ onCreate })
    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), 'demo')
    await user.click(screen.getByRole('button', { name: /快速冒烟/ }))
    const seed = screen.getByLabelText('seed')
    await user.clear(seed)
    await user.type(seed, '42')
    await user.click(
      screen.getByRole('button', { name: '生成基准集' }),
    )
    expect(onCreate).toHaveBeenCalledWith({
      name: 'demo',
      cube: '2x2',
      bands: ['entry', 'basic', 'advanced', 'challenge'],
      per_band: 1,
      seed: 42,
      solver: 'table',
    })
  })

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
    expect(screen.getByLabelText('名称')).toHaveValue('2x2 自定义评测')
    expect(screen.getByTestId('benchmark-summary')).toHaveTextContent('入门 1–3 步')
    expect(screen.getByTestId('benchmark-summary')).toHaveTextContent('共 8 题')
  })

  it('preserves an invalid locked-name error across preset and cube changes', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    renderView({ onCreate })

    const name = screen.getByLabelText('名称')
    await user.clear(name)
    await user.type(name, 'a/b')
    await user.click(screen.getByRole('button', { name: '生成基准集' }))
    expect(await screen.findByText('名称不能包含 / # ?')).toBeVisible()
    expect(name).toHaveValue('a/b')
    expect(onCreate).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: /快速冒烟/ }))
    expect(name).toHaveValue('a/b')
    expect(screen.getByText('名称不能包含 / # ?')).toBeVisible()

    await user.selectOptions(screen.getByLabelText('尺寸'), '3x3')
    expect(name).toHaveValue('a/b')
    expect(screen.getByText('名称不能包含 / # ?')).toBeVisible()
  })

  it.each([
    [0, 0],
    [0.999999, 999999],
  ])('maps Math.random()=%s to seed %s and submits an integer', async (random, expectedSeed) => {
    vi.spyOn(Math, 'random').mockReturnValue(random)
    const onCreate = vi.fn().mockResolvedValue(undefined)
    renderView({ onCreate })

    expect(screen.getByLabelText('seed')).toHaveValue(expectedSeed)
    await userEvent.setup().click(screen.getByRole('button', { name: '生成基准集' }))
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ seed: expectedSeed }))
    const [[payload]] = onCreate.mock.calls
    expect(Number.isInteger(payload.seed)).toBe(true)
  })

  it('restores the standard preset from a customized form', async () => {
    const user = userEvent.setup()
    renderView()
    await user.clear(screen.getByLabelText('每档题数'))
    await user.type(screen.getByLabelText('每档题数'), '5')
    await user.click(screen.getByRole('checkbox', { name: '挑战 · 11 步以上' }))

    await user.click(screen.getByRole('button', { name: /标准评测/ }))
    expect(screen.getByRole('button', { name: /标准评测/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /自定义/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByLabelText('名称')).toHaveValue('2x2 标准评测')
    expect(screen.getByLabelText('每档题数')).toHaveValue(3)
    for (const name of [
      '入门 · 1–3 步',
      '基础 · 4–5 步',
      '进阶 · 6–10 步',
      '挑战 · 11 步以上',
    ]) {
      expect(screen.getByRole('checkbox', { name })).toBeChecked()
    }
    expect(screen.getByTestId('benchmark-summary').textContent).toBe(
      '2x2 · 标准评测 · 入门 1–3 步、基础 4–5 步、进阶 6–10 步、挑战 11 步以上 · 共 12 题',
    )

    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), 'still locked')
    await user.click(screen.getByRole('button', { name: /快速冒烟/ }))
    expect(screen.getByLabelText('每档题数')).toHaveValue(1)
    await user.click(screen.getByRole('button', { name: /标准评测/ }))
    expect(screen.getByLabelText('名称')).toHaveValue('still locked')
    expect(screen.getByLabelText('每档题数')).toHaveValue(3)
    for (const name of [
      '入门 · 1–3 步',
      '基础 · 4–5 步',
      '进阶 · 6–10 步',
      '挑战 · 11 步以上',
    ]) {
      expect(screen.getByRole('checkbox', { name })).toBeChecked()
    }
  })

  it.each([
    {
      path: 'name',
      edit: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.clear(screen.getByLabelText('名称'))
        await user.type(screen.getByLabelText('名称'), 'renamed')
      },
      assert: () => expect(screen.getByLabelText('名称')).toHaveValue('renamed'),
    },
    {
      path: 'cube',
      edit: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.selectOptions(screen.getByLabelText('尺寸'), '3x3')
      },
      assert: () => expect(screen.getByLabelText('尺寸')).toHaveValue('3x3'),
    },
    {
      path: 'ordinary band',
      edit: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(screen.getByRole('checkbox', { name: '基础 · 4–5 步' }))
      },
      assert: () => expect(screen.getByRole('checkbox', { name: '基础 · 4–5 步' })).not.toBeChecked(),
    },
    {
      path: 'per-band',
      edit: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.clear(screen.getByLabelText('每档题数'))
        await user.type(screen.getByLabelText('每档题数'), '2')
      },
      assert: () => expect(screen.getByLabelText('每档题数')).toHaveValue(2),
    },
    {
      path: 'seed',
      edit: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.clear(screen.getByLabelText('seed'))
        await user.type(screen.getByLabelText('seed'), '123')
      },
      assert: () => expect(screen.getByLabelText('seed')).toHaveValue(123),
    },
  ])('switches 快速冒烟 to custom after a $path edit', async ({ edit, assert }) => {
    const user = userEvent.setup()
    renderView()
    await user.click(screen.getByRole('button', { name: /快速冒烟/ }))

    await edit(user)
    expect(screen.getByRole('button', { name: /自定义/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /快速冒烟/ })).toHaveAttribute('aria-pressed', 'false')
    assert()
  })

  const bandMetadata = {
    '2x2': [
      '入门 · 1–3 步',
      '基础 · 4–5 步',
      '进阶 · 6–10 步',
      '挑战 · 11 步以上',
    ],
    '3x3': [
      '入门 · 1–10 步',
      '基础 · 11–13 步',
      '进阶 · 14–16 步',
      '挑战 · 17–20 步',
    ],
  } as const

  it.each([
    ['2x2', '入门 · 1–3 步', '入门 1–3 步'],
    ['2x2', '基础 · 4–5 步', '基础 4–5 步'],
    ['2x2', '进阶 · 6–10 步', '进阶 6–10 步'],
    ['2x2', '挑战 · 11 步以上', '挑战 11 步以上'],
    ['3x3', '入门 · 1–10 步', '入门 1–10 步'],
    ['3x3', '基础 · 11–13 步', '基础 11–13 步'],
    ['3x3', '进阶 · 14–16 步', '进阶 14–16 步'],
    ['3x3', '挑战 · 17–20 步', '挑战 17–20 步'],
  ] as const)('renders exact metadata and a single-band summary for %s %s', async (cube, selectedName, summaryText) => {
    const user = userEvent.setup()
    renderView()
    if (cube === '3x3') {
      await user.selectOptions(screen.getByLabelText('尺寸'), cube)
    }
    for (const name of bandMetadata[cube]) {
      if (name !== selectedName) {
        await user.click(screen.getByRole('checkbox', { name }))
      }
    }

    expect(screen.getByRole('checkbox', { name: selectedName })).toBeChecked()
    for (const name of bandMetadata[cube]) {
      if (name !== selectedName) {
        expect(screen.getByRole('checkbox', { name })).not.toBeChecked()
      }
    }
    expect(screen.getByTestId('benchmark-summary').textContent).toBe(
      `${cube} · 自定义评测 · ${summaryText} · 共 3 题`,
    )
  })

  it.each([
    [
      '2x2',
      '2x2 · 标准评测 · 入门 1–3 步、基础 4–5 步、进阶 6–10 步、挑战 11 步以上 · 共 12 题',
    ],
    [
      '3x3',
      '3x3 · 标准评测 · 入门 1–10 步、基础 11–13 步、进阶 14–16 步、挑战 17–20 步 · 共 12 题',
    ],
  ] as const)('renders the complete ordered standard summary for %s', async (cube, expected) => {
    const user = userEvent.setup()
    renderView()
    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), 'customized')
    if (cube === '3x3') {
      await user.selectOptions(screen.getByLabelText('尺寸'), cube)
    }
    await user.click(screen.getByRole('button', { name: /标准评测/ }))
    expect(screen.getByTestId('benchmark-summary').textContent).toBe(expected)
  })

  it('renders 未选档位 in the summary for an empty selection', async () => {
    const user = userEvent.setup()
    renderView()
    for (const name of bandMetadata['2x2']) {
      await user.click(screen.getByRole('checkbox', { name }))
    }
    expect(screen.getByTestId('benchmark-summary').textContent).toBe(
      '2x2 · 自定义评测 · 未选档位 · 共 0 题',
    )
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

  it('switches deep diagnosis to custom on a band edit and allows multi-band editing', async () => {
    const user = userEvent.setup()
    renderView()

    await user.click(screen.getByRole('button', { name: /单档深诊/ }))
    expect(screen.getByLabelText('每档题数')).toHaveValue(8)
    expect(screen.getAllByRole('checkbox', { name: /入门|基础|进阶|挑战/ }).filter(
      (checkbox) => (checkbox as HTMLInputElement).checked,
    )).toHaveLength(1)

    await user.click(screen.getByRole('checkbox', { name: /入门/ }))
    await user.click(screen.getByRole('checkbox', { name: /进阶/ }))
    expect(screen.getByRole('checkbox', { name: /进阶/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /入门/ })).not.toBeChecked()
    expect(screen.getByLabelText('每档题数')).toHaveValue(8)
    expect(screen.getByRole('button', { name: /单档深诊/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: /自定义/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('名称')).toHaveValue('2x2 自定义评测')
    expect(screen.getByTestId('benchmark-summary')).toHaveTextContent('自定义评测')
    expect(screen.getByTestId('benchmark-summary')).toHaveTextContent('共 8 题')

    await user.click(screen.getByRole('checkbox', { name: /挑战/ }))
    expect(screen.getByRole('checkbox', { name: /进阶/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /挑战/ })).toBeChecked()
    expect(screen.getByRole('button', { name: /自定义/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('benchmark-summary')).toHaveTextContent('共 16 题')
  })

  it('remembers a single custom band only when the deep preset is explicitly reapplied', async () => {
    const user = userEvent.setup()
    renderView()
    await user.click(screen.getByRole('button', { name: /单档深诊/ }))
    await user.click(screen.getByRole('checkbox', { name: /进阶/ }))
    await user.click(screen.getByRole('checkbox', { name: /入门/ }))
    expect(screen.getByRole('checkbox', { name: /进阶/ })).toBeChecked()
    expect(screen.getByRole('button', { name: /自定义/ })).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: /单档深诊/ }))
    expect(screen.getByRole('button', { name: /单档深诊/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('checkbox', { name: /进阶/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /入门/ })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /挑战/ })).not.toBeChecked()
    expect(screen.getByLabelText('名称')).toHaveValue('2x2 单档深诊')
    expect(screen.getByTestId('benchmark-summary')).toHaveTextContent('共 8 题')
  })

  it('preserves a manual name when editing a deep-diagnosis band', async () => {
    const user = userEvent.setup()
    renderView()
    await user.click(screen.getByRole('button', { name: /单档深诊/ }))
    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), '我的深诊')
    await user.click(screen.getByRole('checkbox', { name: /进阶/ }))

    expect(screen.getByLabelText('名称')).toHaveValue('我的深诊')
    expect(screen.getByRole('button', { name: /单档深诊/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: /自定义/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('checkbox', { name: /进阶/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /入门/ })).toBeChecked()
  })

  it('uses the 3x3 band ranges, near-optimal note, and rubik solver', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn().mockResolvedValue(undefined)
    renderView({ onCreate })
    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), 'big')
    await user.selectOptions(screen.getByLabelText('尺寸'), '3x3')
    expect(screen.getByRole('note')).toHaveTextContent('近优参照解')
    expect(screen.queryByText(/twophase/)).not.toBeInTheDocument()
    expect(screen.getByTestId('benchmark-summary')).toHaveTextContent('入门 1–10 步')
    expect(screen.getByTestId('benchmark-summary')).toHaveTextContent('挑战 17–20 步')
    const seed = screen.getByLabelText('seed')
    await user.clear(seed)
    await user.type(seed, '42')
    await user.click(screen.getByRole('button', { name: '生成基准集' }))
    expect(onCreate).toHaveBeenCalledWith({
      name: 'big',
      cube: '3x3',
      bands: ['entry', 'basic', 'advanced', 'challenge'],
      per_band: 3,
      seed: 42,
      solver: 'rubik',
    })
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
  })

  it('resets bands and auto-name when switching back to 2x2', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn().mockResolvedValue(undefined)
    renderView({ onCreate })
    await user.selectOptions(screen.getByLabelText('尺寸'), '3x3')
    await user.click(screen.getByRole('checkbox', { name: /挑战/ }))
    await user.selectOptions(screen.getByLabelText('尺寸'), '2x2')
    expect(screen.getByTestId('benchmark-summary')).toHaveTextContent('挑战 11 步以上')
    expect(screen.getByRole('checkbox', { name: /挑战/ })).toBeChecked()
    expect(screen.getByLabelText('名称')).toHaveValue('2x2 自定义评测')
    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), 'big')
    const seed = screen.getByLabelText('seed')
    await user.clear(seed)
    await user.type(seed, '42')
    await user.click(screen.getByRole('button', { name: '生成基准集' }))
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ cube: '2x2', bands: ['entry', 'basic', 'advanced', 'challenge'], solver: 'table' }),
    )
  })

  it('shows a conflict error from the parent', async () => {
    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, conflictDetail('demo-2x2-3')),
      )
    await submitDemoForm(onCreate)
    const alert = await findFormAlert()
    expect(alert).toHaveTextContent('已存在同 id 题集')
    expect(alert.textContent).not.toContain('benchmark already exists')
  })

  it('links to the existing benchmark from the 409 message', async () => {
    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, conflictDetail('demo-2x2-3')))
    await submitDemoForm(onCreate)
    const link = await screen.findByRole('link', { name: '查看已有题集' })
    expect(link).toHaveAttribute('href', '/benchmarks/demo-2x2-3')
  })

  it('encodes the existing benchmark id in the back link', async () => {
    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, conflictDetail('we#ird/1')))
    await submitDemoForm(onCreate)
    const link = await screen.findByRole('link', { name: '查看已有题集' })
    expect(link).toHaveAttribute('href', '/benchmarks/we%23ird%2F1')
  })

  it('keeps the conflict copy Chinese when the 409 detail is not JSON', async () => {
    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, 'already there'))
    await submitDemoForm(onCreate)
    const alert = await findFormAlert()
    expect(alert).toHaveTextContent('已存在同 id 题集')
    expect(alert.textContent).not.toContain('already there')
    expect(
      screen.queryByRole('link', { name: '查看已有题集' }),
    ).not.toBeInTheDocument()
  })

  it('refuses to generate without any band', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    renderView({ onCreate })
    for (const band of ['入门', '基础', '进阶', '挑战']) {
      await user.click(screen.getByRole('checkbox', { name: new RegExp(band) }))
    }
    await user.click(screen.getByRole('button', { name: '生成基准集' }))
    expect(await findFormAlert()).toHaveTextContent('至少选择一个难度档位')
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('提交时字段错误全显并聚焦（bands 聚焦到第一个 checkbox）', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    renderView({ onCreate })
    for (const band of ['入门', '基础', '进阶', '挑战']) {
      await user.click(screen.getByRole('checkbox', { name: new RegExp(band) }))
    }
    await user.clear(screen.getByLabelText('每档题数'))
    await user.click(screen.getByRole('button', { name: '生成基准集' }))
    expect(screen.getByText('至少选择一个难度档位')).toBeInTheDocument()
    expect(screen.getByText('每档题数必须是正整数')).toBeInTheDocument()
    expect(document.activeElement).toHaveAttribute('type', 'checkbox')
    expect(onCreate).not.toHaveBeenCalled()
  })

  it.each([
    {
      scenario: 'invalid name',
      edit: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.clear(screen.getByLabelText('名称'))
        await user.type(screen.getByLabelText('名称'), 'a/b')
      },
      expectedError: '名称不能包含 / # ?',
      expectedFocus: '名称',
    },
    {
      scenario: 'empty per-band',
      edit: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.clear(screen.getByLabelText('每档题数'))
      },
      expectedError: '每档题数必须是正整数',
      expectedFocus: '每档题数',
    },
    {
      scenario: 'empty seed',
      edit: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.clear(screen.getByLabelText('seed'))
      },
      expectedError: 'seed 必须是整数',
      expectedFocus: 'seed',
    },
  ])('focuses the field for $scenario', async ({ edit, expectedError, expectedFocus }) => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    renderView({ onCreate })
    await edit(user)
    fireEvent.submit(screen.getByTestId('benchmark-form'))

    expect(await screen.findByText(expectedError)).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByLabelText(expectedFocus))
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('focuses the name before per-band and seed when multiple fields are invalid', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    renderView({ onCreate })
    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), 'a/b')
    await user.clear(screen.getByLabelText('每档题数'))
    await user.clear(screen.getByLabelText('seed'))
    fireEvent.submit(screen.getByTestId('benchmark-form'))

    expect(await screen.findByText('名称不能包含 / # ?')).toBeInTheDocument()
    expect(screen.getByText('每档题数必须是正整数')).toBeInTheDocument()
    expect(screen.getByText('seed 必须是整数')).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByLabelText('名称'))
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('空列表渲染 EmptyState', () => {
    renderView({ benchmarks: [], error: null })
    expect(screen.getByText('还没有基准集')).toBeInTheDocument()
  })

  // required/min/step 挡得住留空与越界（jsdom 会拦下 submit 事件）；type=number
  // 输入无法解析的字符时 React 会还原原值（不会净化成空串），非法值用例统一先 clear 再断言字段错误。
  it.each([
    ['名称含斜杠', '名称', 'a/b', '名称不能包含 / # ?'],
    ['名称含井号', '名称', 'a#b', '名称不能包含 / # ?'],
    ['名称含问号', '名称', 'a?b', '名称不能包含 / # ?'],
    ['每档题数为空', '每档题数', '', '每档题数必须是正整数'],
    [
      '每档题数输入字母（React 还原原值）',
      '每档题数',
      'abc',
      '每档题数必须是正整数',
    ],
    ['seed 为空', 'seed', '', 'seed 必须是整数'],
    [
      'seed 输入字母（React 还原原值）',
      'seed',
      'abc',
      'seed 必须是整数',
    ],
  ])(
    'rejects %s before sending anything',
    async (_label, key, value, expected) => {
      const user = userEvent.setup()
      const onCreate = vi.fn()
      renderView({ onCreate })
      const field = screen.getByLabelText(key)
      await user.clear(field)
      if (value !== '') await user.type(field, value)
      await user.click(screen.getByRole('button', { name: '生成基准集' }))
      expect(await screen.findByText(expected)).toBeInTheDocument()
      expect(onCreate).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['每档题数为零', '每档题数', '0', '每档题数必须是正整数'],
    ['每档题数为负', '每档题数', '-1', '每档题数必须是正整数'],
    ['每档题数为小数', '每档题数', '1.5', '每档题数必须是正整数'],
    ['seed 为小数', 'seed', '1.5', 'seed 必须是整数'],
  ])('validates %s in the submit handler', (_label, key, value, expected) => {
    const onCreate = vi.fn()
    renderView({ onCreate })
    fireEvent.change(screen.getByLabelText(key), { target: { value } })
    fireEvent.submit(screen.getByTestId('benchmark-form'))
    expect(screen.getByText(expected)).toBeInTheDocument()
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('accepts a negative integer seed', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn().mockResolvedValue(undefined)
    renderView({ onCreate })
    const seed = screen.getByLabelText('seed')
    await user.clear(seed)
    await user.type(seed, '-7')
    await user.click(screen.getByRole('button', { name: '生成基准集' }))
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ seed: -7 }))
  })

  it('clears a field error when that field is edited', async () => {
    const user = userEvent.setup()
    renderView()
    await user.clear(screen.getByLabelText('每档题数'))
    await user.click(screen.getByRole('button', { name: '生成基准集' }))
    expect(screen.getByText('每档题数必须是正整数')).toBeInTheDocument()
    await user.type(screen.getByLabelText('每档题数'), '2')
    expect(screen.queryByText('每档题数必须是正整数')).not.toBeInTheDocument()
  })

  it.each([
    {
      field: '名称',
      invalidValue: 'a/b',
      replacement: 'valid',
      error: '名称不能包含 / # ?',
    },
    {
      field: 'seed',
      invalidValue: '',
      replacement: '42',
      error: 'seed 必须是整数',
    },
  ])('clears the $field error when that field is edited', async ({ field, invalidValue, replacement, error }) => {
    const user = userEvent.setup()
    renderView()
    const input = screen.getByLabelText(field)
    await user.clear(input)
    if (invalidValue !== '') await user.type(input, invalidValue)
    fireEvent.submit(screen.getByTestId('benchmark-form'))
    expect(await screen.findByText(error)).toBeInTheDocument()

    await user.clear(input)
    await user.type(input, replacement)
    expect(screen.queryByText(error)).not.toBeInTheDocument()
    expect(input).toHaveValue(field === 'seed' ? 42 : replacement)
  })

  it('clears the bands error when a band is selected', async () => {
    const user = userEvent.setup()
    renderView()
    for (const name of [
      '入门 · 1–3 步',
      '基础 · 4–5 步',
      '进阶 · 6–10 步',
      '挑战 · 11 步以上',
    ]) {
      await user.click(screen.getByRole('checkbox', { name }))
    }
    fireEvent.submit(screen.getByTestId('benchmark-form'))
    expect(await screen.findByText('至少选择一个难度档位')).toBeInTheDocument()

    await user.click(screen.getByRole('checkbox', { name: '基础 · 4–5 步' }))
    expect(screen.queryByText('至少选择一个难度档位')).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: '基础 · 4–5 步' })).toBeChecked()
  })

  it('keeps every input after creation fails', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn().mockRejectedValue(new ApiError(409, conflictDetail('demo-2x2-3')))
    renderView({ onCreate })
    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), 'demo')
    await user.click(screen.getByRole('button', { name: /单档深诊/ }))
    await user.click(screen.getByRole('checkbox', { name: /挑战/ }))
    const seed = screen.getByLabelText('seed')
    await user.clear(seed)
    await user.type(seed, '123')
    await user.click(screen.getByRole('button', { name: '生成基准集' }))
    await findFormAlert()
    expect(screen.getByLabelText('名称')).toHaveValue('demo')
    expect(screen.getByLabelText('每档题数')).toHaveValue(8)
    expect(screen.getByRole('checkbox', { name: /挑战/ })).toBeChecked()
    expect(screen.getByLabelText('seed')).toHaveValue(123)
  })

  it('lists each benchmark with an id-safe detail link', () => {
    renderView({
      benchmarks: [summary, { ...summary, id: 'odd#2x2-7', name: 'odd' }],
    })
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('demo-2x2-3')
    expect(rows[0]).toHaveTextContent('1 题')
    expect(rows[0]).toHaveTextContent('abcdef12')
    expect(rows[0]).not.toHaveTextContent('abcdef123456')
    expect(
      // MemoryRouter 下 Link 仍渲染出真实 href，且 id 已编码
      screen.getAllByRole('link', { name: '查看详情' }).map((link) =>
        link.getAttribute('href'),
      ),
    ).toEqual(['/benchmarks/demo-2x2-3', '/benchmarks/odd%232x2-7'])
  })

  it('shows the frozen time in the list row subtitle', () => {
    renderView({ benchmarks: [summary] })
    expect(screen.getByText(/冻结/)).toHaveTextContent('2026')
  })

  it('shows the list loading state while keeping creation available', () => {
    renderView({ loading: true })
    expect(screen.getByTestId('benchmark-form')).toBeInTheDocument()
    expect(screen.queryByText('还没有基准集')).not.toBeInTheDocument()
    expect(screen.queryByText('demo-2x2-3')).not.toBeInTheDocument()
  })

  it('opens the detail page through the router instead of a full reload', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/benchmarks']}>
        <Routes>
          <Route
            path="/benchmarks"
            element={
              <BenchmarksView
                benchmarks={[{ ...summary, id: 'odd#2x2-7' }]}
                loading={false}
                error={null}
                onCreate={vi.fn()}
              />
            }
          />
          <Route path="/benchmarks/:id" element={<PathProbe />} />
        </Routes>
      </MemoryRouter>,
    )
    await user.click(screen.getByRole('link', { name: '查看详情' }))
    expect(await screen.findByTestId('landed-at')).toHaveTextContent(
      '/benchmarks/odd%232x2-7',
    )
  })

  it('opens the existing benchmark through the router from the 409 message', async () => {
    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, conflictDetail('odd#2x2-7')))
    render(
      <MemoryRouter initialEntries={['/benchmarks']}>
        <Routes>
          <Route
            path="/benchmarks"
            element={
              <BenchmarksView
                benchmarks={[]}
                loading={false}
                error={null}
                onCreate={onCreate}
              />
            }
          />
          <Route path="/benchmarks/:id" element={<PathProbe />} />
        </Routes>
      </MemoryRouter>,
    )
    const user = userEvent.setup()
    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), 'odd')
    await user.click(screen.getByRole('button', { name: /快速冒烟/ }))
    await user.click(screen.getByRole('button', { name: '生成基准集' }))
    await user.click(
      await screen.findByRole('link', { name: '查看已有题集' }),
    )
    expect(await screen.findByTestId('landed-at')).toHaveTextContent(
      '/benchmarks/odd%232x2-7',
    )
  })

  it('shows the empty state when the list loaded', () => {
    renderView()
    expect(screen.getByText(/还没有基准集/)).toBeInTheDocument()
  })

  it('announces a list load failure and hides the empty state', () => {
    renderView({ error: '网络错误：无法访问后端，请确认服务已启动' })
    expect(screen.getByRole('alert')).toHaveTextContent('无法访问后端')
    expect(screen.queryByText(/还没有基准集/)).not.toBeInTheDocument()
  })

  it('keeps the form error and the list banner announced separately', async () => {
    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, conflictDetail('demo-2x2-3')))
    renderView({
      benchmarks: [summary],
      error: '后端返回错误（HTTP 500）：boom',
      onCreate,
    })
    await fillDemoForm()
    await screen.findByRole('link', { name: '查看已有题集' })
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    expect(
      within(screen.getByTestId('benchmark-form')).getByRole('alert'),
    ).toHaveTextContent('已存在同 id 题集')
    expect(
      alerts.find((node) => node.textContent.includes('HTTP 500')),
    ).toBeTruthy()
  })
})

describe('BenchmarksPage', () => // 容器是唯一走 navigate 的成功路径；id 里的 # 若漏编码会被当成 hash 截断
it('navigates to the encoded detail path after a create', async () => {
  const user = userEvent.setup()
  const fetchMock = vi.fn(
    async (_input: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? {
            ok: true,
            status: 201,
            statusText: 'Created',
            json: async () => ({ ...detail, id: 'odd#2x2-7' }),
          }
        : {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => [],
          },
  )
  vi.stubGlobal('fetch', fetchMock)
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/benchmarks']}>
          <Routes>
            <Route path="/benchmarks" element={<BenchmarksPage />} />
            <Route path="/benchmarks/:id" element={<PathProbe />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
  await user.clear(screen.getByLabelText('名称'))
  await user.type(screen.getByLabelText('名称'), 'odd')
  await user.click(screen.getByRole('button', { name: /快速冒烟/ }))
  const seed = screen.getByLabelText('seed')
  await user.clear(seed)
  await user.type(seed, '42')
  await user.click(screen.getByRole('button', { name: '生成基准集' }))
  expect(await screen.findByTestId('landed-at')).toHaveTextContent(
    '/benchmarks/odd%232x2-7',
  )
  expect(fetchMock).toHaveBeenCalledWith(
    '/api/benchmarks',
    expect.objectContaining({ method: 'POST' }),
  )
  const createCall = fetchMock.mock.calls.find(([, init]) =>
    (init as RequestInit | undefined)?.method === 'POST',
  )
  expect(createCall).toBeDefined()
  expect(JSON.parse((createCall![1] as RequestInit).body as string)).toEqual({
    name: 'odd',
    cube: '2x2',
    bands: ['entry', 'basic', 'advanced', 'challenge'],
    per_band: 1,
    seed: 42,
    solver: 'table',
  })
}))

describe('BenchmarksPage toast', () => {
  function renderPage() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    return render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/benchmarks']}>
            <Routes>
              <Route path="/benchmarks" element={<BenchmarksPage />} />
              <Route path="/benchmarks/:id" element={<PathProbe />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // 非 409 提交失败改走页面层 toast（409 冲突仍保留行内 role="alert"）。
  // 与 conflict 行内 alert 区分：用 getAllByRole + textContent 匹配。
  it('后端 400 经 toastError 出中文转译 + detail 的错误 toast', async () => {
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? {
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            json: async () => ({ detail: 'per_band must be positive' }),
          }
        : {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => [],
          },
    )
    vi.stubGlobal('fetch', fetchMock)
    renderPage()
    await fillDemoForm()
    const alerts = await screen.findAllByRole('alert')
    const toast = alerts.find((node) =>
      node.textContent.includes('per_band must be positive'),
    )
    expect(toast).toBeDefined()
    expect(toast).toHaveTextContent('请求不合法（HTTP 400）')
  })

  it('后端不可达经 toastError 出中文错误 toast，不吐原始 message', async () => {
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        throw new Error('benchmark already exists')
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => [],
      }
    })
    vi.stubGlobal('fetch', fetchMock)
    renderPage()
    await fillDemoForm()
    const alerts = await screen.findAllByRole('alert')
    const toast = alerts.find((node) =>
      node.textContent.includes('网络错误：无法访问后端'),
    )
    expect(toast).toBeDefined()
    expect(toast?.textContent).not.toContain('benchmark already exists')
  })

  // spec 决策 ③：409 冲突保留行内展示，页面层 catch 不得再弹 toastError。
  it('后端 409 冲突不出 toast，行内冲突提示与回链仍在', async () => {
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? {
            ok: false,
            status: 409,
            statusText: 'Conflict',
            json: async () => ({ detail: conflictDetail('demo-2x2-3') }),
          }
        : {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => [],
          },
    )
    vi.stubGlobal('fetch', fetchMock)
    renderPage()
    await fillDemoForm()
    const form = await screen.findByTestId('benchmark-form')
    const alert = await within(form).findByRole('alert')
    expect(alert).toHaveTextContent('已存在同 id 题集：demo-2x2-3')
    expect(alert.textContent).not.toContain('benchmark already exists')
    expect(
      screen.getByRole('link', { name: '查看已有题集' }),
    ).toHaveAttribute('href', '/benchmarks/demo-2x2-3')
    expect(screen.queryByTestId('toast')).toBeNull()
  })
})

describe('BenchmarkDetailView', () => {
  it('renders task rows', () => {
    render(
      <MemoryRouter>
        <BenchmarkDetailView benchmark={detail} />
      </MemoryRouter>,
    )
    expect(screen.getByTestId('benchmark-task-row')).toHaveTextContent(
      '2x2-1-1',
    )
    expect(screen.getByText('exact')).toBeInTheDocument()
  })

  it('shows the frozen time in the detail subtitle', () => {
    render(
      <MemoryRouter>
        <BenchmarkDetailView benchmark={detail} />
      </MemoryRouter>,
    )
    expect(screen.getByText(/冻结/)).toHaveTextContent('2026')
  })

  it('links back and to a new run with the encoded benchmark id', () => {
    render(
      <MemoryRouter>
        <BenchmarkDetailView benchmark={{ ...detail, id: 'odd#2x2/7' }} />
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: '返回列表' })).toHaveAttribute(
      'href',
      '/benchmarks',
    )
    expect(
      screen.getByRole('link', { name: '用此题集新建 run' }),
    ).toHaveAttribute('href', '/runs/new?benchmark=odd%232x2%2F7')
  })
})

describe('BenchmarkDetailPage', () => {
  it('maps a load failure through describeError instead of the raw message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        json: async () => ({ detail: 'benchmark not found' }),
      }),
    )
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/benchmarks/missing']}>
          <Routes>
            <Route path="/benchmarks/:id" element={<BenchmarkDetailPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('未找到该记录（HTTP 404）')
    expect(alert).not.toHaveTextContent(/^benchmark not found$/)
  })
})
