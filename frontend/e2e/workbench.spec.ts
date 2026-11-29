import { expect, test } from '@playwright/test'

test('standard preset creates twelve tasks across four bands', async ({
  page,
}) => {
  await page.goto('/benchmarks')
  await page.getByRole('button', { name: /标准评测/ }).click()
  await expect(page.getByLabel('名称')).toHaveValue('2x2 标准评测')
  await page.getByLabel('名称').fill('e2e-standard')
  await page.getByLabel('seed').fill('104')
  await page.getByRole('button', { name: '生成基准集' }).click()
  await expect(page).toHaveURL(/\/benchmarks\/e2e-standard-2x2-104-/, {
    timeout: 15_000,
  })
  await expect(page.getByTestId('benchmark-task-row')).toHaveCount(12)

  const benchmarkId = decodeURIComponent(
    new URL(page.url()).pathname.split('/').at(-1) ?? '',
  )
  const benchmark = await page.evaluate(async (id) => {
    const response = await fetch(`/api/benchmarks/${encodeURIComponent(id)}`)
    if (!response.ok) throw new Error(`benchmark detail HTTP ${response.status}`)
    return response.json() as Promise<{ tasks: Array<{ bin: string }> }>
  }, benchmarkId)
  const counts = benchmark.tasks.reduce<Record<string, number>>((acc, task) => {
    acc[task.bin] = (acc[task.bin] ?? 0) + 1
    return acc
  }, {})
  expect(Object.keys(counts)).toHaveLength(4)
  expect(Object.values(counts)).toEqual([3, 3, 3, 3])
})

test('provider → benchmark → live run → result → replay', async ({
  page,
}) => {
  await page.goto('/providers')
  await page.getByLabel('名称').fill('mock')
  await page.getByLabel('模型').fill('mock-model')
  await page
    .getByLabel('base_url')
    .fill('http://127.0.0.1:20129/v1')
  await page
    .getByLabel('API key（可选，保存后不回显）')
    .fill('test')
  await page.getByRole('button', { name: '保存 provider' }).click()
  await expect(page.getByTestId('toast')).toHaveText('Provider 已创建')
  await expect(page.getByTestId('provider-card')).toContainText('mock')
  await expect(page.getByTestId('key-configured')).toContainText(
    'key 已保存',
  )
  await page.getByRole('button', { name: '探测' }).click()
  await expect(page.getByText('支持 tool calling')).toBeVisible()

  await page.goto('/benchmarks')
  await page.getByRole('button', { name: /快速冒烟/ }).click()
  await expect(page.getByLabel('名称')).toHaveValue('2x2 快速冒烟')
  await page.getByLabel('名称').fill('e2e')
  await page.getByLabel('seed').fill('104')
  await page.getByRole('button', { name: '生成基准集' }).click()
  // 首次生成含 solver 建表（冷启动实测 ~4.6s），5s 阈值会临界 flake；放宽到 15s。
  await expect(page).toHaveURL(/\/benchmarks\/e2e-2x2-104-/, {
    timeout: 15_000,
  })
  await expect(page.getByTestId('benchmark-task-row')).toHaveCount(4)

  await page
    .getByRole('link', { name: '用此题集新建 run' })
    .click()
  await expect(page).toHaveURL(
    /\/runs\/new\?benchmark=e2e-2x2-104-/,
  )
  const benchmarkId = decodeURIComponent(
    new URL(page.url()).searchParams.get('benchmark') ?? '',
  )
  expect(benchmarkId).toMatch(/^e2e-2x2-104-/)

  const benchmark = await page.evaluate(async (id) => {
    const response = await fetch(`/api/benchmarks/${encodeURIComponent(id)}`)
    if (!response.ok) {
      throw new Error(`benchmark detail HTTP ${response.status}`)
    }
    return response.json() as Promise<{
      tasks: Array<{ id: string; scramble: string[] }>
    }>
  }, benchmarkId)
  const target = benchmark.tasks.find(
    (task) => task.scramble.length === 1 && task.scramble[0] === "R'",
  )
  if (!target) {
    throw new Error('seed 104 must generate the deterministic R-prime task')
  }
  expect(benchmark.tasks[0]?.id).toBe(target.id)
  await expect(
    page.getByTestId('newrun-tasks').getByRole('checkbox', { checked: true }),
  ).toHaveCount(4)
  await page.getByLabel('max_moves').fill('8')
  await expect(page.getByLabel('max_moves')).toHaveValue('8')
  await page.getByLabel('max_tool_calls').fill('8')
  await expect(page.getByLabel('max_tool_calls')).toHaveValue('8')
  await page.getByLabel('max_seconds').fill('30')
  await expect(page.getByLabel('max_seconds')).toHaveValue('30')
  await page.getByLabel('turn_timeout').fill('10')
  await expect(page.getByLabel('turn_timeout')).toHaveValue('10')

  const configuredBudget = {
    max_moves: 8,
    max_tool_calls: 8,
    max_tokens: 300_000,
    max_seconds: 30,
    turn_timeout: 10,
  }
  const createRunRequest = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/runs',
  )
  await page.getByRole('button', { name: '启动 run' }).click()
  expect((await createRunRequest).postDataJSON().budget).toEqual(
    configuredBudget,
  )
  await expect(page).toHaveURL(/\/runs\/[0-9a-f]+$/)
  const runId = new URL(page.url()).pathname.split('/').at(-1) ?? ''
  expect(runId).toMatch(/^[0-9a-f]+$/)
  const runDetail = await page.evaluate(async (id) => {
    const response = await fetch(`/api/runs/${encodeURIComponent(id)}`)
    if (!response.ok) {
      throw new Error(`run detail HTTP ${response.status}`)
    }
    return response.json() as Promise<{
      run: { id: string; budget: Record<string, number | null> }
    }>
  }, runId)
  expect(runDetail.run.id).toBe(runId)
  expect(runDetail.run.budget).toEqual({ ...configuredBudget, max_usd: null })
  await expect(page.getByTestId('cube-canvas')).toBeVisible()
  await expect(page.getByTestId('thinking-panel')).toBeVisible({
    timeout: 15_000,
  })
  await expect(page.getByTestId('log-thinking').first()).toBeVisible()

  // thinking 跟随滚动：仅在面板实际溢出且仍在流式时断言（条件断言防 flake）
  // 面板现跨 turn 常驻（spec §1），空态时 pre 不渲染，须先确认 pre 存在
  const thinkPanel = page.getByTestId('thinking-panel')
  const thinkPre = thinkPanel.locator('pre')
  if (
    (await thinkPre.count()) > 0 &&
    (await thinkPanel.isVisible()) &&
    (await thinkPre.evaluate(
      (el) => el.scrollHeight > el.clientHeight,
    ))
  ) {
    await thinkPre.evaluate((el) => {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    })
    const follow = page.getByTestId('thinking-follow')
    await expect(follow).toBeVisible()
    await follow.click()
    await expect
      .poll(() =>
        thinkPre.evaluate((el) => el.scrollTop + el.clientHeight),
      )
      .toBeGreaterThanOrEqual(
        await thinkPre.evaluate((el) => el.scrollHeight - 8),
      )
  }

  await expect(page.getByTestId('run-status')).toContainText('已完成', {
    timeout: 60_000,
  })
  await expect(page.getByTestId('run-result')).toContainText('已解出1 / 4')
  await expect(page.getByTestId('run-result')).toContainText('部分结果否')

  const report = await page.evaluate(async (id) => {
    const response = await fetch(`/api/runs/${encodeURIComponent(id)}/report`)
    if (!response.ok) {
      throw new Error(`run report HTTP ${response.status}`)
    }
    return response.json() as Promise<{
      run_id: string
      partial: boolean
      attribution: {
        env: number
        model: number
        codes: Record<string, number>
      }
      episodes: Array<{ status: string; moves_used: number }>
    }>
  }, runId)
  expect(report.run_id).toBe(runId)
  expect(report.partial).toBe(false)
  expect(report.episodes).toHaveLength(4)
  expect(report.episodes.map((episode) => episode.status)).toEqual([
    'solved',
    'budget_exceeded',
    'budget_exceeded',
    'budget_exceeded',
  ])
  for (const episode of report.episodes.filter(
    (item) => item.status === 'budget_exceeded',
  )) {
    expect(episode.moves_used).toBe(8)
  }
  expect(report.attribution).toMatchObject({
    env: 0,
    model: 3,
    codes: { budget_exceeded: 3 },
  })

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-csv').click(),
  ])
  expect(download.suggestedFilename()).toContain('.csv')

  // —— Runs 信息密度：筛选 / 无匹配 / 清除 ——
  // 记录 run 详情 URL，筛选断言后回到该页继续回放流程。
  // 状态下拉选项来自现有 runs（唯一 run 为 finished），故先选真实选项验证
  // 筛选，再经 URL 预置不存在的状态制造无匹配空态。
  const runDetailUrl = page.url()
  await page.goto('/runs')
  await expect(page.getByTestId('run-row')).toHaveCount(1)
  await page.getByLabel('状态筛选').selectOption('finished')
  await expect(page.getByTestId('run-row')).toHaveCount(1)
  await page.goto('/runs?status=queued')
  await expect(page.getByTestId('runs-no-match')).toBeVisible()
  await page
    .getByTestId('runs-no-match')
    .getByRole('button', { name: '清除筛选' })
    .click()
  await expect(page.getByTestId('run-row')).toHaveCount(1)

  await page.goto(runDetailUrl)
  await expect(page.getByTestId('run-result')).toBeVisible()
  await page.getByTestId('episode-replay-link').first().click()
  await expect(page.getByTestId('cube-canvas')).toBeVisible()
  // scramble 是 R'，mock 固定回 R'：R' 的四次方为单位元，要 3 步才解出，
  // 因此重放里有 3 个 apply_moves 步骤（不是 1 个）。
  await expect(
    page.getByTestId('step-row').filter({ hasText: 'apply_moves' }),
  ).toHaveCount(3)

  await page
    .getByTestId('step-row')
    .filter({ hasText: 'model_message' })
    .first()
    .click()
  const stepThinking = page.getByTestId('step-thinking')
  if (await stepThinking.count()) {
    await stepThinking.first().locator('summary').click()
    await expect(stepThinking.first()).toContainText(/./)
  }

  // —— 回放播放器：scrubber 双向联动 + 键盘步进/播放暂停 ——
  // 前面的 step-row 点击已把播放器带到 #0，先点回初始局面再断言
  await page.getByRole('button', { name: '初始局面' }).click()
  const scrubber = page.getByTestId('playback-scrubber')
  await expect(scrubber).toBeVisible()
  await expect(page.getByTestId('playback-position')).toContainText(
    '初始局面',
  )
  await scrubber.fill('1')
  await expect(page.getByTestId('playback-position')).not.toContainText(
    '初始局面',
  )
  // 拖动后焦点在 range 上，先点到中性的位置指示上再走键盘（input 聚焦被屏蔽）
  await page.getByTestId('playback-position').click()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByTestId('playback-position')).toContainText('#2')
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByTestId('playback-position')).toContainText('#1')
  await page.keyboard.press(' ')
  await expect(page.getByRole('button', { name: '暂停' })).toBeVisible()
  await page.keyboard.press(' ')
  await expect(page.getByRole('button', { name: '播放' })).toBeVisible()

  // 严格排行榜：使用本次 Run 实际的 v2-plan Harness 配置筛选有效成绩。
  await page.goto('/leaderboard')
  await expect(page.getByRole('button', { name: '单题集排名' })).toBeVisible()
  await page.getByLabel('题集筛选').selectOption(benchmarkId)
  await page.getByLabel('要求先提交计划').check()
  const boardRow = page.getByTestId('leaderboard-row')
  await expect(boardRow).toHaveCount(1)
  await expect(boardRow.getByRole('cell').nth(2)).toContainText('25%')
  await expect(boardRow.getByText('1/4', { exact: true })).toBeVisible()
  await expect(boardRow.getByText('小样本 N<10', { exact: true })).toBeVisible()
  await expect(boardRow.getByRole('link')).toHaveAttribute(
    'href',
    `/runs/${encodeURIComponent(runId)}`,
  )
  await page.getByRole('button', { name: '全部题集矩阵' }).click()
  const matrix = page.getByTestId('leaderboard-matrix')
  await expect(matrix).toBeVisible()
  const matrixRow = page.getByTestId('leaderboard-matrix-row')
  await expect(matrixRow).toHaveCount(1)
  const matrixScore = matrixRow.getByRole('link', { name: '25% · 1/4' })
  await expect(matrixScore).toBeVisible()
  await expect(matrixScore).toHaveAttribute(
    'href',
    `/runs/${encodeURIComponent(runId)}`,
  )

  await page.goto(`/runs/new?benchmark=${encodeURIComponent(benchmarkId)}`)
  await page.getByLabel('max_moves').fill('8')
  await page.getByLabel('max_tool_calls').fill('8')
  await page.getByLabel('max_seconds').fill('30')
  await page.getByLabel('turn_timeout').fill('10')
  await page.getByRole('button', { name: '启动 run' }).click()
  await expect(page).toHaveURL(/\/runs\/[0-9a-f]+$/)
  await expect(page.getByTestId('run-status')).toContainText('已完成', {
    timeout: 60_000,
  })

  await page.goto('/runs')
  await expect(page.getByTestId('run-row')).toHaveCount(2)
  const rows = page.getByTestId('run-row').filter({ hasText: 'e2e' })
  await rows.nth(0).getByRole('button', { name: /删除/ }).click()
  await expect(page.getByRole('dialog')).toContainText('已解出 1 / 4')
  await page.route('**/api/runs', async (route) => {
    if (route.request().method() !== 'DELETE') {
      await route.continue()
      return
    }
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({ detail: '模拟删除冲突' }),
    })
  })
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click()
  await expect(page.getByRole('alert')).toContainText('模拟删除冲突')
  await expect(page.getByTestId('run-row')).toHaveCount(2)
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.unroute('**/api/runs')

  for (const row of await rows.all()) {
    await row.getByRole('checkbox').check()
  }
  await page.getByRole('button', { name: '批量删除' }).click()
  await expect(page.getByRole('heading', { name: '删除所选 Run' })).toBeVisible()
  await page.getByRole('dialog').getByRole('checkbox').check()
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('run-row')).toHaveCount(0)
  await expect(page.getByTestId('runs-selected')).toContainText('已选 0')

  await page.goto('/leaderboard')
  await page.getByLabel('题集筛选').selectOption(benchmarkId)
  await page.getByLabel('要求先提交计划').check()
  await expect(page.getByTestId('leaderboard-row')).toHaveCount(0)
  await expect(page.getByText('暂无有效成绩')).toBeVisible()
})
