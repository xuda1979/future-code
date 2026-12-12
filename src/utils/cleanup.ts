import * as fs from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { logEvent } from '../services/analytics/index.js'
import { CACHE_PATHS } from './cachePaths.js'
import { logForDebugging } from './debug.js'
import { getFutureConfigHomeDir } from './envUtils.js'
import { type FsOperations, getFsImplementation } from './fsOperations.js'
import { cleanupOldImageCaches } from './imageStore.js'
import * as lockfile from './lockfile.js'
import { logError } from './log.js'
import { cleanupOldVersions } from './nativeInstaller/index.js'
import { cleanupOldPastes } from './pasteStore.js'
import { getProjectsDir } from './sessionStorage.js'
import { getSettingsWithAllErrors } from './settings/allErrors.js'
import {
  getSettings_DEPRECATED,
  rawSettingsContainsKey,
} from './settings/settings.js'
import { TOOL_RESULTS_SUBDIR } from './toolResultStorage.js'
import { cleanupStaleAgentWorktrees } from './worktree.js'

const DEFAULT_CLEANUP_PERIOD_DAYS = 30

function getCutoffDate(): Date {
  const settings = getSettings_DEPRECATED() || {}
  const cleanupPeriodDays =
    settings.cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS
  const cleanupPeriodMs = cleanupPeriodDays * 24 * 60 * 60 * 1000
  return new Date(Date.now() - cleanupPeriodMs)
}

export type CleanupResult = {
  messages: number
  errors: number
}

export function addCleanupResults(
  a: CleanupResult,
  b: CleanupResult,
): CleanupResult {
  return {
    messages: a.messages + b.messages,
    errors: a.errors + b.errors,
  }
}

export function convertFileNameToDate(filename: string): Date {
  const isoStr = filename
    .split('.')[0]!
    .replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/, 'T$1:$2:$3.$4Z')
  return new Date(isoStr)
}

async function cleanupOldFilesInDirectory(
  dirPath: string,
  cutoffDate: Date,
  isMessagePath: boolean,
): Promise<CleanupResult> {
  const result: CleanupResult = { messages: 0, errors: 0 }

  try {
    const files = await getFsImplementation().readdir(dirPath)

    for (const file of files) {
      try {
        // Convert filename format where all ':.' were replaced with '-'
        const timestamp = convertFileNameToDate(file.name)
        if (timestamp < cutoffDate) {
          await getFsImplementation().unlink(join(dirPath, file.name))
          // Increment the appropriate counter
          if (isMessagePath) {
            result.messages++
          } else {
            result.errors++
          }
        }
      } catch (error) {
        // Log but continue processing other files
        logError(error as Error)
      }
    }
  } catch (error: unknown) {
    // Ignore if directory doesn't exist
    if (error instanceof Error && 'code' in error && error.code !== 'ENOENT') {
      logError(error)
    }
  }

  return result
}

export async function cleanupOldMessageFiles(): Promise<CleanupResult> {
  const fsImpl = getFsImplementation()
  const cutoffDate = getCutoffDate()
  let result: CleanupResult = { messages: 0, errors: 0 }

  // Sweep every per-project cache directory, not only the current project's.
  // A per-project sweep that only visits the current project leaves error logs
  // and mcp-logs in *abandoned* project dirs unpruned forever — one cache
  // subdir is created per distinct cwd ever used, so this grows without bound
  // (observed: 429 stale mcp-log files across several abandoned project dirs).
  // Filenames carry the log timestamp, so pruning is date-based and does not
  // depend on dir mtime.
  try {
    let projectDirents
    try {
      projectDirents = await fsImpl.readdir(CACHE_PATHS.baseCache())
    } catch {
      return result
    }

    for (const projectDirent of projectDirents) {
      if (!projectDirent.isDirectory()) continue
      const projectDir = join(CACHE_PATHS.baseCache(), projectDirent.name)

      result = addCleanupResults(
        result,
        await cleanupOldFilesInDirectory(
          join(projectDir, 'errors'),
          cutoffDate,
          false,
        ),
      )

      let logDirents
      try {
        logDirents = await fsImpl.readdir(projectDir)
      } catch {
        continue
      }
      const mcpLogDirs = logDirents
        .filter(
          dirent => dirent.isDirectory() && dirent.name.startsWith('mcp-logs-'),
        )
        .map(dirent => join(projectDir, dirent.name))

      for (const mcpLogDir of mcpLogDirs) {
        result = addCleanupResults(
          result,
          await cleanupOldFilesInDirectory(mcpLogDir, cutoffDate, true),
        )
        await tryRmdir(mcpLogDir, fsImpl)
      }
      await tryRmdir(join(projectDir, 'errors'), fsImpl)
      await tryRmdir(projectDir, fsImpl)
    }
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code !== 'ENOENT') {
      logError(error)
    }
  }

  return result
}

async function unlinkIfOld(
  filePath: string,
  cutoffDate: Date,
  fsImpl: FsOperations,
): Promise<boolean> {
  const stats = await fsImpl.stat(filePath)
  if (stats.mtime < cutoffDate) {
    await fsImpl.unlink(filePath)
    return true
  }
  return false
}

async function tryRmdir(dirPath: string, fsImpl: FsOperations): Promise<void> {
  try {
    await fsImpl.rmdir(dirPath)
  } catch {
    // not empty / doesn't exist
  }
}

/**
 * Prune old files inside a session's subagents/ directory. Subagent transcripts
 * and their .meta.json sidecars live at
 *   <project>/<session>/subagents/[<group>/]agent-<id>.{jsonl,meta.json}
 * and were previously never visited by cleanupOldSessionFiles, so they
 * accumulated without bound (observed: ~600 files 8-11 days past the 30-day
 * cutoff). Returns the number of removed files; increments result.errors on
 * per-file failures.
 */
async function cleanupSubagentFiles(
  sessionDir: string,
  cutoffDate: Date,
  fsImpl: FsOperations,
  result: CleanupResult,
): Promise<void> {
  async function unlinkStaleIn(dir: string): Promise<void> {
    let entries
    try {
      entries = await fsImpl.readdir(dir)
    } catch {
      return // no such directory
    }
    for (const entry of entries) {
      const entryPath = join(dir, entry.name)
      if (entry.isFile()) {
        try {
          if (await unlinkIfOld(entryPath, cutoffDate, fsImpl)) {
            result.messages++
          }
        } catch {
          result.errors++
        }
      } else if (entry.isDirectory()) {
        // Optional transcript grouping subdir under subagents/
        await unlinkStaleIn(entryPath)
        await tryRmdir(entryPath, fsImpl)
      }
    }
  }

  const subagentsDir = join(sessionDir, 'subagents')
  await unlinkStaleIn(subagentsDir)
  await tryRmdir(subagentsDir, fsImpl)
}

export async function cleanupOldSessionFiles(): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  const projectsDir = getProjectsDir()
  const fsImpl = getFsImplementation()

  let projectDirents
  try {
    projectDirents = await fsImpl.readdir(projectsDir)
  } catch {
    return result
  }

  for (const projectDirent of projectDirents) {
    if (!projectDirent.isDirectory()) continue
    const projectDir = join(projectsDir, projectDirent.name)

    // Single readdir per project directory — partition into files and session dirs
    let entries
    try {
      entries = await fsImpl.readdir(projectDir)
    } catch {
      result.errors++
      continue
    }

    for (const entry of entries) {
      if (entry.isFile()) {
        if (!entry.name.endsWith('.jsonl') && !entry.name.endsWith('.cast')) {
          continue
        }
        try {
          if (
            await unlinkIfOld(join(projectDir, entry.name), cutoffDate, fsImpl)
          ) {
            result.messages++
          }
        } catch {
          result.errors++
        }
      } else if (entry.isDirectory()) {
        // Session directory — prune subagents/ transcripts (and their .meta.json
        // sidecars) plus tool-results/<toolDir>/* beneath it. The subagents sweep
        // must run regardless of whether a tool-results dir exists: most sessions
        // have subagent transcripts but no tool-results, and previously the
        // `continue` below skipped them entirely for that case.
        const sessionDir = join(projectDir, entry.name)
        await cleanupSubagentFiles(sessionDir, cutoffDate, fsImpl, result)
        const toolResultsDir = join(sessionDir, TOOL_RESULTS_SUBDIR)
        let toolDirs
        try {
          toolDirs = await fsImpl.readdir(toolResultsDir)
        } catch {
          // No tool-results dir — still try to remove an empty session dir
          await tryRmdir(sessionDir, fsImpl)
          continue
        }
        for (const toolEntry of toolDirs) {
          if (toolEntry.isFile()) {
            try {
              if (
                await unlinkIfOld(
                  join(toolResultsDir, toolEntry.name),
                  cutoffDate,
                  fsImpl,
                )
              ) {
                result.messages++
              }
            } catch {
              result.errors++
            }
          } else if (toolEntry.isDirectory()) {
            const toolDirPath = join(toolResultsDir, toolEntry.name)
            let toolFiles
            try {
              toolFiles = await fsImpl.readdir(toolDirPath)
            } catch {
              continue
            }
            for (const tf of toolFiles) {
              if (!tf.isFile()) continue
              try {
                if (
                  await unlinkIfOld(
                    join(toolDirPath, tf.name),
                    cutoffDate,
                    fsImpl,
                  )
                ) {
                  result.messages++
                }
              } catch {
                result.errors++
              }
            }
            await tryRmdir(toolDirPath, fsImpl)
          }
        }
        await tryRmdir(toolResultsDir, fsImpl)
        await tryRmdir(sessionDir, fsImpl)
      }
    }

    await tryRmdir(projectDir, fsImpl)
  }

  return result
}

/**
 * Generic helper for cleaning up old files in a single directory
 * @param dirPath Path to the directory to clean
 * @param extension File extension to filter (e.g., '.md', '.jsonl')
 * @param removeEmptyDir Whether to remove the directory if empty after cleanup
 */
async function cleanupSingleDirectory(
  dirPath: string,
  extension: string,
  removeEmptyDir: boolean = true,
): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  const fsImpl = getFsImplementation()

  let dirents
  try {
    dirents = await fsImpl.readdir(dirPath)
  } catch {
    return result
  }

  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith(extension)) continue
    try {
      if (await unlinkIfOld(join(dirPath, dirent.name), cutoffDate, fsImpl)) {
        result.messages++
      }
    } catch {
      result.errors++
    }
  }

  if (removeEmptyDir) {
    await tryRmdir(dirPath, fsImpl)
  }

  return result
}

export function cleanupOldPlanFiles(): Promise<CleanupResult> {
  const plansDir = join(getFutureConfigHomeDir(), 'plans')
  return cleanupSingleDirectory(plansDir, '.md')
}

/**
 * Prune old shell environment snapshots under shell-snapshots/.
 *
 * Each session writes snapshot-<shell>-<ts>-<rand>.sh on start and registers
 * a graceful-shutdown cleanup to unlink it. Sessions that are killed, crash,
 * or are reaped externally never run that cleanup, so their snapshots leak
 * forever: observed 29 files >30 days old in the default 30-day window.
 * Snapshots are consumed only by the session that created them (sourced by
 * bashProvider), so anything past the retention cutoff is unreferenced. The
 * 30-day default is far beyond the 7-day session-retention bound.
 */
export function cleanupOldShellSnapshots(): Promise<CleanupResult> {
  const snapshotsDir = join(getFutureConfigHomeDir(), 'shell-snapshots')
  return cleanupSingleDirectory(snapshotsDir, '.sh')
}

export async function cleanupOldFileHistoryBackups(): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  const fsImpl = getFsImplementation()

  try {
    const configDir = getFutureConfigHomeDir()
    const fileHistoryStorageDir = join(configDir, 'file-history')

    let dirents
    try {
      dirents = await fsImpl.readdir(fileHistoryStorageDir)
    } catch {
      return result
    }

    const fileHistorySessionsDirs = dirents
      .filter(dirent => dirent.isDirectory())
      .map(dirent => join(fileHistoryStorageDir, dirent.name))

    await Promise.all(
      fileHistorySessionsDirs.map(async fileHistorySessionDir => {
        try {
          const stats = await fsImpl.stat(fileHistorySessionDir)
          if (stats.mtime < cutoffDate) {
            await fsImpl.rm(fileHistorySessionDir, {
              recursive: true,
              force: true,
            })
            result.messages++
          }
        } catch {
          result.errors++
        }
      }),
    )

    await tryRmdir(fileHistoryStorageDir, fsImpl)
  } catch (error) {
    logError(error as Error)
  }

  return result
}

export async function cleanupOldSessionEnvDirs(): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  const fsImpl = getFsImplementation()

  try {
    const configDir = getFutureConfigHomeDir()
    const sessionEnvBaseDir = join(configDir, 'session-env')

    let dirents
    try {
      dirents = await fsImpl.readdir(sessionEnvBaseDir)
    } catch {
      return result
    }

    const sessionEnvDirs = dirents
      .filter(dirent => dirent.isDirectory())
      .map(dirent => join(sessionEnvBaseDir, dirent.name))

    for (const sessionEnvDir of sessionEnvDirs) {
      try {
        const stats = await fsImpl.stat(sessionEnvDir)
        if (stats.mtime < cutoffDate) {
          await fsImpl.rm(sessionEnvDir, { recursive: true, force: true })
          result.messages++
        }
      } catch {
        result.errors++
      }
    }

    await tryRmdir(sessionEnvBaseDir, fsImpl)
  } catch (error) {
    logError(error as Error)
  }

  return result
}

/**
 * Cleans up old debug log files from ~/.future/debug/
 * Preserves the 'latest' symlink which points to the current session's log.
 * Debug logs can grow very large (especially with the infinite logging loop bug)
 * and accumulate indefinitely without this cleanup.
 */
export async function cleanupOldDebugLogs(): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  const fsImpl = getFsImplementation()
  const debugDir = join(getFutureConfigHomeDir(), 'debug')

  let dirents
  try {
    dirents = await fsImpl.readdir(debugDir)
  } catch {
    return result
  }

  for (const dirent of dirents) {
    // Preserve the 'latest' symlink
    if (
      !dirent.isFile() ||
      !dirent.name.endsWith('.txt') ||
      dirent.name === 'latest'
    ) {
      continue
    }
    try {
      if (await unlinkIfOld(join(debugDir, dirent.name), cutoffDate, fsImpl)) {
        result.messages++
      }
    } catch {
      result.errors++
    }
  }

  // Intentionally do NOT remove debugDir even if empty — needed for future logs
  return result
}

/**
 * Prune old task-list directories from ~/.future/tasks/. Each dir holds one
 * session's/team's task JSON, keyed by session id, and was previously never
 * cleaned up, so it grew without bound (observed: 81 orphaned task-list dirs
 * all >30 days old with no matching transcript). Task files are only useful
 * while their session is resumable, and transcripts themselves are pruned at
 * the same cutoff, so a dir untouched past the cutoff is dead weight.
 *
 * Prune by the NEWEST file mtime inside the dir, not the dir mtime: a task
 * status update rewrites an existing .json in place, which bumps the file
 * mtime but leaves the directory mtime untouched. Pruning by dir mtime would
 * wrongly delete an actively-used task list that just happened to be created
 * long ago. The dir is dead only when every file in it is older than the cutoff.
 */
export async function cleanupOldTaskDirs(): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  const fsImpl = getFsImplementation()
  const tasksBase = join(getFutureConfigHomeDir(), 'tasks')

  let dirents
  try {
    dirents = await fsImpl.readdir(tasksBase)
  } catch {
    return result
  }

  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    const taskDir = join(tasksBase, dirent.name)
    try {
      let newest = 0
      let entries
      try {
        entries = await fsImpl.readdir(taskDir)
      } catch {
        entries = []
      }
      for (const entry of entries) {
        try {
          const fstat = await fsImpl.stat(join(taskDir, entry.name))
          if (fstat.mtimeMs > newest) newest = fstat.mtimeMs
        } catch {
          // file vanished mid-scan; ignore
        }
      }
      // Empty dir (no files) → fall back to dir mtime.
      if (newest === 0) {
        newest = (await fsImpl.stat(taskDir)).mtimeMs
      }
      if (newest < cutoffDate.getTime()) {
        await fsImpl.rm(taskDir, { recursive: true, force: true })
        result.messages++
      }
    } catch {
      result.errors++
    }
  }

  await tryRmdir(tasksBase, fsImpl)
  return result
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000

/**
 * Acquire a cross-process once-per-day marker. Returns the marker path when the
 * caller should run (and now holds the lock), or null when another process ran
 * recently / holds the lock. Callers must unlock in a finally block.
 */
async function acquireDailyMarker(
  markerPath: string,
  label: string,
): Promise<string | null> {
  try {
    const stat = await fs.stat(markerPath)
    if (Date.now() - stat.mtimeMs < ONE_DAY_MS) {
      logForDebugging(`${label}: skipping, ran recently`)
      return null
    }
  } catch {
    // File doesn't exist, proceed with cleanup
  }

  try {
    await lockfile.lock(markerPath, { retries: 0, realpath: false })
  } catch {
    logForDebugging(`${label}: skipping, lock held`)
    return null
  }
  return markerPath
}

/**
 * Recurring wrapper around the full session-cleanup chain. Unlike the
 * once-per-session startup run, this runs at most once per day across all
 * processes (marker + lock) so a session kept alive for days keeps pruning
 * transcripts, shell snapshots, cache logs, session-env dirs, etc. instead of
 * freezing cleanup after its first ten minutes. Every step prunes by mtime, so
 * repeating it is idempotent.
 */
export async function cleanupOldMessageFilesThrottled(): Promise<void> {
  const marker = await acquireDailyMarker(
    join(getFutureConfigHomeDir(), '.session-cleanup'),
    'session cleanup',
  )
  if (!marker) return

  logForDebugging('session cleanup: starting (throttled)')
  try {
    await cleanupOldMessageFilesInBackground()
    await fs.writeFile(marker, new Date().toISOString())
  } catch (error) {
    logError(error as Error)
  } finally {
    await lockfile.unlock(marker, { realpath: false }).catch(() => {})
  }
}

/**
 * Clean up old npm cache entries for Future packages.
 * This helps reduce disk usage since we publish many dev versions per day.
 * Only runs once per day for Ant users.
 */
export async function cleanupNpmCacheForFuturePackages(): Promise<void> {
  const marker = await acquireDailyMarker(
    join(getFutureConfigHomeDir(), '.npm-cache-cleanup'),
    'npm cache cleanup',
  )
  if (!marker) return

  logForDebugging('npm cache cleanup: starting')

  const npmCachePath = join(homedir(), '.npm', '_cacache')

  const NPM_CACHE_RETENTION_COUNT = 5

  const startTime = Date.now()
  try {
    const cacache = await import('cacache')
    const cutoff = startTime - ONE_DAY_MS

    // Stream index entries and collect all Future package entries.
    // Previous implementation used cacache.verify() which does a full
    // integrity check + GC of the ENTIRE cache — O(all content blobs).
    // On large caches this took 60+ seconds and blocked the event loop.
    const stream = cacache.ls.stream(npmCachePath)
    const futureEntries: { key: string; time: number }[] = []
    for await (const entry of stream as AsyncIterable<{
      key: string
      time: number
    }>) {
      if (entry.key.includes('@future/future-')) {
        futureEntries.push({ key: entry.key, time: entry.time })
      }
    }

    // Group by package name (everything before the last @version separator)
    const byPackage = new Map<string, { key: string; time: number }[]>()
    for (const entry of futureEntries) {
      const atVersionIdx = entry.key.lastIndexOf('@')
      const pkgName =
        atVersionIdx > 0 ? entry.key.slice(0, atVersionIdx) : entry.key
      const existing = byPackage.get(pkgName) ?? []
      existing.push(entry)
      byPackage.set(pkgName, existing)
    }

    // Remove entries older than 1 day OR beyond the top N most recent per package
    const keysToRemove: string[] = []
    for (const [, entries] of byPackage) {
      entries.sort((a, b) => b.time - a.time) // newest first
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!
        if (entry.time < cutoff || i >= NPM_CACHE_RETENTION_COUNT) {
          keysToRemove.push(entry.key)
        }
      }
    }

    await Promise.all(
      keysToRemove.map(key => cacache.rm.entry(npmCachePath, key)),
    )

    await fs.writeFile(marker, new Date().toISOString())

    const durationMs = Date.now() - startTime
    if (keysToRemove.length > 0) {
      logForDebugging(
        `npm cache cleanup: Removed ${keysToRemove.length} old @future-ai entries in ${durationMs}ms`,
      )
    } else {
      logForDebugging(`npm cache cleanup: completed in ${durationMs}ms`)
    }
    logEvent('tengu_npm_cache_cleanup', {
      success: true,
      durationMs,
      entriesRemoved: keysToRemove.length,
    })
  } catch (error) {
    logError(error as Error)
    logEvent('tengu_npm_cache_cleanup', {
      success: false,
      durationMs: Date.now() - startTime,
    })
  } finally {
    await lockfile.unlock(marker, { realpath: false }).catch(() => {})
  }
}

/**
 * Throttled wrapper around cleanupOldVersions for recurring cleanup in long-running sessions.
 * Uses a marker file and lock to ensure it runs at most once per 24 hours,
 * and does not block if another process is already running cleanup.
 * The regular cleanupOldVersions() should still be used for installer flows.
 */
export async function cleanupOldVersionsThrottled(): Promise<void> {
  const markerPath = join(getFutureConfigHomeDir(), '.version-cleanup')

  try {
    const stat = await fs.stat(markerPath)
    if (Date.now() - stat.mtimeMs < ONE_DAY_MS) {
      logForDebugging('version cleanup: skipping, ran recently')
      return
    }
  } catch {
    // File doesn't exist, proceed with cleanup
  }

  try {
    await lockfile.lock(markerPath, { retries: 0, realpath: false })
  } catch {
    logForDebugging('version cleanup: skipping, lock held')
    return
  }

  logForDebugging('version cleanup: starting (throttled)')

  try {
    await cleanupOldVersions()
    await fs.writeFile(markerPath, new Date().toISOString())
  } catch (error) {
    logError(error as Error)
  } finally {
    await lockfile.unlock(markerPath, { realpath: false }).catch(() => {})
  }
}

export async function cleanupOldMessageFilesInBackground(): Promise<void> {
  // If settings have validation errors but the user explicitly set cleanupPeriodDays,
  // skip cleanup entirely rather than falling back to the default (30 days).
  // This prevents accidentally deleting files when the user intended a different retention period.
  const { errors } = getSettingsWithAllErrors()
  if (errors.length > 0 && rawSettingsContainsKey('cleanupPeriodDays')) {
    logForDebugging(
      'Skipping cleanup: settings have validation errors but cleanupPeriodDays was explicitly set. Fix settings errors to enable cleanup.',
    )
    return
  }

  await cleanupOldMessageFiles()
  await cleanupOldSessionFiles()
  await cleanupOldPlanFiles()
  await cleanupOldShellSnapshots()
  await cleanupOldFileHistoryBackups()
  await cleanupOldSessionEnvDirs()
  await cleanupOldTaskDirs()
  await cleanupOldDebugLogs()
  await cleanupOldImageCaches()
  await cleanupOldPastes(getCutoffDate())
  const removedWorktrees = await cleanupStaleAgentWorktrees(getCutoffDate())
  if (removedWorktrees > 0) {
    logEvent('tengu_worktree_cleanup', { removed: removedWorktrees })
  }
  if (process.env.USER_TYPE === 'ant') {
    await cleanupNpmCacheForFuturePackages()
  }
}
