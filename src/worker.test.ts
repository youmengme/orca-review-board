import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import type { FocusNativeChatOptions, OrcaCliAdapter } from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

function makeMockCli(
  sessionsRef: { list: LiveSession[] },
  openPanelResult: { ok: boolean; error?: string } = { ok: true }
): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
  openedPanels: string[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  const openedPanels: string[] = []
  return {
    openedPanels,
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    async listSessions() {
      return [...sessionsRef.list]
    },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true, message: `已打开 ${s.workspace}` }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
      return { ok: true }
    },
    async focusNativeChatTab(title, options) {
      focusedTabs.push(title)
      focusedTabOptions.push(options)
      return { ok: true, via: 'tab' }
    },
    async sendReply(s, text) {
      sentReplies.push({ id: s.id, text })
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply(id) {
      const hit = sessionsRef.list.find((s) => s.id === id)
      return { ok: true, text: hit?.lastAssistantMessage || '' }
    },
    async openOwnPanel(panelId) {
      openedPanels.push(panelId)
      return openPanelResult
    }
  }
}

test('worker transitions working -> review, supports complete/reopen/reply, and opens folder workspace natively', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-frontend',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p1',
        title: '首页导航改版',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-frontend', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-frontend', kind: 'folder', name: '前端改版', project: 'web-client', path: '/tmp/web-client', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)

  // Agent finishes reply -> automatically moves into persistent review.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '首屏改版已就绪，请看。', updatedAt: 2000 }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.cards[0].bucket, 'review')

  // Opening workspace + focusing exact native chat tab does NOT clear review state.
  const openRes = await worker.request('card.open', { id: 's1' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.message, undefined)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])
  assert.deepEqual(cli.focusedTabOptions, [{ initialDelayMs: 180 }])

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  // Quick reply moves it back to working.
  const replyRes = await worker.request('card.reply', { id: 's1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  // Next reply moves back to review, then explicit complete moves to done.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '按钮文案已缩短。', updatedAt: 4000 }
  ]
  await worker.request('board.get', { refresh: true })
  const doneRes = await worker.request('card.complete', { id: 's1' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.review, 0)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  // Reopen brings it back to review.
  const reopenRes = await worker.request('card.reopen', { id: 's1' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('transient listSessions failure on first run does not bootstrap empty store and flood historical chats later', async () => {
  let shouldFail = true
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'old-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-old',
        title: '历史旧对话',
        lastAssistantMessage: '很久以前的回复',
        updatedAt: 100
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions() {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.listSessions()
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const failedSnap = await worker.request('board.get', { refresh: true })
  assert.ok(failedSnap.error?.includes('Orca busy'))

  // Next poll recovers -> first real snapshot still seeds historical done sessions into Done!
  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open routes bot sessions directly through native focusBotChat without fallback banner', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-101',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '总控助手',
        botName: '总控助手',
        activityTitle: '日常统筹主聊天',
        lastAssistantMessage: '我是常驻侧栏的总控入口。',
        updatedAt: 5000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: 'bot-101' })

  assert.equal(res.ok, true)
  assert.equal(res.message, undefined)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: 'bot-101' }])
  assert.deepEqual(cli.focusedTabs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('status bar command opens the board panel, and toggles the right sidebar when that fails', async () => {
  const cli = makeMockCli({ list: [] })
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker = await mountWorker(workerModule, { host })
  await worker.command('open-board')
  assert.deepEqual(cli.openedPanels, ['review-board'])
  assert.equal(host.callsOf('commands.run').length, 0)

  const failing = makeMockCli({ list: [] }, { ok: false, error: 'no_workspace' })
  workerModule.__setCliAdapterForTests(failing)
  const host2 = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  await worker2.command('open-board')
  assert.deepEqual(host2.callsOf('commands.run'), [{ action: 'sidebar.right.toggle' }])
  assert.equal(worker2.refusals.length, 0)
})

test('remote sessions: host selectors, ids that keep the host, and open clicks the sidebar row or explains', async () => {
  const { remoteEnvironments, remoteSessionId, splitSessionId } = await import('./orcaCli')
  assert.deepEqual(
    remoteEnvironments({
      omittedHostSelectors: [
        { hostId: 'runtime:a', selector: '--environment 100.67.211.3' },
        { hostId: 'runtime:b', selector: '--environment instabox-tailscale' },
        { hostId: 'ssh:x', selector: '--host ssh:x' }
      ]
    }),
    ['100.67.211.3', 'instabox-tailscale']
  )
  const id = remoteSessionId('100.67.211.3', 'ABC-1')
  assert.deepEqual(splitSessionId(id), { environment: '100.67.211.3', sessionId: 'abc-1' })
  assert.deepEqual(splitSessionId('local-1'), { environment: null, sessionId: 'local-1' })

  const remote: LiveSession = {
    id,
    kind: 'chat',
    agent: 'codex',
    rawState: 'done',
    worktreeId: '100.67.211.3::wt',
    workspace: '100.67.211.3 · main',
    repo: 'main',
    paneKey: 'p',
    title: '远程对话',
    lastAssistantMessage: '好了',
    updatedAt: Date.now(),
    environment: '100.67.211.3'
  }
  const cli = makeMockCli({ list: [remote] })
  cli.focusSession = async (s) => ({ ok: false, message: `remote:${s.environment}` })
  let tabFound = false
  cli.focusNativeChatTab = async (title, options) => {
    cli.focusedTabs.push(title)
    cli.focusedTabOptions.push(options)
    return tabFound ? { ok: true, via: 'sidebar' } : { ok: false, error: 'not found' }
  }
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })
  const opened = (await worker.request('card.open', { id })) as { ok: boolean; message?: string }
  assert.equal(opened.ok, false)
  assert.equal(opened.message, 'remote:100.67.211.3')
  assert.equal(host.callsOf('workspace.open').length, 0)

  // Its row is in this window's sidebar: clicked by title, no message.
  tabFound = true
  const clicked = (await worker.request('card.open', { id })) as { ok: boolean; message?: string }
  assert.equal(clicked.ok, true)
  assert.deepEqual(cli.focusedTabs, ['远程对话', '远程对话'])
  assert.deepEqual(cli.focusedTabOptions.at(-1), { exact: { lastReply: '好了' } })
})

test('remote rows: same title is told apart by the reply, and still-ambiguous rows are not clicked', async () => {
  const { findExactSidebarRows } = await import('./orcaCli')
  const tree = [
    '\t\t116 outline row 完成 RouteOS - **已完成** - 删除旧 `VPN1–VPN21`（zxy 21 条）',
    '\t\t140 outline row 完成 RouteOS - 已核对路由表，没有需要改的',
    '\t\t150 outline row 完成 RouteOS - 已核对路由表，没有需要改的'
  ].join('\n')
  assert.deepEqual(findExactSidebarRows(tree, 'RouteOS', '**已完成**\n- 删除旧 `VPN1–VPN21`（zxy 21 条）及其关联对象'), [116])
  assert.deepEqual(findExactSidebarRows(tree, 'RouteOS', '已核对路由表，没有需要改的。'), [140, 150])
  assert.deepEqual(findExactSidebarRows(tree, 'RouteOS', '完全不同的回复'), [])
})
