import path from 'node:path'

/** Tools that create or modify files in the workspace. */
export const MUTATING_TOOLS = new Set([
  'write',
  'write_file',
  'ops_write_file',
  'edit',
  'edit_file',
  'ops_edit_file',
  'replace',
  'ops_replace',
  'copy',
  'ops_copy',
  'move',
  'ops_move',
])

/** Tools that delete files. */
export const MUTATION_TOOLS = MUTATING_TOOLS

export const REMOVE_TOOLS = new Set([
  'remove',
  'ops_remove',
  'delete',
  'rm',
])

export const EXEC_TOOLS = new Set([
  'ops_bash',
  'fl_bash',
  'run_code',
  'bash',
])

const MOVE_TOOLS = new Set(['move', 'ops_move'])
const COPY_TOOLS = new Set(['copy', 'ops_copy'])

/** Default regexes matching temporary / scratch filenames or relative paths. */
export const DEFAULT_TEMP_PATTERNS = [
  /(?:^|\/)(?:tmp|temp|probe|debug|scratch)_[^/]+$/i,
  /(?:^|\/)(?:tmp|temp|probe|debug|scratch)-[^/]+$/i,
  /(?:^|\/)_tmp_[^/]+$/i,
  /(?:^|\/)test_tmp_[^/]+$/i,
  /(?:^|\/)check_[^/]+\.(?:mjs|cjs|js|ts|py|sh|ps1|txt|log|json)$/i,
  /\.(?:tmp|temp|bak|scratch)$/i,
  /\.scratch\.[^/]+$/i,
  /\.probe\.[^/]+$/i,
]

/** Default paths that must never be auto-deleted even if matched by a temp rule. */
export const DEFAULT_PROTECTED_PATTERNS = [
  /^\.git(?:\/|$)/i,
  /^node_modules(?:\/|$)/i,
  /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i,
  /^(?:readme|license|changelog)(?:\.[^/]+)?$/i,
  /^\.(?:gitignore|gitattributes|editorconfig|prettierrc.*|eslint.*)$/i,
  /^\.env(?:\.|$)/i,
  /^cordis(?:\.patch)?\.ya?ml$/i,
  /^tsconfig(?:\.[^/]+)?\.json$/i,
  /^(?:src|lib|app|apps|packages|docs|public|assets)\//i,
]

/** Extensions commonly dropped as one-off scripts in workspace root. */
const ROOT_SCRIPT_EXT = /\.(?:mjs|cjs|js|ts|py|sh|bat|cmd|ps1|log|tmp)$/i

export function toPosixRel(cwdOrRel, maybeAbsPath) {
  if (typeof maybeAbsPath === 'string') {
    const rel = path.relative(path.resolve(cwdOrRel), path.resolve(maybeAbsPath))
    return rel.split(path.sep).join('/')
  }
  return String(cwdOrRel || '').split(path.sep).join('/')
}

export function isInsideDir(targetPath, parentDir) {
  if (!targetPath || !parentDir) return false
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath))
  return Boolean(rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel))
}

export function resolveAgainstWorkspace(cwd, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return ''
  return path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(cwd, rawPath)
}

/**
 * Resolve rawPath against cwd and ensure it stays strictly inside cwd.
 * Returns null if invalid, empty, or outside cwd.
 */
export function resolveInsideWorkspace(rawPath, cwd) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) return null
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  const rootAbs = path.resolve(cwd)
  const targetAbs = path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.resolve(rootAbs, rawPath)
  const rel = path.relative(rootAbs, targetAbs)
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return {
    rootAbs,
    absPath: targetAbs,
    relPath: toPosixRel(rel),
  }
}

/** Extract target(s) and optional removed-source paths from tool arguments. */
export function extractMutationPaths(toolName, args) {
  if (!args || typeof args !== 'object') return { target: null, targets: [], sourceToUntrack: null }
  if (COPY_TOOLS.has(toolName)) {
    const target = firstString(args.to, args.destination, args.dest, args.path)
    return {
      target,
      targets: target ? [target] : [],
      sourceToUntrack: null,
    }
  }
  if (MOVE_TOOLS.has(toolName)) {
    const src = firstString(args.path, args.from, args.source)
    const dst = firstString(args.to, args.destination, args.dest)
    const target = dst ?? src
    return {
      target,
      targets: target ? [target] : [],
      sourceToUntrack: dst && src && dst !== src ? src : null,
    }
  }

  const targets = []
  const direct = firstString(args.path, args.file_path, args.target, args.file)
  if (direct) targets.push(direct)

  for (const listKey of ['files', 'paths', 'items', 'writes']) {
    if (Array.isArray(args[listKey])) {
      for (const item of args[listKey]) {
        if (typeof item === 'string' && item.trim()) {
          targets.push(item.trim())
        } else if (item && typeof item === 'object') {
          const p = firstString(item.path, item.file_path, item.target, item.file)
          if (p) targets.push(p)
        }
      }
    }
  }

  const deduped = Array.from(new Set(targets))
  return {
    target: deduped[0] ?? null,
    targets: deduped,
    sourceToUntrack: null,
  }
}

export function isToolResultError(result) {
  if (!result || typeof result !== 'object') return false
  if (result.isError === true || result.ok === false) return true
  const status = typeof result.status === 'string' ? result.status.toLowerCase() : ''
  return status === 'error' || status === 'rejected' || status === 'conflict' || status === 'failed'
}

export function extractRemovePath(args) {
  if (!args || typeof args !== 'object') return null
  return firstString(args.path, args.file_path, args.target, args.file)
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return null
}

function compilePatterns(list) {
  const out = []
  if (!Array.isArray(list)) return out
  for (const item of list) {
    if (item instanceof RegExp) {
      out.push(item)
    } else if (typeof item === 'string' && item.trim()) {
      try {
        out.push(new RegExp(item.trim(), 'i'))
      } catch {
        // Ignore invalid user regex
      }
    }
  }
  return out
}

export function normalizeConfig(rawConfig = {}) {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const scratchDir = typeof cfg.scratchDir === 'string' && cfg.scratchDir.trim()
    ? cfg.scratchDir.trim().replace(/^[./\\]+|[./\\]+$/g, '') || '.dsh-scratch'
    : '.dsh-scratch'
  const staleDaysRaw = Number(cfg.staleScratchDays)
  return {
    enabled: cfg.enabled !== false,
    guardMode: cfg.guardMode === 'strict' ? 'strict' : 'hint',
    scratchDir,
    autoCleanOnTurnStop: cfg.autoCleanOnTurnStop !== false,
    cleanScratchOnTurnStop: cfg.cleanScratchOnTurnStop === true,
    autoCleanOnDispose: cfg.autoCleanOnDispose !== false,
    autoSnapshotRoot: cfg.autoSnapshotRoot !== false,
    staleScratchDays: Number.isFinite(staleDaysRaw) && staleDaysRaw >= 0 ? staleDaysRaw : 7,
    injectPrompt: cfg.injectPrompt !== false,
    exposeTool: cfg.exposeTool !== false,
    tempPatterns: [...DEFAULT_TEMP_PATTERNS, ...compilePatterns(cfg.extraTempPatterns)],
    protectedPatterns: [...DEFAULT_PROTECTED_PATTERNS, ...compilePatterns(cfg.extraProtectedPaths)],
  }
}

export function isScratchPath(relPath, scratchDir) {
  const prefix = `${scratchDir}/`
  return relPath === scratchDir || relPath.startsWith(prefix)
}

export function isProtectedPath(relPath, config) {
  if (isScratchPath(relPath, config.scratchDir)) return false
  return config.protectedPatterns.some((re) => re.test(relPath))
}

export function isTempFile(relPath, config) {
  return config.tempPatterns.some((re) => re.test(relPath))
}

/**
 * True if the file is being created directly in the workspace root
 * with a temp-like name or one-off script/log extension.
 */
export function isRootSuspicious(relPath, config) {
  if (relPath.includes('/')) return false
  if (isProtectedPath(relPath, config)) return false
  if (isTempFile(relPath, config)) return true
  const base = path.posix.basename(relPath)
  return ROOT_SCRIPT_EXT.test(base) && /^(?:test|run|check|verify|demo|repro|fix|oneoff)[-_.]?/i.test(base)
}

export function classifyPath(absPath, cwd, config) {
  const insideWorkspace = isInsideDir(absPath, cwd)
  if (!insideWorkspace) {
    return {
      insideWorkspace: false,
      relPath: '',
      isRoot: false,
      inScratch: false,
      isProtected: false,
      isTempLike: false,
    }
  }
  const relPath = toPosixRel(cwd, absPath)
  const isRoot = !relPath.includes('/')
  const inScratch = isScratchPath(relPath, config.scratchDir)
  const protectedFlag = isProtectedPath(relPath, config)
  const tempLike = !protectedFlag && (isTempFile(relPath, config) || isRootSuspicious(relPath, config))
  return {
    insideWorkspace: true,
    relPath,
    isRoot,
    inScratch,
    isProtected: protectedFlag,
    isTempLike: tempLike,
  }
}
