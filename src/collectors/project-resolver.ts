// 项目归属解析器：将 Codex cwd / Orca workspace / Antigravity 文本启发式归一到规范 project_slug

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MAX_SLUG_LENGTH, type ProjectMeta } from '../types.ts'

export interface OrcaProjectRow {
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
  hidden?: boolean
}

export interface OrcaWorkspaceRow {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
}

export interface OrcaSessionRow {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  hostId: string
  branch: string | null
  createdAt: number | null
  updatedAt: number
  messageCount: number
  totalTokens: number
  running: boolean
}

export interface ProjectResolverOptions {
  listProjects?: () => Promise<{ projects: OrcaProjectRow[]; truncated?: boolean } | OrcaProjectRow[]>
  listWorkspaces?: () => Promise<{ workspaces: OrcaWorkspaceRow[]; truncated?: boolean } | OrcaWorkspaceRow[]>
  listSessions?: () => Promise<{ sessions: OrcaSessionRow[]; truncated?: boolean } | OrcaSessionRow[]>
  execGitCommonDir?: (cwd: string) => string | null
  homeDir?: string
  /** 启动时从磁盘 meta.json 恢复的既有项目绑定，保证跨重启同类同名项目 slug 稳定不变 */
  initialProjects?: ProjectMeta[]
}

export interface ActiveWorkspaceContext {
  workspaceId?: string
  displayName?: string
  branch?: string
}

/** 将项目名称转换为小写安全 slug（保留 ASCII 字母数字、-、_） */
export function slugifyProjectName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|-+$/g, '')
  return slug.length > MAX_SLUG_LENGTH ? withSlugSuffix(slug, shortHash(slug)) : slug
}

function normalizeFsPath(p: string): string {
  const trimmed = p.trim()
  if (!trimmed) return ''
  return path.resolve(trimmed)
}

function tryRealpath(p: string): string | null {
  try {
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

function shortHash(seed: string, length = 6): string {
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, length)
}

function withSlugSuffix(base: string, suffix: string): string {
  return base.slice(0, MAX_SLUG_LENGTH - suffix.length - 1) + '-' + suffix
}

function isSameProject(
  existing: ProjectMeta,
  projectId: string | null,
  repoRoot: string | null
): boolean {
  if (existing.orca_project_id && projectId) {
    return existing.orca_project_id === projectId
  }
  if (existing.repo_root && repoRoot && existing.repo_root !== repoRoot) {
    return false
  }
  return true
}

function isPathBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true
  return (
    ch === '/' ||
    ch === '\\' ||
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '"' ||
    ch === "'" ||
    ch === '`' ||
    ch === ')' ||
    ch === ']' ||
    ch === '}' ||
    ch === ',' ||
    ch === ';' ||
    ch === ':' ||
    ch === '#' ||
    ch === '>'
  )
}

function defaultExecGitCommonDir(cwd: string): string | null {
  try {
    if (!fs.existsSync(cwd)) return null
    const raw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000
    }).trim()
    if (!raw) return null
    const resolved = path.resolve(cwd, raw)
    return path.basename(resolved) === '.git' ? path.dirname(resolved) : resolved
  } catch {
    return null
  }
}

export class ProjectResolver {
  private readonly listProjects?: ProjectResolverOptions['listProjects']
  private readonly listWorkspaces?: ProjectResolverOptions['listWorkspaces']
  private readonly listSessions?: ProjectResolverOptions['listSessions']
  private readonly execGitCommonDir: (cwd: string) => string | null
  private readonly hasCustomGitResolver: boolean
  private readonly homeDir: string
  private readonly genericPaths: Set<string>

  private readonly liveWorkspaceIds = new Set<string>()
  private readonly liveProjects = new Set<string>()
  private readonly projectsBySlug = new Map<string, ProjectMeta>()
  private readonly projectsById = new Map<string, ProjectMeta>()
  private readonly repoRootToSlug = new Map<string, string>()
  private readonly pathToSlug = new Map<string, string>()
  private readonly workspaceIdToSlug = new Map<string, string>()
  private readonly workspaceNameToSlug = new Map<string, string | null>()
  private readonly sessionIdToSlug = new Map<string, string>()
  private readonly assignedSlugByProjectId = new Map<string, string>()
  private readonly assignedSlugByRepoRoot = new Map<string, string>()
  private readonly gitCommonDirCache = new Map<string, string | null>()
  private sortedPathEntries: Array<{ path: string; slug: string }> = []

  constructor(options: ProjectResolverOptions = {}) {
    this.listProjects = options.listProjects
    this.listWorkspaces = options.listWorkspaces
    this.listSessions = options.listSessions
    this.hasCustomGitResolver = typeof options.execGitCommonDir === 'function'
    this.execGitCommonDir = options.execGitCommonDir ?? defaultExecGitCommonDir
    this.homeDir = normalizeFsPath(options.homeDir ?? os.homedir())
    this.genericPaths = new Set(
      [
        '/',
        this.homeDir,
        path.dirname(this.homeDir),
        normalizeFsPath(os.tmpdir()),
        '/tmp',
        '/private/tmp',
        '/var',
        '/usr',
        '/etc'
      ].filter(Boolean)
    )
    if (Array.isArray(options.initialProjects)) {
      for (const meta of options.initialProjects) {
        const normRoot = meta.repo_root ? normalizeFsPath(meta.repo_root) : ''
        const seeded: ProjectMeta = {
          ...meta,
          repo_root: normRoot || null,
          worktree_paths: (meta.worktree_paths ?? []).map((p) => normalizeFsPath(p)).filter(Boolean)
        }
        this.registerProjectMeta(seeded, normRoot)
        for (const wt of seeded.worktree_paths) {
          this.pathToSlug.set(wt, seeded.slug)
        }
      }
      this.rebuildSortedPaths()
    }
  }

  /** 从 Orca Host API 刷新项目、工作区与会话映射；单个能力失败时优雅降级 */
  async refreshFromHost(): Promise<ProjectMeta[]> {
    const nowIso = new Date().toISOString()

    let projects: OrcaProjectRow[] = []
    let completeProjects = false
    if (this.listProjects) {
      try {
        const res = await this.listProjects()
        completeProjects = Array.isArray(res) || (Array.isArray(res?.projects) && !res.truncated)
        projects = Array.isArray(res) ? res : Array.isArray(res?.projects) ? res.projects : []
      } catch {
        projects = []
      }
    }

    let workspaces: OrcaWorkspaceRow[] = []
    if (this.listWorkspaces) {
      try {
        const res = await this.listWorkspaces()
        workspaces = Array.isArray(res) ? res : Array.isArray(res?.workspaces) ? res.workspaces : []
      } catch {
        workspaces = []
      }
    }

    let sessions: OrcaSessionRow[] = []
    if (this.listSessions) {
      try {
        const res = await this.listSessions()
        sessions = Array.isArray(res) ? res : Array.isArray(res?.sessions) ? res.sessions : []
      } catch {
        sessions = []
      }
    }

    this.liveWorkspaceIds.clear()
    this.liveProjects.clear()

    // 先处理已分配过稳定 slug 的项目，确保新增同名项目不会抢占既有项目的 slug
    const preparedProjects = projects.map((proj) => {
      const normPath = normalizeFsPath(proj.path)
      const gitRoot = proj.kind === 'git' && normPath ? this.resolveGitRepoRoot(normPath) : null
      const repoRoot = gitRoot ?? (normPath || null)
      const hasPrevious = Boolean(
        (proj.id && this.assignedSlugByProjectId.has(proj.id)) ||
          (repoRoot && this.assignedSlugByRepoRoot.has(repoRoot))
      )
      return { proj, normPath, repoRoot, hasPrevious }
    })

    const newlySeen = preparedProjects
      .filter((item) => !item.hasPrevious)
      .sort((a, b) => {
        const keyA = `${a.repoRoot ?? ''}\0${a.proj.id ?? ''}`
        const keyB = `${b.repoRoot ?? ''}\0${b.proj.id ?? ''}`
        return keyA.localeCompare(keyB)
      })
    const orderedProjects = [
      ...preparedProjects.filter((item) => item.hasPrevious),
      ...newlySeen
    ]

    for (const { proj, normPath, repoRoot } of orderedProjects) {
      const baseSlug =
        slugifyProjectName(proj.name) ||
        (repoRoot ? slugifyProjectName(path.basename(repoRoot)) : '') ||
        slugifyProjectName(proj.id)
      if (!baseSlug) continue

      const slug = this.allocateProjectSlug(baseSlug, proj.id || null, repoRoot)
      const existing = this.projectsBySlug.get(slug)
      if (completeProjects && existing?.repo_root && repoRoot && existing.repo_root !== repoRoot &&
          existing.orca_project_id === proj.id) {
        // 同一项目已经搬迁。删除仍指向它的旧根绑定，后续工作区快照可重新登记实际在用的路径。
        for (const old of [existing.repo_root, tryRealpath(existing.repo_root)]) {
          if (!old) continue
          if (this.repoRootToSlug.get(old) === slug) this.repoRootToSlug.delete(old)
          if (this.pathToSlug.get(old) === slug) this.pathToSlug.delete(old)
          if (this.assignedSlugByRepoRoot.get(old) === slug) this.assignedSlugByRepoRoot.delete(old)
        }
      }
      const worktreePaths = new Set<string>(existing?.worktree_paths ?? [])
      if (normPath && normPath !== repoRoot) {
        worktreePaths.add(normPath)
      }

      const meta: ProjectMeta = {
        slug,
        name: proj.name || existing?.name || slug,
        orca_project_id: proj.id || existing?.orca_project_id || null,
        repo_root: repoRoot ?? existing?.repo_root ?? null,
        worktree_paths: Array.from(worktreePaths),
        updated_at: nowIso
      }

      this.registerProjectMeta(meta, normPath)
      this.liveProjects.add(slug)
    }

    for (const ws of workspaces) {
      const normPath = normalizeFsPath(ws.path)
      let meta = ws.projectId ? this.projectsById.get(ws.projectId) : undefined
      let slug = meta?.slug ?? null

      if (!slug && normPath) {
        const gitRoot = ws.kind === 'worktree' ? this.resolveGitRepoRoot(normPath) : null
        if (gitRoot && this.repoRootToSlug.has(gitRoot)) {
          slug = this.repoRootToSlug.get(gitRoot) ?? null
          if (slug) meta = this.projectsBySlug.get(slug)
        } else if (gitRoot) {
          const derived = slugifyProjectName(ws.project || path.basename(gitRoot))
          if (derived) {
            slug = this.allocateProjectSlug(derived, ws.projectId ?? null, gitRoot)
            meta = this.projectsBySlug.get(slug)
            if (!meta) {
              meta = {
                slug,
                name: ws.project || path.basename(gitRoot),
                orca_project_id: ws.projectId ?? null,
                repo_root: gitRoot,
                worktree_paths: [],
                updated_at: nowIso
              }
              this.registerProjectMeta(meta, gitRoot)
            }
          }
        }
      }

      if (!slug && ws.project) {
        const byProjectName = slugifyProjectName(ws.project)
        if (byProjectName) {
          const candidateRoot = normPath || null
          slug = this.allocateProjectSlug(byProjectName, ws.projectId ?? null, candidateRoot)
          meta = this.projectsBySlug.get(slug)
          if (!meta) {
            meta = {
              slug,
              name: ws.project,
              orca_project_id: ws.projectId ?? null,
              repo_root: candidateRoot,
              worktree_paths: [],
              updated_at: nowIso
            }
            this.registerProjectMeta(meta, normPath)
          }
        }
      }

      if (!slug && normPath && !this.isGenericPath(normPath)) {
        const byPath = slugifyProjectName(path.basename(normPath))
        if (byPath) {
          slug = this.allocateProjectSlug(byPath, ws.projectId ?? null, normPath)
          meta = this.projectsBySlug.get(slug)
          if (!meta) {
            meta = {
              slug,
              name: ws.name || path.basename(normPath),
              orca_project_id: ws.projectId ?? null,
              repo_root: normPath,
              worktree_paths: [],
              updated_at: nowIso
            }
            this.registerProjectMeta(meta, normPath)
          }
        }
      }

      if (!slug) continue
      if (meta?.orca_project_id === ws.projectId) this.liveProjects.add(slug)

      if (meta && normPath && normPath !== meta.repo_root && !meta.worktree_paths.includes(normPath)) {
        meta.worktree_paths.push(normPath)
      }
      if (ws.id) {
        this.liveWorkspaceIds.add(ws.id)
        this.workspaceIdToSlug.set(ws.id, slug)
      }
      if (ws.name) {
        const key = ws.name.trim().toLowerCase()
        if (!this.workspaceNameToSlug.has(key)) {
          this.workspaceNameToSlug.set(key, slug)
        } else if (this.workspaceNameToSlug.get(key) !== slug) {
          // 多个不同项目共享同名工作区时标记为歧义，避免 displayName 误归属
          this.workspaceNameToSlug.set(key, null)
        }
      }
      if (normPath) {
        this.pathToSlug.set(normPath, slug)
      }
    }

    for (const session of sessions) {
      if (!session.sessionId || !session.workspaceId) continue
      const slug = this.workspaceIdToSlug.get(session.workspaceId)
      if (slug) {
        this.sessionIdToSlug.set(session.sessionId, slug)
      }
    }

    this.rebuildSortedPaths()
    return this.getKnownProjects()
  }

  /** 根据 Orca 已知会话 ID 直接解析规范 project_slug（零猜测） */
  resolveBySessionId(sessionId: string): string | null {
    const trimmed = sessionId?.trim()
    if (!trimmed) return null
    return this.sessionIdToSlug.get(trimmed) ?? null
  }

  /** 根据 sessionId 与 cwd 解析规范 project_slug */
  resolveForCwd(cwd: string | null, sessionId?: string | null): string | null {
    if (sessionId) {
      const bySession = this.resolveBySessionId(sessionId)
      if (bySession) return bySession
    }

    if (!cwd || !cwd.trim()) return null
    const norm = normalizeFsPath(cwd)
    if (!norm) return null

    // 1. 优先匹配已知 Orca 项目与工作区（最长路径前缀优先）
    for (const entry of this.sortedPathEntries) {
      if (norm === entry.path || norm.startsWith(`${entry.path}${path.sep}`)) {
        return entry.slug
      }
    }

    const real = tryRealpath(norm)
    if (real && real !== norm) {
      const entry = this.sortedPathEntries.find(e => real === e.path || real.startsWith(e.path + path.sep))
      if (entry) return entry.slug
    }
    // 2. 通过 git common-dir 归一 worktree 到主仓库
    const gitRoot = this.resolveGitRepoRoot(norm)
    if (gitRoot) {
      const knownByGit = this.repoRootToSlug.get(gitRoot) ?? this.pathToSlug.get(gitRoot)
      if (knownByGit) return knownByGit
      if (!this.isGenericPath(gitRoot)) {
        const gitSlug = slugifyProjectName(path.basename(gitRoot))
        if (gitSlug) return this.disambiguateUnregisteredSlug(gitSlug, gitRoot)
      }
    }

    // 3. 退化到具体项目目录 basename（跳过根路径与通用目录）
    if (this.isGenericPath(norm)) return null
    const fallback = slugifyProjectName(path.basename(norm))
    return fallback ? this.disambiguateUnregisteredSlug(fallback, norm) : null
  }

  /**
   * 根据单条路径线索（如 Antigravity Active Workspaces / tool_calls 参数）匹配已知项目：
   * - 优先匹配已登记项目/工作区路径（最长前缀）
   * - 若路径或其父目录落在 git worktree 内（如 ~/.gemini/antigravity/worktrees/...），通过 git common-dir 归一到已知主仓库
   * - 绝不为 /tmp、通用根目录或未登记路径虚构假项目 slug
   */
  guessProjectFromPath(rawPath: string): string | null {
    const trimmed = rawPath?.trim()
    if (!trimmed) return null

    let expanded = trimmed
    if (trimmed === '~') return null
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      expanded = path.join(this.homeDir, trimmed.slice(2))
    } else if (!path.isAbsolute(trimmed)) {
      return null
    }

    const norm = normalizeFsPath(expanded)
    if (!norm || this.isGenericPath(norm)) return null

    const matchKnown = (target: string): string | null => {
      if (!target || this.isGenericPath(target)) return null
      const exact = this.pathToSlug.get(target)
      if (exact) return exact
      for (const entry of this.sortedPathEntries) {
        if (target === entry.path || target.startsWith(`${entry.path}${path.sep}`)) {
          return entry.slug
        }
      }
      return null
    }

    const direct = matchKnown(norm)
    if (direct) return direct

    const realNorm = tryRealpath(norm)
    if (realNorm && realNorm !== norm) {
      const byReal = matchKnown(realNorm)
      if (byReal) return byReal
    }

    // 解析可用于 git common-dir 检测的目录（文件取其父目录；仅在目录存在或单测自定义 git 解析器时探测）
    const candidateDirs: string[] = []
    let statOk = false
    try {
      const st = fs.statSync(norm)
      statOk = true
      candidateDirs.push(st.isDirectory() ? norm : path.dirname(norm))
    } catch {
      const parent = path.dirname(norm)
      if (parent && parent !== norm) {
        try {
          if (fs.statSync(parent).isDirectory()) {
            statOk = true
            candidateDirs.push(parent)
          }
        } catch {
          // 路径与父目录均不存在于磁盘
        }
      }
    }
    if (!statOk && this.hasCustomGitResolver) {
      candidateDirs.push(norm)
      const parent = path.dirname(norm)
      if (parent && parent !== norm) {
        candidateDirs.push(parent)
      }
    }

    for (const dir of candidateDirs) {
      if (!dir || this.isGenericPath(dir)) continue
      const gitRoot = this.resolveGitRepoRoot(dir)
      if (!gitRoot || this.isGenericPath(gitRoot)) continue
      const known =
        this.repoRootToSlug.get(gitRoot) ?? this.pathToSlug.get(gitRoot) ?? matchKnown(gitRoot)
      if (known) return known
      const realGitRoot = tryRealpath(gitRoot)
      if (realGitRoot && realGitRoot !== gitRoot) {
        const knownReal =
          this.repoRootToSlug.get(realGitRoot) ??
          this.pathToSlug.get(realGitRoot) ??
          matchKnown(realGitRoot)
        if (knownReal) return knownReal
      }
    }

    return null
  }

  /** 对无 cwd 的 Antigravity 日志正文做保守路径启发式匹配；无高置信匹配返回 null */
  guessProjectFromText(text: string, hints: string[] = []): string | null {
    const matches = new Set<string>()
    for (const hint of hints) {
      const slug = this.guessProjectFromPath(hint)
      if (slug) matches.add(slug)
    }
    // 同一位置仅取最长的已知路径，独立的路径出现位置则共同参与消歧。
    const positions = new Set<number>()
    for (const entry of this.sortedPathEntries) {
      let idx = text.indexOf(entry.path)
      while (idx !== -1) {
        if (!positions.has(idx) && (idx === 0 || /[\s"'`(\[{:=>]/u.test(text[idx - 1])) &&
            isPathBoundaryChar(text[idx + entry.path.length])) {
          positions.add(idx)
          matches.add(entry.slug)
        }
        idx = text.indexOf(entry.path, idx + 1)
      }
    }
    return matches.size === 1 ? [...matches][0] : null
  }

  /** 将 Orca workspace.readContext() 映射到规范 project_slug */
  resolveActiveWorkspaceProject(context: ActiveWorkspaceContext | null): string | null {
    if (!context) return null

    if (context.workspaceId) {
      const byId =
        this.workspaceIdToSlug.get(context.workspaceId) ??
        this.projectsById.get(context.workspaceId)?.slug
      if (byId) return byId
    }

    if (context.displayName) {
      const lower = context.displayName.trim().toLowerCase()
      const byWsName = this.workspaceNameToSlug.get(lower)
      if (byWsName) return byWsName

      // 若存在多个同名项目，displayName 无法消歧时不做猜测，仅在名称唯一或精确命中消歧后 slug 时返回
      const nameMatches: ProjectMeta[] = []
      for (const meta of this.projectsBySlug.values()) {
        if (meta.name.trim().toLowerCase() === lower) {
          nameMatches.push(meta)
        }
      }
      if (nameMatches.length === 1) {
        return nameMatches[0].slug
      }
      if (nameMatches.length > 1) {
        return null
      }

      const slugged = slugifyProjectName(context.displayName)
      if (slugged && this.projectsBySlug.has(slugged)) {
        return slugged
      }
    }

    return null
  }

  isLiveWorkspace(id: string): boolean {
    return this.liveWorkspaceIds.has(id)
  }

  getKnownProjects(liveOnly = false): ProjectMeta[] {
    return Array.from(this.projectsBySlug.values()).filter(meta => !liveOnly || this.liveProjects.has(meta.slug)).map((meta) => ({
      ...meta,
      worktree_paths: [...meta.worktree_paths]
    }))
  }

  private allocateProjectSlug(
    baseSlug: string,
    projectId: string | null,
    repoRoot: string | null
  ): string {
    const previous =
      (projectId ? this.assignedSlugByProjectId.get(projectId) : undefined) ??
      (repoRoot ? this.assignedSlugByRepoRoot.get(repoRoot) : undefined)
    if (previous) {
      const existing = this.projectsBySlug.get(previous)
      if (!existing || isSameProject(existing, projectId, repoRoot)) {
        return previous
      }
    }

    const existingBase = this.projectsBySlug.get(baseSlug)
    if (baseSlug !== 'personal' && (!existingBase || isSameProject(existingBase, projectId, repoRoot))) {
      return baseSlug
    }

    // 发生同名冲突：基于稳定的 normalizedRepoRoot || projectId 生成 6 位 SHA-256 后缀消歧
    const seed = repoRoot || projectId || baseSlug
    for (const hashLen of [6, 8, 12, 16]) {
      const candidate = withSlugSuffix(baseSlug, shortHash(seed, hashLen))
      const existing = this.projectsBySlug.get(candidate)
      if (!existing || isSameProject(existing, projectId, repoRoot)) {
        return candidate
      }
    }

    let counter = 2
    while (true) {
      const candidate = withSlugSuffix(baseSlug, shortHash(seed, 6) + '-' + counter)
      const existing = this.projectsBySlug.get(candidate)
      if (!existing || isSameProject(existing, projectId, repoRoot)) {
        return candidate
      }
      counter += 1
    }
  }

  private registerProjectMeta(meta: ProjectMeta, normPath: string): void {
    this.projectsBySlug.set(meta.slug, meta)
    if (meta.orca_project_id) {
      this.projectsById.set(meta.orca_project_id, meta)
      this.assignedSlugByProjectId.set(meta.orca_project_id, meta.slug)
    }
    if (meta.repo_root) {
      this.repoRootToSlug.set(meta.repo_root, meta.slug)
      this.pathToSlug.set(meta.repo_root, meta.slug)
      this.assignedSlugByRepoRoot.set(meta.repo_root, meta.slug)
      const realRoot = tryRealpath(meta.repo_root)
      if (realRoot && realRoot !== meta.repo_root && !this.isGenericPath(realRoot)) {
        this.repoRootToSlug.set(realRoot, meta.slug)
        this.pathToSlug.set(realRoot, meta.slug)
      }
    }
    if (normPath) {
      this.pathToSlug.set(normPath, meta.slug)
      const realNorm = tryRealpath(normPath)
      if (realNorm && realNorm !== normPath && !this.isGenericPath(realNorm)) {
        this.pathToSlug.set(realNorm, meta.slug)
      }
    }
  }

  private disambiguateUnregisteredSlug(baseSlug: string, targetPath: string): string {
    const existing = this.projectsBySlug.get(baseSlug)
    if (baseSlug !== 'personal' && (!existing || !existing.repo_root || existing.repo_root === targetPath)) {
      return baseSlug
    }
    return withSlugSuffix(baseSlug, shortHash(targetPath, 6))
  }

  private resolveGitRepoRoot(cwd: string): string | null {
    if (this.gitCommonDirCache.has(cwd)) {
      return this.gitCommonDirCache.get(cwd) ?? null
    }
    let resolved: string | null = null
    try {
      const raw = this.execGitCommonDir(cwd)
      if (raw && raw.trim()) {
        const abs = path.resolve(cwd, raw.trim())
        resolved = path.basename(abs) === '.git' ? path.dirname(abs) : abs
      }
    } catch {
      resolved = null
    }
    if (this.gitCommonDirCache.size >= 1024) this.gitCommonDirCache.delete(this.gitCommonDirCache.keys().next().value!)
    this.gitCommonDirCache.set(cwd, resolved)
    return resolved
  }

  private isGenericPath(normPath: string): boolean {
    if (!normPath) return true
    if (this.genericPaths.has(normPath)) return true
    const parsed = path.parse(normPath)
    return parsed.root === normPath
  }

  private rebuildSortedPaths(): void {
    const entries: Array<{ path: string; slug: string }> = []
    for (const [p, slug] of this.pathToSlug.entries()) {
      if (p && !this.isGenericPath(p)) {
        entries.push({ path: p, slug })
      }
    }
    entries.sort((a, b) => b.path.length - a.path.length)
    this.sortedPathEntries = entries
  }
}
