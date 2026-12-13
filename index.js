import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  classifyPath,
  EXEC_TOOLS,
  extractMutationPaths,
  isToolResultError,
  MUTATION_TOOLS,
  normalizeConfig,
  REMOVE_TOOLS,
  resolveAgainstWorkspace,
} from './lib/guard.js'
import { WorkspaceTracker } from './lib/tracker.js'

export const name = 'dsh-workspace-tidy'
export const inject = ['tools', 'systemPrompt']

let Schema
try {
  ({ Schema } = await import('cordis'))
} catch {
  // Optional when running standalone tests without cordis installed
}

export const Config = Schema
  ? Schema.object({
      enabled: Schema.boolean().default(true).description('启用工作区整洁守卫与自动清理'),
      guardMode: Schema.union(['hint', 'strict']).default('hint').description('根目录临时文件拦截模式：hint 提示引导，strict 直接阻断'),
      scratchDir: Schema.string().default('.dsh-scratch').description('会话暂存目录名（相对工作区根目录）'),
      autoCleanOnTurnStop: Schema.boolean().default(true).description('回合结束时自动清理未标记保留的根目录临时文件'),
      cleanScratchOnTurnStop: Schema.boolean().default(false).description('回合结束时是否同时清理暂存目录内未标记保留的文件'),
      autoCleanOnDispose: Schema.boolean().default(true).description('会话或代理销毁时自动清理本会话暂存目录'),
      autoSnapshotRoot: Schema.boolean().default(true).description('通过命令/代码执行工具快照比对兜底追踪根目录新增临时文件'),
      staleScratchDays: Schema.number().default(7).description('自动清理超过指定天数的过期暂存目录（0 表示不清理）'),
      injectPrompt: Schema.boolean().default(true).description('向系统提示词注入静态工作区整洁规范'),
      exposeTool: Schema.boolean().default(true).description('暴露 workspace_tidy 工具供模型查看/保留/扫描/清理'),
    }).description('AI 工作区整洁与临时文件随建随清理插件配置')
  : undefined

const PROMPT_SECTION_TEXT = [
  '工作区整洁规范：',
  '- 严禁在工作区根目录随手新建临时脚本、探针、调试日志或中间测试文件（如 tmp_*、probe_*、debug_*、test_*.mjs）。',
  '- 临时脚本、中间产物或验证文件请统一写入会话暂存目录 ".dsh-scratch/<session>/" 或系统会话临时目录；任务结束后不再需要的文件应及时删除。',
  '- 若确实需要在工作区保留某个新建的草稿/脚本作为正式交付物，可调用 workspace_tidy({ action: "keep", path }) 声明保留。',
].join('\n')

function extractContextInfo(input) {
  const agent = input?.agent
  const session = input?.session || agent?.session
  const sessionId = session?.id || input?.sessionId || input?.id || agent?.id || input?.agentId || 'default'
  const cwd = session?.header?.cwd || session?.cwd || input?.cwd || agent?.cwd || ''
  return { sessionId, cwd }
}

/**
 * Build the plugin-sourced notice handed to the agent loop.
 * DSH >= 0.3.0-rc.1 accepts `UserMessage[]` (not plain strings) on
 * `additionalContexts`, and a `notice` source must carry a bounded summary.
 */
function createNoticeMessage(text, summary) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-workspace-tidy',
      form: 'notice',
      summary: summary.length <= 120 ? summary : `${summary.slice(0, 119)}…`,
    },
  }
}

export function apply(ctx, rawConfig = {}) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-workspace-tidy') : ctx.logger
  const config = normalizeConfig(rawConfig)
  const tracker = new WorkspaceTracker(config)
  const prunedCwds = new Set()

  if (!config.enabled) {
    logger?.info?.('disabled by config')
    return () => {}
  }

  function ensurePrunedOnce(cwd) {
    if (!cwd || prunedCwds.has(cwd) || config.staleScratchDays <= 0) return
    prunedCwds.add(cwd)
    const removed = tracker.pruneStaleScratch(cwd, config.staleScratchDays)
    if (removed.length > 0) {
      logger?.info?.(`pruned ${removed.length} stale scratch dir(s): ${removed.join(', ')}`)
    }
  }

  const disposers = []

  // 1) Static system prompt section (stable string keeps KV prompt cache intact)
  // DSH >= 0.3.0-rc.1 takes a single PromptSection object; the positional
  // (name, provider, {order}) form throws "prompt section ... order must be a
  // finite number" and fails the whole plugin fiber.
  if (config.injectPrompt && ctx.systemPrompt?.section) {
    const off = ctx.systemPrompt.section({
      name: 'workspace-tidy',
      order: 45,
      text: () => PROMPT_SECTION_TEXT,
      retirement: '工作区整洁规范不再生效：dsh-workspace-tidy 插件已移除。',
    })
    if (typeof off === 'function') disposers.push(off)
  }

  // 2) Pre-execute hook: snapshot pre-existing state, snapshot root for exec tools, and block root temp files in strict mode
  disposers.push(
    // DSH >= 0.3.0-rc.1: `tools/pre-execute` is a waterfall — a listener must
    // delegate through `next()` (or return its own decision) instead of just
    // returning `{ kind: 'allow' }` from a non-delegating listener.
    ctx.on('tools/pre-execute', async (exec, next) => {
      const toolName = exec?.name
      const args = exec?.arguments
      const { sessionId, cwd } = extractContextInfo(exec)
      if (!cwd) return next()

      ensurePrunedOnce(cwd)

      if (EXEC_TOOLS.has(toolName) && config.autoSnapshotRoot) {
        const session = tracker.getSession(sessionId, cwd)
        if (!session.rootSnapshot) {
          tracker.snapshotRoot(sessionId, cwd)
        }
        return next()
      }

      if (!MUTATION_TOOLS.has(toolName) && !REMOVE_TOOLS.has(toolName)) {
        return next()
      }

      const { targets, sourceToUntrack } = extractMutationPaths(toolName, args)
      if (!targets || targets.length === 0) return next()

      const entries = []
      for (const rawTarget of targets) {
        const absTarget = resolveAgainstWorkspace(cwd, rawTarget)
        const cls = classifyPath(absTarget, cwd, config)
        if (!cls.insideWorkspace || cls.isProtected) continue

        if (
          config.guardMode === 'strict' &&
          !REMOVE_TOOLS.has(toolName) &&
          cls.isRoot &&
          cls.isTempLike &&
          !existsSync(absTarget)
        ) {
          const suggested = `${tracker.getScratchRelDir(sessionId)}/${cls.relPath}`
          return {
            kind: 'deny',
            reason: `工作区根目录禁止新建临时文件 "${cls.relPath}"。请改写到会话暂存目录 "${suggested}"，或使用系统临时目录。`,
          }
        }

        entries.push({
          absTarget,
          existedBefore: existsSync(absTarget),
          cls,
        })
      }

      if (entries.length > 0 && exec?.callId) {
        tracker.setPendingCall(exec.callId, {
          sessionId,
          cwd,
          toolName,
          entries,
          absSourceToUntrack: sourceToUntrack ? resolveAgainstWorkspace(cwd, sourceToUntrack) : null,
        })
      }

      return next()
    }),
  )

  // 3) Post-execute hook: track newly created files, reconcile exec root snapshots, or untrack removed files
  disposers.push(
    // DSH >= 0.3.0-rc.1: this is a waterfall; observe first, then delegate.
    // `additionalContexts` now carries UserMessage objects (not strings) and
    // rides both decision variants, so a later listener may still replace or
    // block the result.
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const toolName = exec?.name
      const { sessionId, cwd } = extractContextInfo(exec)

      if (EXEC_TOOLS.has(toolName) && cwd && config.autoSnapshotRoot && !isToolResultError(result)) {
        const newlyTracked = tracker.reconcileRootSnapshot(sessionId, cwd)
        if (config.guardMode === 'hint' && newlyTracked.length > 0) {
          const unhinted = newlyTracked.filter((r) => r.kind === 'root-temp' && !tracker.hasHinted(sessionId, r.relPath))
          if (unhinted.length > 0) {
            for (const r of unhinted) tracker.markHinted(sessionId, r.relPath)
            const names = unhinted.map((r) => `"${r.relPath}"`).join('、')
            const scratchRel = tracker.getScratchRelDir(sessionId)
            const decision = await next()
            return {
              ...decision,
              additionalContexts: [
                createNoticeMessage(
                  `[workspace-tidy] 检测到命令/脚本在工作区根目录新建了临时文件 ${names}，已纳入自动清理列表；若需长期保留，请调用 workspace_tidy({ action: "keep", path })，否则回合结束将自动删除（建议写入 ${scratchRel}/）。`,
                  `workspace-tidy: 根目录新增临时文件 ${names}`,
                ),
                ...(decision.additionalContexts ?? []),
              ],
            }
          }
        }
        return next()
      }

      const pending = exec?.callId ? tracker.takePendingCall(exec.callId) : null
      if (!pending) return next()

      if (isToolResultError(result)) return next()

      if (REMOVE_TOOLS.has(toolName)) {
        for (const entry of pending.entries) {
          if (!existsSync(entry.absTarget)) {
            tracker.untrackPath(pending.sessionId, pending.cwd, entry.absTarget)
          }
        }
        return next()
      }

      if (pending.absSourceToUntrack && !existsSync(pending.absSourceToUntrack)) {
        tracker.untrackPath(pending.sessionId, pending.cwd, pending.absSourceToUntrack)
      }

      const hintTargets = []
      for (const entry of pending.entries) {
        if (entry.existedBefore || !existsSync(entry.absTarget)) continue
        const record = tracker.registerCreatedFile({
          sessionId: pending.sessionId,
          cwd: pending.cwd,
          absPath: entry.absTarget,
          toolName: pending.toolName,
        })
        if (
          record &&
          config.guardMode === 'hint' &&
          record.kind === 'root-temp' &&
          !tracker.hasHinted(pending.sessionId, record.relPath)
        ) {
          tracker.markHinted(pending.sessionId, record.relPath)
          hintTargets.push(record.relPath)
        }
      }

      if (hintTargets.length > 0) {
        const scratchRel = tracker.getScratchRelDir(pending.sessionId)
        const names = hintTargets.map((p) => `"${p}"`).join('、')
        const decision = await next()
        return {
          ...decision,
          additionalContexts: [
            createNoticeMessage(
              `[workspace-tidy] 检测到你在工作区根目录新建了临时文件 ${names}。请优先写入 "${scratchRel}/"；若这是正式交付物需要保留，请调用 workspace_tidy({ action: "keep", path })，否则回合结束将自动清理。`,
              `workspace-tidy: 根目录新建 ${names}`,
            ),
            ...(decision.additionalContexts ?? []),
          ],
        }
      }

      return next()
    }),
  )

  // 4) Turn stopping: reconcile root snapshot and auto-clean unkept temp files
  disposers.push(
    ctx.on('agent/turn-stopping', (event) => {
      if (!config.autoCleanOnTurnStop) return
      const { sessionId, cwd: eventCwd } = extractContextInfo(event)
      if (!sessionId) return
      const session = tracker.sessions.get(sessionId)
      const cwd = eventCwd || session?.cwd || ''
      if (cwd && config.autoSnapshotRoot) {
        tracker.reconcileRootSnapshot(sessionId, cwd)
      }
      const { removed } = tracker.cleanRecords(sessionId, cwd, { mode: 'turn-stop' })
      if (removed.length > 0) {
        logger?.info?.(`turn-stopping cleaned ${removed.length} file(s): ${removed.join(', ')}`)
      }
    }),
  )

  // 5) Session / agent disposed: clean session scratch dir & unkept temp files
  disposers.push(
    ctx.on('session/disposed', (event) => {
      const { sessionId, cwd } = extractContextInfo(event)
      if (!sessionId) return
      const { removed } = tracker.disposeSession(sessionId, cwd)
      if (removed.length > 0) {
        logger?.info?.(`session/disposed cleaned ${removed.length} file(s): ${removed.join(', ')}`)
      }
    }),
  )

  disposers.push(
    ctx.on('agent/disposed', (event) => {
      const { sessionId, cwd } = extractContextInfo(event)
      if (!sessionId) return
      if (tracker.sessions.has(sessionId)) {
        tracker.disposeSession(sessionId, cwd)
      }
    }),
  )

  // 6) Optional companion tool: workspace_tidy
  if (config.exposeTool && ctx.tools?.register) {
    const offTool = ctx.tools.register({
      name: 'workspace_tidy',
      description: '管理本会话在工作区新建的临时/草稿文件：查看状态(status)、标记保留正式交付物(keep)、立即清理临时文件(clean)、或扫描历史根目录残留(scan)。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'keep', 'clean', 'scan'],
            description: 'status=查看本会话新建文件；keep=标记保留指定文件；clean=清理临时文件；scan=扫描根目录临时残留与暂存目录',
          },
          path: {
            type: 'string',
            description: '当 action 为 keep 时必填；clean 时可选（仅清理该文件）',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            scratchDir: { type: 'string' },
            total: { type: 'number' },
            files: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  path: { type: 'string' },
                  kind: { type: 'string' },
                  kept: { type: 'boolean' },
                  autoClean: { type: 'boolean' },
                },
              },
            },
            kept: { type: 'boolean' },
            relPath: { type: 'string' },
            removed: { type: 'array', items: { type: 'string' } },
            skipped: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  path: { type: 'string' },
                  reason: { type: 'string' },
                },
              },
            },
            rootTempFiles: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  path: { type: 'string' },
                  bytes: { type: 'number' },
                },
              },
            },
            scratchDirs: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  path: { type: 'string' },
                  fileCount: { type: 'number' },
                  ageDays: { type: 'number' },
                },
              },
            },
          },
          required: ['ok'],
        },
        render(args, value) {
          if (!value || typeof value !== 'object') {
            return [{ type: 'text', text: String(value ?? '') }]
          }
          if (value.message) {
            return [{ type: 'text', text: value.message }]
          }
          const action = args?.action
          if (action === 'status') {
            const list = Array.isArray(value.files) ? value.files : []
            if (list.length === 0) {
              return [{ type: 'text', text: `暂存目录：${value.scratchDir || '.dsh-scratch'} · 当前会话暂无追踪中的新建文件。` }]
            }
            const lines = [`暂存目录：${value.scratchDir || '.dsh-scratch'} · 共 ${list.length} 个新建文件：`]
            for (const f of list) {
              const tag = f.kept ? '已保留' : f.autoClean ? '将自动清理' : '常规'
              lines.push(`- ${f.path} [${f.kind} / ${tag}]`)
            }
            return [{ type: 'text', text: lines.join('\n') }]
          }
          if (action === 'clean') {
            const removed = Array.isArray(value.removed) ? value.removed : []
            const skipped = Array.isArray(value.skipped) ? value.skipped : []
            return [{
              type: 'text',
              text: `清理完成：已删除 ${removed.length} 个文件${removed.length ? '（' + removed.join(', ') + '）' : ''}，跳过 ${skipped.length} 个。`,
            }]
          }
          if (action === 'scan') {
            const temps = Array.isArray(value.rootTempFiles) ? value.rootTempFiles : []
            const dirs = Array.isArray(value.scratchDirs) ? value.scratchDirs : []
            return [{
              type: 'text',
              text: `工作区扫描：根目录发现 ${temps.length} 个疑似临时文件${temps.length ? '（' + temps.map((t) => t.path).join(', ') + '）' : ''}，暂存目录共有 ${dirs.length} 个会话子目录。`,
            }]
          }
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      async execute(args, exec) {
        const { sessionId, cwd } = extractContextInfo(exec)
        if (!cwd) {
          return { ok: false, message: '缺少工作区路径 cwd。' }
        }

        if (args.action === 'status') {
          return { ok: true, ...tracker.getStatus(sessionId, cwd) }
        }

        if (args.action === 'scan') {
          return { ok: true, ...tracker.scanWorkspace(cwd) }
        }

        if (args.action === 'keep') {
          if (!args.path || !String(args.path).trim()) {
            return { ok: false, message: 'action="keep" 时必须提供 path 参数。' }
          }
          const res = tracker.markKept(sessionId, cwd, String(args.path).trim())
          if (!res.found) {
            return { ok: false, message: `未找到新建文件 "${res.relPath}"。` }
          }
          return {
            ok: true,
            kept: true,
            relPath: res.record.relPath,
            message: `已将 "${res.record.relPath}" 标记为保留，不会自动清理。`,
          }
        }

        if (args.action === 'clean') {
          const res = tracker.cleanRecords(sessionId, cwd, {
            mode: 'manual',
            targetPath: args.path ? String(args.path).trim() : '',
          })
          return { ok: true, ...res }
        }

        return { ok: false, message: `未知 action: ${String(args.action)}` }
      },
    })
    if (typeof offTool === 'function') disposers.push(offTool)
  }

  return () => {
    for (const off of disposers) {
      try {
        off?.()
      } catch {
        // ignore
      }
    }
    for (const [sessionId, session] of Array.from(tracker.sessions.entries())) {
      tracker.disposeSession(sessionId, session.cwd)
    }
    tracker.pendingCalls.clear()
  }
}
