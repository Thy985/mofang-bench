import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { useState } from 'react'
import { ApiError, api } from '../api/client'
import { describeError } from '../lib/errors'
import { qk, useBenchmarks } from '../api/queries'
import type {
  BenchmarkCreate,
  BenchmarkDetail,
  BenchmarkSummary,
  BandId,
  CubeKind,
} from '../api/types'
import { formatDate, shortId } from '../lib/format'
import { readInteger, readPositiveInt } from '../lib/validate'
import { Alert } from '../ui/Alert'
import { Button } from '../ui/Button'
import { EmptyState } from '../ui/EmptyState'
import { Input } from '../ui/Input'
import { PageHeader } from '../ui/PageHeader'
import { PageSkeleton } from '../ui/PageSkeleton'
import { Select } from '../ui/Select'
import { useToast } from '../ui/Toast'
import { toastError } from '../ui/toastError'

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

function initialState(): FormState {
  return {
    preset: 'standard',
    name: autoName('2x2', 'standard'),
    nameEdited: false,
    cube: '2x2',
    bands: [...BAND_ORDER],
    perBand: '3',
    seed: randomSeed(),
  }
}

function presetConfig(
  preset: Exclude<PresetId, 'custom'>,
  _cube: CubeKind,
): { bands: BandId[]; perBand: string } {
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

// 基准集 id 由 name 拼成并被当作 URL 路径段用，后端对这三个字符回 400
const FORBIDDEN_NAME_CHARS = ['/', '#', '?'] as const

const FIELD_IDS: Record<string, string> = {
  name: 'benchmark-name',
  bands: 'benchmark-bands',
  per_band: 'benchmark-per-band',
  seed: 'benchmark-seed',
}
const FIELD_ORDER = ['name', 'bands', 'per_band', 'seed']

function focusFirstError(errors: Record<string, string>) {
  const key = FIELD_ORDER.find((k) => errors[k])
  if (!key) return
  if (key === 'bands') {
    const box = document.querySelector(
      '#benchmark-bands input[type=checkbox]',
    )
    if (box) {
      ;(box as HTMLElement).focus()
      box.scrollIntoView({ block: 'center', behavior: 'smooth' })
      return
    }
  }
  const el = document.getElementById(FIELD_IDS[key])
  if (!el) return
  el.focus()
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

// 409 的 detail 是 JSON 字符串 {"message":"benchmark already exists","id":"..."}：
// 界面按 spec 固定中文文案，只从 detail 取 id 做回链，不吐英文 message。
function readConflict(err: unknown): { id: string | null } | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null
  try {
    const parsed: unknown = JSON.parse(err.detail)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const id = (parsed as { id?: unknown }).id
      if (typeof id === 'string' && id !== '') return { id }
    }
  } catch {
    // 非 JSON 的 409 detail 只剩文案，不给回链
  }
  return { id: null }
}

export interface BenchmarksViewProps {
  benchmarks: BenchmarkSummary[]
  loading: boolean
  error: string | null
  onCreate: (payload: BenchmarkCreate) => Promise<void>
}

export function BenchmarksView({
  benchmarks,
  loading,
  error,
  onCreate,
}: BenchmarksViewProps) {
  const [form, setForm] = useState<FormState>(initialState)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [conflictId, setConflictId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  function clearFieldErrors(...keys: string[]) {
    setFieldErrors((current) => {
      const next = { ...current }
      for (const key of keys) delete next[key]
      return next
    })
  }

  function choosePreset(preset: Exclude<PresetId, 'custom'>) {
    setForm((current) => {
      const config = presetConfig(preset, current.cube)
      return {
        ...current,
        preset,
        bands: preset === 'deep' && current.bands.length === 1
          ? current.bands
          : config.bands,
        perBand: config.perBand,
        name: current.nameEdited ? current.name : autoName(current.cube, preset),
      }
    })
    if (!form.nameEdited) clearFieldErrors('name')
    clearFieldErrors('bands', 'per_band')
  }

  function markCustom() {
    setForm((current) => ({
      ...current,
      preset: 'custom',
      name: current.nameEdited ? current.name : autoName(current.cube, 'custom'),
    }))
  }

  function updateName(value: string) {
    setForm((current) => ({
      ...current,
      preset: 'custom',
      name: value,
      nameEdited: true,
    }))
    clearFieldErrors('name')
  }

  function changeCube(cube: CubeKind) {
    setForm((current) => ({
      ...current,
      cube,
      preset: 'custom',
      bands: [...BAND_ORDER],
      name: current.nameEdited ? current.name : autoName(cube, 'custom'),
    }))
    if (!form.nameEdited) clearFieldErrors('name')
    clearFieldErrors('bands')
  }

  function toggleBand(band: BandId) {
    setForm((current) => {
      return {
        ...current,
        preset: 'custom',
        name: current.nameEdited ? current.name : autoName(current.cube, 'custom'),
        bands: current.bands.includes(band)
          ? current.bands.filter((item) => item !== band)
          : BAND_ORDER.filter((item) => item === band || current.bands.includes(item)),
      }
    })
    clearFieldErrors('bands')
  }

  function updateNumber(key: 'perBand' | 'seed', value: string) {
    setForm((current) => ({
      ...current,
      preset: 'custom',
      name: current.nameEdited ? current.name : autoName(current.cube, 'custom'),
      [key]: value,
    }))
    clearFieldErrors(key === 'perBand' ? 'per_band' : 'seed')
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (submitting) return
    setConflictId(null)
    const errors: Record<string, string> = {}
    if (FORBIDDEN_NAME_CHARS.some((char) => form.name.includes(char))) {
      errors.name = '名称不能包含 / # ?'
    }
    if (form.bands.length === 0) {
      errors.bands = '至少选择一个难度档位'
    }
    const perBand = readPositiveInt(form.perBand)
    if (perBand === null) {
      errors.per_band = '每档题数必须是正整数'
    }
    const seed = readInteger(form.seed)
    if (seed === null) {
      errors.seed = 'seed 必须是整数'
    }
    setFieldErrors(errors)
    if (
      Object.keys(errors).length > 0 ||
      perBand === null ||
      seed === null
    ) {
      focusFirstError(errors)
      return
    }
    setSubmitting(true)
    try {
      await onCreate({
        name: form.name,
        cube: form.cube,
        bands: form.bands,
        per_band: perBand,
        seed,
        solver: form.cube === '2x2' ? 'table' : 'rubik',
      })
      setForm(initialState())
      setFieldErrors({})
    } catch (err) {
      const conflict = readConflict(err)
      if (conflict) {
        // id 为 null（非 JSON 409）时用空串占位，区分「无冲突」与「冲突无回链 id」
        setConflictId(conflict.id ?? '')
      }
      // 非 409 失败走页面层 toast（决策 ①）
    } finally {
      setSubmitting(false)
    }
  }

  const presetLabel = {
    smoke: '快速冒烟', standard: '标准评测',
    deep: '单档深诊', custom: '自定义评测',
  }[form.preset]
  const bandSummary = form.bands
    .map((band) => `${BANDS[form.cube][band].label} ${BANDS[form.cube][band].range}`)
    .join('、')

  return (
    <div className="space-y-6">
      <PageHeader eyebrow="题集" title="Benchmarks" />
      {error && <Alert tone="danger">{error}</Alert>}
      <form
        onSubmit={handleSubmit}
        data-testid="benchmark-form"
        className="clip-slant-r"
      >
        <div className="grid gap-4 md:grid-cols-[220px_1fr]">
          <nav aria-label="题集预设" className="grid content-start gap-2">
            {([
              ['smoke', '快速冒烟', '四档各 1 题'],
              ['standard', '标准评测', '四档各 3 题'],
              ['deep', '单档深诊', '单档 8 题'],
              ['custom', '自定义', '自由组合'],
            ] as const).map(([id, label, hint]) => (
              <Button
                key={id}
                type="button"
                variant="secondary"
                aria-pressed={form.preset === id}
                className={`h-auto flex-col items-start gap-1 py-2 ${
                  form.preset === id ? 'border-accent text-accent' : ''
                }`}
                onClick={() => id === 'custom' ? markCustom() : choosePreset(id)}
              >
                <b>{label}</b><span className="text-xs text-text-dim">{hint}</span>
              </Button>
            ))}
          </nav>

          <section className="grid gap-4 rounded border border-line bg-surface p-4">
            <p data-testid="benchmark-summary" className="text-sm text-text-dim">
              {form.cube} · {presetLabel} · {bandSummary || '未选档位'} · 共 {form.bands.length * (Number(form.perBand) || 0)} 题
            </p>
            <Input
              label="名称"
              id="benchmark-name"
              value={form.name}
              onChange={(event) => updateName(event.target.value)}
              error={fieldErrors.name}
              required
            />
            <Select
              label="尺寸"
              value={form.cube}
              onChange={(event) => changeCube(event.target.value as CubeKind)}
            >
              <option value="2x2">2x2</option>
              <option value="3x3">3x3</option>
            </Select>
            <fieldset id="benchmark-bands" className="grid gap-2 text-sm">
              <legend>难度档位（按参照解长度）</legend>
              {BAND_ORDER.map((band) => (
                <label key={band} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.bands.includes(band)}
                    onChange={() => toggleBand(band)}
                  />
                  {BANDS[form.cube][band].label} · {BANDS[form.cube][band].range}
                </label>
              ))}
              {fieldErrors.bands && (
                <p role="alert" className="text-xs text-danger">
                  {fieldErrors.bands}
                </p>
              )}
            </fieldset>
            <Input
              label="每档题数"
              id="benchmark-per-band"
              type="number"
              min={1}
              value={form.perBand}
              onChange={(event) => updateNumber('perBand', event.target.value)}
              error={fieldErrors.per_band}
            />
            <Input
              label="seed"
              id="benchmark-seed"
              type="number"
              value={form.seed}
              onChange={(event) => updateNumber('seed', event.target.value)}
              error={fieldErrors.seed}
            />
            {form.cube === '3x3' && (
              <p role="note" className="text-xs text-text-dim">
                3x3 使用近优参照解，首次生成需要已构建求解表，可能较慢。
              </p>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="primary" type="submit" loading={submitting}>
                {submitting ? '生成中…' : '生成基准集'}
              </Button>
              {conflictId !== null && (
                <p role="alert" className="text-sm text-danger">
                  {conflictId ? `已存在同 id 题集：${conflictId}` : '已存在同 id 题集'}
                  {conflictId && (
                    <Link
                      className="ml-2 text-accent underline"
                      to={`/benchmarks/${encodeURIComponent(conflictId)}`}
                    >
                      查看已有题集
                    </Link>
                  )}
                </p>
              )}
            </div>
          </section>
        </div>
      </form>

      {loading ? (
        <PageSkeleton variant="table" rows={4} />
      ) : benchmarks.length === 0 ? (
        // 加载失败时只留错误横幅，不再叠一句“还没有基准集”的引导文案
        error ? null : (
          <EmptyState
            title="还没有基准集"
            hint="用上方表单生成第一份题集。"
          />
        )
      ) : (
        <ul className="space-y-2">
          {benchmarks.map((benchmark) => (
            <li
              key={benchmark.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded border border-line bg-surface p-4 text-sm"
            >
              <div>
                <div className="font-medium">{benchmark.name}</div>
                <div className="text-text-dim">
                  {benchmark.id} · {benchmark.cube} ·{' '}
                  {benchmark.task_count} 题 · hash {shortId(benchmark.content_hash)} ·
                  冻结 {formatDate(benchmark.frozen_at)}
                </div>
              </div>
              <Link
                className="text-accent"
                to={`/benchmarks/${encodeURIComponent(benchmark.id)}`}
              >
                查看详情
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export default function BenchmarksPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const toast = useToast()
  const benchmarks = useBenchmarks()
  const create = useMutation({
    mutationFn: api.benchmarks.create,
    onSuccess: (benchmark: BenchmarkDetail) => {
      void queryClient.invalidateQueries({ queryKey: qk.benchmarks })
      navigate(`/benchmarks/${encodeURIComponent(benchmark.id)}`)
    },
  })

  return (
    <BenchmarksView
      benchmarks={benchmarks.data ?? []}
      loading={benchmarks.isPending}
      error={benchmarks.error ? describeError(benchmarks.error) : null}
      onCreate={async (payload) => {
        try {
          await create.mutateAsync(payload)
          toast.success('题集已生成')
        } catch (err) {
          // spec 决策 ③：409 冲突由 View 行内展示（readConflict 已处理），
          // 不进 toast，避免英文原始 message 上屏
          if (readConflict(err)) throw err
          toastError(toast, err)
          throw err
        }
      }}
    />
  )
}
