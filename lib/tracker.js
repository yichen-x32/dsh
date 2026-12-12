import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { classifyPath, isInsideDir, toPosixRel } from './guard.js'

function isEmptyDir(dirPath) {
  try {
    return readdirSync(dirPath).length === 0
  } catch {
    return false
  }
}

function removeEmptyParents(startDir, stopDir) {
  let current = startDir
  while (current && current !== stopDir && isInsideDir(current, stopDir)) {
    if (!isEmptyDir(current)) break
    try {
      rmSync(current, { recursive: false, force: true })
    } catch {
      break
    }
    current = path.dirname(current)
  }
}

function shortSessionId(sessionId) {
  const safe = String(sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_')
  return safe.slice(0, 24) || 'default'
}

const MANIFEST_FILE = '.tidy-manifest.json'

export class WorkspaceTracker {
  constructor(config) {
    this.config = config
    this.sessions = new Map()
    this.pendingCalls = new Map()
  }

  updateConfig(config) {
    this.config = config
  }

  getScratchRelDir(sessionId) {
    return `${this.config.scratchDir}/${shortSessionId(sessionId)}`
  }

  getScratchAbsDir(cwd, sessionId) {
    return path.resolve(cwd, this.config.scratchDir, shortSessionId(sessionId))
  }

  getManifestPath(cwd, sessionId) {
    return path.join(this.getScratchAbsDir(cwd, sessionId), MANIFEST_FILE)
  }

  _loadManifest(sessionId, cwd) {
    const manifestPath = this.getManifestPath(cwd, sessionId)
    if (!existsSync(manifestPath)) return null
    try {
      const raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.records)) return null
      return raw
    } catch {
      return null
    }
  }

  _saveManifest(session) {
    if (!session || !session.cwd) return
    const scratchAbs = this.getScratchAbsDir(session.cwd, session.sessionId)
    const manifestPath = path.join(scratchAbs, MANIFEST_FILE)
    if (session.records.size === 0) {
      if (existsSync(manifestPath)) {
        try {
          unlinkSync(manifestPath)
        } catch {
          // ignore
        }
        removeEmptyParents(scratchAbs, path.resolve(session.cwd, this.config.scratchDir))
      }
      return
    }
    try {
      mkdirSync(scratchAbs, { recursive: true })
      const payload = {
        sessionId: session.sessionId,
        cwd: session.cwd,
        updatedAt: Date.now(),
        records: Array.from(session.records.values()),
      }
      writeFileSync(manifestPath, JSON.stringify(payload, null, 2), 'utf8')
    } catch {
      // best effort
    }
  }

  getSession(sessionId, cwd = '') {
    let session = this.sessions.get(sessionId)
    if (!session) {
      session = {
        sessionId,
        cwd,
        records: new Map(),
        hintedPaths: new Set(),
        rootSnapshot: null,
        createdAt: Date.now(),
      }
      if (cwd) {
        const saved = this._loadManifest(sessionId, cwd)
        if (saved) {
          for (const rec of saved.records) {
            if (rec && typeof rec.relPath === 'string' && typeof rec.absPath === 'string') {
              session.records.set(rec.relPath, rec)
            }
          }
        }
      }
      this.sessions.set(sessionId, session)
    } else if (cwd && !session.cwd) {
      session.cwd = cwd
      const saved = this._loadManifest(sessionId, cwd)
      if (saved) {
        for (const rec of saved.records) {
          if (rec && typeof rec.relPath === 'string' && !session.records.has(rec.relPath)) {
            session.records.set(rec.relPath, rec)
          }
        }
      }
    }
    return session
  }

  setPendingCall(callId, payload) {
    if (!callId) return
    this.pruneExpiredPending()
    this.pendingCalls.set(callId, { ...payload, createdAt: Date.now() })
  }

  takePendingCall(callId) {
    if (!callId) return null
    const val = this.pendingCalls.get(callId) ?? null
    this.pendingCalls.delete(callId)
    return val
  }

  pruneExpiredPending(maxAgeMs = 15 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs
    for (const [key, entry] of this.pendingCalls.entries()) {
      if ((entry?.createdAt ?? 0) < cutoff) {
        this.pendingCalls.delete(key)
      }
    }
  }

  hasHinted(sessionId, relPath) {
    const session = this.sessions.get(sessionId)
    return Boolean(session?.hintedPaths.has(relPath))
  }

  markHinted(sessionId, relPath) {
    const session = this.sessions.get(sessionId)
    if (session && relPath) {
      session.hintedPaths.add(relPath)
    }
  }

  snapshotRoot(sessionId, cwd) {
    if (!cwd || !this.config.autoSnapshotRoot) return null
    const session = this.getSession(sessionId, cwd)
    try {
      const entries = readdirSync(cwd, { withFileTypes: true })
      const names = new Set()
      for (const entry of entries) {
        if (entry.isFile()) names.add(entry.name)
      }
      session.rootSnapshot = names
      return names
    } catch {
      return null
    }
  }

  reconcileRootSnapshot(sessionId, cwd) {
    if (!cwd || !this.config.autoSnapshotRoot) return []
    const session = this.getSession(sessionId, cwd)
    if (!session.rootSnapshot) {
      this.snapshotRoot(sessionId, cwd)
      return []
    }
    const newlyTracked = []
    try {
      const entries = readdirSync(cwd, { withFileTypes: true })
      const currentFiles = new Set()
      for (const entry of entries) {
        if (!entry.isFile()) continue
        currentFiles.add(entry.name)
        if (session.rootSnapshot.has(entry.name)) continue
        const absPath = path.resolve(cwd, entry.name)
        const cls = classifyPath(absPath, cwd, this.config)
        if (!cls.insideWorkspace || cls.isProtected || !cls.isTempLike) continue
        if (!session.records.has(cls.relPath)) {
          const rec = this.registerCreatedFile({
            sessionId,
            cwd,
            absPath,
            toolName: 'exec:snapshot',
          })
          if (rec) newlyTracked.push(rec)
        }
      }
      session.rootSnapshot = currentFiles
    } catch {
      // ignore
    }
    return newlyTracked
  }

  registerCreatedFile({ sessionId, cwd, absPath, toolName }) {
    const session = this.getSession(sessionId, cwd)
    const cls = classifyPath(absPath, cwd, this.config)
    if (!cls.insideWorkspace || cls.isProtected) {
      return null
    }
    if (path.basename(absPath) === MANIFEST_FILE) {
      return null
    }

    const existing = session.records.get(cls.relPath)
    if (existing) {
      existing.updatedAt = Date.now()
      existing.toolName = toolName
      this._saveManifest(session)
      return existing
    }

    const kind = cls.inScratch
      ? 'scratch'
      : cls.isRoot && cls.isTempLike
        ? 'root-temp'
        : cls.isTempLike
          ? 'temp'
          : 'workspace'

    const autoClean =
      kind === 'root-temp'
        ? this.config.autoCleanOnTurnStop
        : kind === 'scratch'
          ? this.config.cleanScratchOnTurnStop
          : false

    const record = {
      relPath: cls.relPath,
      absPath,
      kind,
      kept: false,
      autoClean,
      toolName,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    session.records.set(cls.relPath, record)
    this._saveManifest(session)
    return record
  }

  untrackPath(sessionId, cwd, absPath) {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    const relPath = toPosixRel(cwd, absPath)
    const deleted = session.records.delete(relPath)
    if (deleted) this._saveManifest(session)
    return deleted
  }

  markKept(sessionId, cwd, inputPath) {
    const session = this.getSession(sessionId, cwd)
    const absPath = path.isAbsolute(inputPath) ? path.resolve(inputPath) : path.resolve(cwd, inputPath)
    const relPath = toPosixRel(cwd, absPath)
    const record = session.records.get(relPath)
    if (record) {
      record.kept = true
      record.autoClean = false
      record.updatedAt = Date.now()
      this._saveManifest(session)
      return { found: true, record }
    }
    if (existsSync(absPath) && isInsideDir(absPath, cwd)) {
      const created = {
        relPath,
        absPath,
        kind: 'workspace',
        kept: true,
        autoClean: false,
        toolName: 'workspace_tidy',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      session.records.set(relPath, created)
      this._saveManifest(session)
      return { found: true, record: created }
    }
    return { found: false, relPath }
  }

  getStatus(sessionId, cwd = '') {
    const session = cwd ? this.getSession(sessionId, cwd) : this.sessions.get(sessionId)
    const files = session ? Array.from(session.records.values()) : []
    return {
      scratchDir: this.getScratchRelDir(sessionId),
      total: files.length,
      files: files.map((f) => ({
        path: f.relPath,
        kind: f.kind,
        kept: f.kept,
        autoClean: f.autoClean,
        exists: existsSync(f.absPath),
        toolName: f.toolName,
      })),
    }
  }

  scanWorkspace(cwd) {
    const rootTempFiles = []
    const scratchDirs = []
    if (!cwd || !existsSync(cwd)) {
      return { rootTempFiles, scratchDirs }
    }

    try {
      const entries = readdirSync(cwd, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const absPath = path.resolve(cwd, entry.name)
        const cls = classifyPath(absPath, cwd, this.config)
        if (cls.isTempLike && !cls.isProtected) {
          let bytes = 0
          try {
            bytes = statSync(absPath).size
          } catch {
            // ignore
          }
          rootTempFiles.push({ path: cls.relPath, bytes })
        }
      }
    } catch {
      // ignore
    }

    const scratchRootAbs = path.resolve(cwd, this.config.scratchDir)
    if (existsSync(scratchRootAbs)) {
      try {
        const dirs = readdirSync(scratchRootAbs, { withFileTypes: true })
        for (const d of dirs) {
          if (!d.isDirectory()) continue
          const dirAbs = path.join(scratchRootAbs, d.name)
          let mtimeMs = 0
          let fileCount = 0
          try {
            mtimeMs = statSync(dirAbs).mtimeMs
            fileCount = readdirSync(dirAbs).filter((n) => n !== MANIFEST_FILE).length
          } catch {
            // ignore
          }
          scratchDirs.push({
            path: `${this.config.scratchDir}/${d.name}`,
            fileCount,
            ageDays: Math.floor((Date.now() - mtimeMs) / 86400000),
          })
        }
      } catch {
        // ignore
      }
    }

    return { rootTempFiles, scratchDirs }
  }

  pruneStaleScratch(cwd, staleDays = this.config.staleScratchDays) {
    if (!cwd || !Number.isFinite(staleDays) || staleDays <= 0) return []
    const scratchRootAbs = path.resolve(cwd, this.config.scratchDir)
    if (!existsSync(scratchRootAbs)) return []

    const cutoff = Date.now() - staleDays * 86400000
    const removedDirs = []
    try {
      const entries = readdirSync(scratchRootAbs, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const dirAbs = path.join(scratchRootAbs, entry.name)
        try {
          const st = statSync(dirAbs)
          if (st.mtimeMs < cutoff) {
            rmSync(dirAbs, { recursive: true, force: true })
            removedDirs.push(`${this.config.scratchDir}/${entry.name}`)
          }
        } catch {
          // ignore
        }
      }
      if (isEmptyDir(scratchRootAbs)) {
        rmSync(scratchRootAbs, { recursive: false, force: true })
      }
    } catch {
      // ignore
    }
    return removedDirs
  }

  cleanRecords(sessionId, cwd, { mode = 'turn-stop', targetPath = '' } = {}) {
    const session = cwd ? this.getSession(sessionId, cwd) : this.sessions.get(sessionId)
    if (!session) return { removed: [], skipped: [] }

    const effectiveCwd = cwd || session.cwd
    const removed = []
    const skipped = []

    const normalizedTarget = targetPath
      ? toPosixRel(
          effectiveCwd,
          path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(effectiveCwd, targetPath),
        )
      : ''

    for (const [relPath, rec] of Array.from(session.records.entries())) {
      if (normalizedTarget && relPath !== normalizedTarget) continue
      if (rec.kept && !normalizedTarget) {
        skipped.push({ path: relPath, reason: 'kept' })
        continue
      }

      const shouldClean =
        mode === 'manual'
          ? !rec.kept || Boolean(normalizedTarget)
          : mode === 'dispose'
            ? !rec.kept && (rec.kind === 'scratch' || rec.autoClean)
            : rec.autoClean

      if (!shouldClean) continue

      if (!existsSync(rec.absPath)) {
        session.records.delete(relPath)
        continue
      }

      try {
        const st = statSync(rec.absPath)
        if (st.isDirectory()) {
          rmSync(rec.absPath, { recursive: true, force: true })
        } else {
          unlinkSync(rec.absPath)
          if (effectiveCwd) {
            removeEmptyParents(path.dirname(rec.absPath), effectiveCwd)
          }
        }
        session.records.delete(relPath)
        removed.push(relPath)
      } catch (err) {
        skipped.push({ path: relPath, reason: err?.message || 'unlink_failed' })
      }
    }

    if (mode === 'dispose' && this.config.autoCleanOnDispose && effectiveCwd) {
      const scratchAbs = this.getScratchAbsDir(effectiveCwd, sessionId)
      if (existsSync(scratchAbs)) {
        const hasKeptInside = Array.from(session.records.values()).some(
          (rec) => rec.kept && isInsideDir(rec.absPath, scratchAbs),
        )
        if (!hasKeptInside) {
          try {
            rmSync(scratchAbs, { recursive: true, force: true })
            const scratchRoot = path.resolve(effectiveCwd, this.config.scratchDir)
            if (isEmptyDir(scratchRoot)) {
              rmSync(scratchRoot, { recursive: false, force: true })
            }
          } catch {
            // ignore
          }
        }
      }
    }

    this._saveManifest(session)
    return { removed, skipped }
  }

  disposeSession(sessionId, cwd = '') {
    const res = this.cleanRecords(sessionId, cwd, { mode: 'dispose' })
    this.sessions.delete(sessionId)
    return res
  }
}
