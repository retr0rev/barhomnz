/**
 * Scheduled / cloud-synced backups.
 *
 * Settings live in the `settings` table (seeded by migration 0021):
 *   backup_auto_enabled          '0' | '1'
 *   backup_auto_interval_hours   1..720 (default 24)
 *   backup_auto_keep             1..365 (default 7)
 *   backup_extra_dir             optional folder, e.g. a OneDrive/Drive mirror
 *   backup_auto_last_at          ISO timestamp written by the runner only
 *   backup_on_shift_close        '0' | '1' (default 1 — snapshot after shift close)
 *   backup_last_verified_at      ISO timestamp of the last integrity verification
 *
 * The pure helpers (`parseBackupAutoSettings`, `isBackupDue`,
 * `pickAutoBackupsToPrune`) are deterministic and unit-tested directly.
 * `runScheduledBackup` is the fault-tolerant runner: it never throws, so a
 * failed scheduled backup cannot take the local server down.
 */
import {
  copyBackupToDir,
  createBackup,
  isSafeBackupName,
  listBackups,
  removeBackup,
  validateBackup,
} from './backup.mjs'

const DEFAULT_INTERVAL_HOURS = 24
const DEFAULT_KEEP = 7
const MIN_INTERVAL_HOURS = 1
const MAX_INTERVAL_HOURS = 720
const MIN_KEEP = 1
const MAX_KEEP = 365
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/

function parseClampedInt(raw, fallback, min, max) {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (trimmed === '' || !/^-?\d+$/.test(trimmed)) return fallback
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

/**
 * Parse the raw `settings` key/value map into typed scheduler settings.
 * Missing or invalid values fall back to defaults; out-of-range numbers are
 * clamped to their valid bounds.
 */
export function parseBackupAutoSettings(settingsMap) {
  const map = settingsMap && typeof settingsMap === 'object' ? settingsMap : {}
  const text = (key) => (typeof map[key] === 'string' ? map[key] : '')

  const intervalHours = parseClampedInt(
    text('backup_auto_interval_hours'),
    DEFAULT_INTERVAL_HOURS,
    MIN_INTERVAL_HOURS,
    MAX_INTERVAL_HOURS,
  )
  const keep = parseClampedInt(text('backup_auto_keep'), DEFAULT_KEEP, MIN_KEEP, MAX_KEEP)

  const extraRaw = text('backup_extra_dir')
  const extraDir = CONTROL_CHARS.test(extraRaw) ? '' : extraRaw.trim()

  const lastRaw = text('backup_auto_last_at').trim()
  const verifiedRaw = text('backup_last_verified_at').trim()

  return {
    enabled: text('backup_auto_enabled').trim() === '1',
    intervalHours,
    keep,
    extraDir,
    lastAt: lastRaw === '' ? null : lastRaw,
    onShiftClose: text('backup_on_shift_close').trim() !== '0',
    lastVerifiedAt: verifiedRaw === '' ? null : verifiedRaw,
    lastVerifiedFile: text('backup_last_verified_file').trim() || null,
  }
}

/**
 * True when a scheduled backup is due: no/invalid previous timestamp is
 * always due; otherwise once `intervalHours` have elapsed since `lastAt`.
 */
export function isBackupDue(lastAt, now, intervalHours) {
  const current =
    now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date()
  const interval =
    Number.isFinite(intervalHours) && intervalHours > 0
      ? intervalHours
      : DEFAULT_INTERVAL_HOURS

  if (typeof lastAt !== 'string' || lastAt.trim() === '') return true
  const last = new Date(lastAt)
  if (!Number.isFinite(last.getTime())) return true
  return current.getTime() - last.getTime() >= interval * 3600 * 1000
}

/**
 * Return the `auto-*` backup names beyond the newest `keep`, oldest last.
 * Manual snapshots, pre-restore and pre-migration copies are never listed.
 */
export function pickAutoBackupsToPrune(files, keep) {
  return pickBackupsToPrune(files, keep, 'auto-', DEFAULT_KEEP)
}

/** Names beyond the newest `keep` for any backup prefix (oldest last). */
export function pickBackupsToPrune(files, keep, prefix, fallbackKeep = DEFAULT_KEEP) {
  const limit = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : fallbackKeep
  const autoFiles = (Array.isArray(files) ? files : [])
    .filter(
      (entry) =>
        entry && typeof entry.file === 'string' && entry.file.startsWith(prefix),
    )
    .slice()
    .sort((a, b) => {
      const aTime = Date.parse(a.createdAt)
      const bTime = Date.parse(b.createdAt)
      const aMs = Number.isFinite(aTime) ? aTime : 0
      const bMs = Number.isFinite(bTime) ? bTime : 0
      if (aMs !== bMs) return bMs - aMs
      // Same mtime (e.g. two runs in the same second): the longer name has
      // the later `-2`, `-3` … suffix, so it is the newer snapshot.
      if (a.file.length !== b.file.length) return b.file.length - a.file.length
      return b.file.localeCompare(a.file)
    })
  return autoFiles.slice(limit).map((entry) => entry.file)
}

async function readSettingsMap(db) {
  const { results } = await db
    .prepare('SELECT key, value FROM settings ORDER BY key')
    .all()
  const map = {}
  for (const row of results ?? []) {
    if (row && typeof row.key === 'string') map[row.key] = String(row.value ?? '')
  }
  return map
}

async function writeSetting(db, key, value) {
  await db
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .bind(key, value)
    .run()
}

/**
 * One scheduler tick.
 *
 * Reads the settings map when `settings` is omitted, returns early when
 * disabled or not due, otherwise takes an `auto-*` snapshot, mirrors it to
 * `backup_extra_dir` (best effort), records `backup_auto_last_at` and prunes
 * old `auto-*` files beyond `keep`. Never throws: failures come back as
 * `{ ran: false, error }` (or, after a successful snapshot, alongside the
 * created file in `error` / `copyError`).
 */
export async function runScheduledBackup({ db, dataDir, settings, now, log } = {}) {
  try {
    if (!db || typeof db.prepare !== 'function') {
      return { ran: false, error: 'Database handle is required' }
    }
    const current =
      now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date()
    const map =
      settings !== undefined && settings !== null
        ? settings
        : await readSettingsMap(db)
    const parsed = parseBackupAutoSettings(map)

    if (!parsed.enabled) return { ran: false }
    if (!isBackupDue(parsed.lastAt, current, parsed.intervalHours)) return { ran: false }

    let backup
    try {
      backup = createBackup(db, dataDir, 'auto')
    } catch (error) {
      return {
        ran: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }

    let copiedTo = null
    let copyError
    if (parsed.extraDir) {
      try {
        copiedTo = copyBackupToDir(dataDir, backup.file, parsed.extraDir)
      } catch (error) {
        // The local snapshot is still good; just report the mirror failure.
        copyError = error instanceof Error ? error.message : String(error)
        if (typeof log === 'function') log(`[backup-auto] extra copy failed: ${copyError}`)
      }
    }

    let error
    try {
      await writeSetting(db, 'backup_auto_last_at', current.toISOString())
      await writeSetting(db, 'backup_last_verified_at', current.toISOString())
      await writeSetting(db, 'backup_last_verified_file', backup.file)
    } catch (writeError) {
      error = `Could not record the last backup time: ${
        writeError instanceof Error ? writeError.message : String(writeError)
      }`
    }

    const pruned = []
    try {
      const names = pickAutoBackupsToPrune(listBackups(dataDir), parsed.keep)
      for (const name of names) {
        if (!isSafeBackupName(name)) continue
        try {
          removeBackup(dataDir, name)
          pruned.push(name)
        } catch (removeError) {
          if (typeof log === 'function') {
            log(`[backup-auto] could not prune ${name}: ${removeError?.message ?? removeError}`)
          }
        }
      }
    } catch (pruneError) {
      error =
        error ??
        `Could not prune old automatic backups: ${
          pruneError instanceof Error ? pruneError.message : String(pruneError)
        }`
    }

    return {
      ran: true,
      file: backup.file,
      copiedTo,
      pruned,
      ...(copyError ? { copyError } : {}),
      ...(error ? { error } : {}),
    }
  } catch (error) {
    return {
      ran: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}


function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Snapshot after a shift closes (called by the shift close handler through
 * the injected backup surface). Best effort: never throws, and a missing /
 * disabled setting simply returns `{ ran: false }`.
 */
export async function runShiftCloseBackup({ db, dataDir, now, settings, log } = {}) {
  try {
    if (!db || typeof db.prepare !== 'function') return { ran: false, error: 'Database handle is required' }
    const current = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date()
    const map = settings !== undefined && settings !== null ? settings : await readSettingsMap(db)
    const parsed = parseBackupAutoSettings(map)
    if (!parsed.onShiftClose) return { ran: false }

    let backup
    try {
      backup = createBackup(db, dataDir, 'shift')
    } catch (error) {
      return { ran: false, error: messageOf(error) }
    }

    let copiedTo = null
    let copyError
    if (parsed.extraDir) {
      try {
        copiedTo = copyBackupToDir(dataDir, backup.file, parsed.extraDir)
      } catch (error) {
        copyError = messageOf(error)
        if (typeof log === 'function') log(`[backup-shift] extra copy failed: ${copyError}`)
      }
    }

    let error
    try {
      await writeSetting(db, 'backup_shift_last_at', current.toISOString())
      await writeSetting(db, 'backup_last_verified_at', current.toISOString())
      await writeSetting(db, 'backup_last_verified_file', backup.file)
    } catch (writeError) {
      error = `Could not record the shift backup: ${messageOf(writeError)}`
    }

    const pruned = []
    try {
      const names = pickBackupsToPrune(listBackups(dataDir), 14, 'shift-', 14)
      for (const name of names) {
        if (!isSafeBackupName(name)) continue
        try {
          removeBackup(dataDir, name)
          pruned.push(name)
        } catch (removeError) {
          if (typeof log === 'function') log(`[backup-shift] could not prune ${name}: ${messageOf(removeError)}`)
        }
      }
    } catch (pruneError) {
      error = error ?? `Could not prune old shift backups: ${messageOf(pruneError)}`
    }

    return {
      ran: true,
      file: backup.file,
      copiedTo,
      pruned,
      ...(copyError ? { copyError } : {}),
      ...(error ? { error } : {}),
    }
  } catch (error) {
    return { ran: false, error: messageOf(error) }
  }
}

const VERIFY_INTERVAL_MS = 30 * 24 * 3600 * 1000

/**
 * Integrity-verify the newest backup. Runs automatically at most once every
 * 30 days (the scheduler calls it on startup and on each tick); `force`
 * ignores the interval. This is a real read of the file — an untested
 * backup is only a rumour — but it never swaps the live database.
 */
export async function runBackupVerification({ db, dataDir, now, force = false, log } = {}) {
  try {
    const current = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date()
    const files = listBackups(dataDir)
    if (files.length === 0) return { verified: false, reason: 'no-backups' }
    const newest = files[0]
    if (!force && db && typeof db.prepare === 'function') {
      let map = {}
      try {
        map = await readSettingsMap(db)
      } catch {
        map = {}
      }
      const parsed = parseBackupAutoSettings(map)
      const last = parsed.lastVerifiedAt ? Date.parse(parsed.lastVerifiedAt) : NaN
      if (Number.isFinite(last) && current.getTime() - last < VERIFY_INTERVAL_MS) {
        return { verified: false, reason: 'not-due', file: parsed.lastVerifiedFile ?? newest.file }
      }
    }
    try {
      validateBackup(dataDir, newest.file)
    } catch (error) {
      if (typeof log === 'function') log(`[backup-verify] newest backup ${newest.file} failed: ${messageOf(error)}`)
      return { verified: false, error: messageOf(error), file: newest.file }
    }
    if (db && typeof db.prepare === 'function') {
      try {
        await writeSetting(db, 'backup_last_verified_at', current.toISOString())
        await writeSetting(db, 'backup_last_verified_file', newest.file)
      } catch (error) {
        if (typeof log === 'function') log(`[backup-verify] could not record verification: ${messageOf(error)}`)
      }
    }
    return { verified: true, file: newest.file }
  } catch (error) {
    return { verified: false, error: messageOf(error) }
  }
}
