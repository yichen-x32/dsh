import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

function createMockCtx() {
  const listeners = new Map()
  const tools = new Map()
  const sections = []
  return {
    logger: { warn: () => {}, info: () => {} },
    systemPrompt: {
      section(def) {
        sections.push(def)
        return () => {}
      },
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const arr = listeners.get(event) || []
        const idx = arr.indexOf(fn)
        if (idx >= 0) arr.splice(idx, 1)
      }
    },
    async runPre(exec) {
      for (const fn of listeners.get('tools/pre-execute') || []) {
        let nextCalled = false
        const res = await fn(exec, () => {
          nextCalled = true
          return { kind: 'allow' }
        })
        if (!nextCalled) return res
      }
      return { kind: 'allow' }
    },
    async runPost(exec, result) {
      for (const fn of listeners.get('tools/post-execute') || []) {
        const res = await fn(exec, result, async () => ({ kind: 'accept', additionalContexts: [] }))
        if (res) return res
      }
      return { kind: 'accept', additionalContexts: [] }
    },
    emit(event, payload) {
      for (const fn of listeners.get(event) || []) fn(payload)
    },
    getTool: (name) => tools.get(name),
    sections,
  }
}

async function exists(p) {
  try {
    await fs.lstat(p)
    return true
  } catch {
    return false
  }
}

async function runTests() {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-tidy-test-'))
  try {
    // Pre-existing file with temp-like name must NEVER be touched
    const preExisting = path.join(ws, 'tmp_legacy.txt')
    await fs.writeFile(preExisting, 'keep me', 'utf8')

    const ctx = createMockCtx()
    const dispose = apply(ctx, { guardMode: 'hint' })
    assert.equal(ctx.sections.length, 1, 'static prompt section registered')
    const tidyTool = ctx.getTool('workspace_tidy')
    assert.ok(tidyTool, 'workspace_tidy tool registered')

    const sessionId = 'session-test-001'
    const agent = { session: { id: sessionId, header: { cwd: ws } } }

    // 1. Pre-existing file edited -> not tracked, not deleted on turn stop
    const preExecLegacy = { callId: 'c1', name: 'ops_edit_file', agent, arguments: { path: 'tmp_legacy.txt' } }
    assert.equal((await ctx.runPre(preExecLegacy)).kind, 'allow')
    await ctx.runPost(preExecLegacy, { isError: false })

    // 2. New temp file created in root -> tracked, hint injected, auto-cleaned on turn stop
    const tmpProbe = path.join(ws, 'tmp_probe.mjs')
    const preExecProbe = { callId: 'c2', name: 'ops_write_file', agent, arguments: { path: 'tmp_probe.mjs' } }
    assert.equal((await ctx.runPre(preExecProbe)).kind, 'allow')
    await fs.writeFile(tmpProbe, 'console.log(1)', 'utf8')
    const postRes = await ctx.runPost(preExecProbe, { isError: false })
    assert.equal(postRes.additionalContexts.length, 1, 'root temp write emits hint')

    // 3. New temp file marked kept -> survives turn stop
    const keptProbe = path.join(ws, 'probe_keep.mjs')
    const preExecKeep = { callId: 'c3', name: 'write_file', agent, arguments: { path: 'probe_keep.mjs' } }
    await ctx.runPre(preExecKeep)
    await fs.writeFile(keptProbe, 'export default 1', 'utf8')
    await ctx.runPost(preExecKeep, { isError: false })
    const keepRes = await tidyTool.execute({ action: 'keep', path: 'probe_keep.mjs' }, { agent })
    assert.equal(keepRes.kept, true)

    // 4. Scratch file created under .dsh-scratch/<short>/ -> survives turn stop, cleaned on dispose
    const statusBefore = await tidyTool.execute({ action: 'status' }, { agent })
    const scratchRel = `${statusBefore.scratchDir}/notes.txt`
    const scratchAbs = path.join(ws, scratchRel)
    await fs.mkdir(path.dirname(scratchAbs), { recursive: true })
    const preExecScratch = { callId: 'c4', name: 'ops_write_file', agent, arguments: { path: scratchRel } }
    await ctx.runPre(preExecScratch)
    await fs.writeFile(scratchAbs, 'scratch', 'utf8')
    await ctx.runPost(preExecScratch, { isError: false })

    // Trigger turn-stopping
    ctx.emit('agent/turn-stopping', { agent })
    await new Promise((r) => setTimeout(r, 50))

    assert.equal(await exists(preExisting), true, 'pre-existing file must survive')
    assert.equal(await exists(tmpProbe), false, 'unkept root temp file cleaned on turn stop')
    assert.equal(await exists(keptProbe), true, 'kept file must survive turn stop')
    assert.equal(await exists(scratchAbs), true, 'scratch file survives turn stop when cleanScratchOnTurnStop=false')

    // Trigger session/disposed
    ctx.emit('session/disposed', { id: sessionId })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(await exists(scratchAbs), false, 'scratch file cleaned on session dispose')
    assert.equal(await exists(keptProbe), true, 'kept file still survives session dispose')
    assert.equal(await exists(preExisting), true, 'pre-existing file still survives session dispose')

    // 5. Strict mode blocks root temp creation
    dispose()
    const strictCtx = createMockCtx()
    const disposeStrict = apply(strictCtx, { guardMode: 'strict' })
    const denyRes = await strictCtx.runPre({
      callId: 'c5',
      name: 'ops_write_file',
      agent,
      arguments: { path: 'debug_foo.js' },
    })
    assert.equal(denyRes.kind, 'deny', 'strict mode denies root temp file creation')
    disposeStrict()

    // 6. Test exec snapshot (bash/run_code creating root temp file) + scan + auto-clean
    const ctx3 = createMockCtx()
    const dispose3 = apply(ctx3, { guardMode: 'hint', staleScratchDays: 1 })
    const s3 = 'sess_exec_001'
    const agent3 = { session: { id: s3, header: { cwd: ws } } }
    const preExecBash = { callId: 'c-exec-1', name: 'ops_bash', agent: agent3, arguments: { command: 'touch tmp_from_bash.log' } }
    assert.equal((await ctx3.runPre(preExecBash)).kind, 'allow')
    await fs.writeFile(path.join(ws, 'tmp_from_bash.log'), 'bash temp', 'utf8')
    const postExecBash = await ctx3.runPost(preExecBash, { status: 'completed' })
    assert.equal(postExecBash.additionalContexts.length, 1, 'exec snapshot hints on root temp file')
    const scanTool = ctx3.getTool('workspace_tidy')
    const scanOut = await scanTool.execute({ action: 'scan' }, { agent: agent3 })
    assert.equal(scanOut.ok, true)
    assert.ok(scanOut.rootTempFiles.some((f) => f.path === 'tmp_from_bash.log'), 'scan finds root temp file')
    await ctx3.emit('agent/turn-stopping', { agent: agent3 })
    assert.equal(await exists(path.join(ws, 'tmp_from_bash.log')), false, 'exec snapshot root temp cleaned on turn-stopping')
    dispose3()

    // 7. Test stale scratch pruning on first activity
    const staleDir = path.join(ws, '.dsh-scratch', 'old_stale_sess')
    await fs.mkdir(staleDir, { recursive: true })
    await fs.writeFile(path.join(staleDir, 'old.txt'), 'old', 'utf8')
    const oldTime = new Date(Date.now() - 3 * 86400000)
    await fs.utimes(staleDir, oldTime, oldTime)
    const ctx4 = createMockCtx()
    const dispose4 = apply(ctx4, { guardMode: 'hint', staleScratchDays: 1 })
    const agent4 = { session: { id: 'sess_prune', header: { cwd: ws } } }
    await ctx4.runPre({ callId: 'c-prune', name: 'ops_bash', agent: agent4, arguments: { command: 'echo ok' } })
    assert.equal(await exists(staleDir), false, 'stale scratch dir pruned on first activity')
    dispose4()

    console.log('ALL SMOKE TESTS PASSED')
  } finally {
    await fs.rm(ws, { recursive: true, force: true })
  }
}

runTests().catch((err) => {
  console.error(err)
  process.exit(1)
})
