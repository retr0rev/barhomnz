/**
 * Local database backups for the desktop app.
 *
 * Backups are plain SQLite snapshots written with `VACUUM INTO`, which
 * produces a consistent copy of a live WAL database (no need to stop the
 * server, no torn pages). They live in `<data dir>/backups/` next to the
 * database, so they travel with the app's data folder and need no cloud
 * account, no network and no native file dialog.
 *
 * Restore is guarded:
 *   1. the chosen file is opened read-only and must pass `integrity_check`
 *      and contain the expected tables;
 *   2. the *current* database is snapshotted to `pre-restore-<stamp>.db`
 *      before anything is touched;
 *   3. the live handle is closed, the file copied into place (stale WAL/SHM
 *      sidecars removed) and a fresh handle opened;
 *   4. the caller re-runs migrations, in case the backup predates a schema
 *      change.
 *
 * Everything between close and reopen is synchronous, so no request can be
 * served against a half-swapped file.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Tables a usable Barhomnz database must contain. */
const REQUIRED_TABLES = [
  '_migrations',
  'settings',
  'users',
  'products',
  'sales',
  'sale_items',
  'inventory_movements',
  'shifts',
]

/** Errors carry a stable code the API layer maps to a status code. */
export class BackupError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'BackupError'
    this.code = code
  }
}

/** `<data dir>/backups`, created on demand. */
export function backupDir(dataDir) {
  return join(dataDir, 'backups')
}

/**
 * A backup name as this module writes it. Download/delete/restore also
 * accept the pre-restore safety snapshots.
 */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.db$/

export function isSafeBackupName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 160) return false
  if (!SAFE_NAME.test(name)) return false
  return basename(name) === name && !name.includes('..')
}

/** Local clock, e.g. `20261213-184502`. */
function stamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** Quote a filesystem path for a SQL statement. */
function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function uniqueName(dir, name) {
  if (!existsSync(join(dir, name))) return name
  const stem = name.replace(/\.db$/, '')
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${stem}-${index}.db`
    if (!existsSync(join(dir, candidate))) return candidate
  }
  throw new BackupError('BACKUP_FAILED', 'Could not find a free backup file name')
}

function sizeOf(path) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** Newest first. */
export function listBackups(dataDir) {
  const dir = backupDir(dataDir)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith('.db') && isSafeBackupName(name))
    .map((name) => {
      const path = join(dir, name)
      const stats = statSync(path)
      return {
        file: name,
        sizeBytes: stats.size,
        createdAt: stats.mtime.toISOString(),
      }
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

/**
 * Snapshot the live database into the backups folder.
 *
 * Every normal snapshot is opened read-only and must pass `integrity_check`
 * plus the required-table check before it is reported as a backup. A failed
 * verification removes the file and throws, so callers never rotate away a
 * good copy in favour of an unverified one. `pre-restore` safety copies skip
 * verification: they must be attempted even when the live database is the
 * thing that is damaged.
 */
export function createBackup(db, dataDir, prefix = 'barhomnz', options = {}) {
  const verify = options.verify !== false
  const dir = backupDir(dataDir)
  mkdirSync(dir, { recursive: true })
  const name = uniqueName(dir, `${prefix}-${stamp()}.db`)
  const path = join(dir, name)
  try {
    db.raw.exec(`VACUUM INTO ${sqlString(path)}`)
  } catch (error) {
    rmSync(path, { force: true })
    throw new BackupError('BACKUP_FAILED', `Could not write the backup: ${String(error)}`)
  }
  if (verify) {
    try {
      validateBackup(dataDir, name)
    } catch (error) {
      rmSync(path, { force: true })
      throw new BackupError(
        'BACKUP_FAILED',
        `The new backup failed verification: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return {
    file: name,
    sizeBytes: sizeOf(path),
    createdAt: statSync(path).mtime.toISOString(),
  }
}

/**
 * Read-only preview of what a backup contains before restoring it. Never
 * modifies the backup or the live database.
 */
export function previewBackup(dataDir, name) {
  const info = validateBackup(dataDir, name)
  let probe
  const count = (table) => {
    try {
      const row = probe.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
      const value = row ? Object.values(row)[0] : 0
      return Number(value) || 0
    } catch {
      return 0
    }
  }
  const latest = (sql) => {
    try {
      const row = probe.prepare(sql).get()
      const value = row ? Object.values(row)[0] : null
      return typeof value === 'string' ? value : null
    } catch {
      return null
    }
  }
  try {
    probe = new DatabaseSync(info.path, { readOnly: true })
    return {
      file: name,
      sizeBytes: info.sizeBytes,
      integrity: 'ok',
      counts: {
        products: count('products'),
        sales: count('sales'),
        customers: count('customers'),
        users: count('users'),
        shifts: count('shifts'),
      },
      latestSaleAt: latest('SELECT MAX(created_at) FROM sales'),
      latestShiftClosedAt: latest("SELECT MAX(closed_at) FROM shifts WHERE status = 'closed'"),
    }
  } catch (error) {
    throw new BackupError('BACKUP_CORRUPT', `The backup could not be previewed: ${String(error)}`)
  } finally {
    probe?.close()
  }
}

/**
 * Open a candidate read-only and prove it is a healthy Barhomnz database.
 * Throws BackupError with `BACKUP_INVALID` / `BACKUP_CORRUPT`.
 */
export function validateBackup(dataDir, name) {
  if (!isSafeBackupName(name)) {
    throw new BackupError('BACKUP_INVALID', 'That file name is not a backup of this app')
  }
  const path = join(backupDir(dataDir), name)
  if (!existsSync(path)) {
    throw new BackupError('BACKUP_NOT_FOUND', 'Backup file not found')
  }

  let probe
  try {
    probe = new DatabaseSync(path, { readOnly: true })
    const integrity = probe.prepare('PRAGMA integrity_check').get()
    const verdict = integrity ? Object.values(integrity)[0] : null
    if (String(verdict).toLowerCase() !== 'ok') {
      throw new BackupError('BACKUP_CORRUPT', 'The backup file failed its integrity check')
    }
    const tables = new Set(
      probe
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name),
    )
    const missing = REQUIRED_TABLES.filter((table) => !tables.has(table))
    if (missing.length > 0) {
      throw new BackupError(
        'BACKUP_CORRUPT',
        `The backup is missing required tables: ${missing.join(', ')}`,
      )
    }
    return { path, sizeBytes: sizeOf(path) }
  } catch (error) {
    if (error instanceof BackupError) throw error
    throw new BackupError('BACKUP_CORRUPT', `The backup could not be read: ${String(error)}`)
  } finally {
    probe?.close()
  }
}

/**
 * Swap the live database for `name`.
 *
 * `reopen(path)` must return a fresh database handle (the server passes
 * `openDatabase`). The caller is responsible for migrations and for
 * publishing the new handle.
 */
export function restoreBackup({ db, dataDir, dbPath, name, reopen }) {
  const source = validateBackup(dataDir, name)

  // Safety copy of what is live right now, before the swap.
  const safety = createBackup(db, dataDir, 'pre-restore', { verify: false })
  const safetyName = safety.file
  const safetyPath = join(backupDir(dataDir), safetyName)
  const stagedPath = `${dbPath}.restore-${process.pid}-${Date.now()}.tmp`

  // Copy the validated backup beside the live DB while the live handle is
  // still open. A failure here cannot touch the serving database.
  try {
    rmSync(stagedPath, { force: true })
    copyFileSync(source.path, stagedPath)
  } catch (error) {
    rmSync(stagedPath, { force: true })
    throw new BackupError('RESTORE_FAILED', `Restore failed before swapping: ${String(error)}`)
  }

  const removeSidecars = () => {
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })
  }
  const reopenCurrent = () => reopen(dbPath)

  db.close()
  try {
    removeSidecars()
    // rename is the swap point: the staged file is already complete, so the
    // live path is never overwritten with a partially copied database.
    renameSync(stagedPath, dbPath)
    const next = reopenCurrent()
    return {
      db: next,
      restoredFrom: name,
      safetyFile: safetyName,
      dbPath,
    }
  } catch (error) {
    rmSync(stagedPath, { force: true })
    // First try reopening whatever is at the live path (normally the original
    // DB, because the atomic rename never happened). If that fails, restore
    // the validated pre-restore safety snapshot through another staged swap
    // and reopen it, so a failed restore does not leave the API unusable.
    let recovered
    try {
      recovered = reopenCurrent()
    } catch {
      const recoveryPath = `${dbPath}.recover-${process.pid}-${Date.now()}.tmp`
      try {
        rmSync(recoveryPath, { force: true })
        copyFileSync(safetyPath, recoveryPath)
        removeSidecars()
        renameSync(recoveryPath, dbPath)
        recovered = reopenCurrent()
      } catch (recoveryError) {
        rmSync(recoveryPath, { force: true })
        throw Object.assign(
          new BackupError(
            'RESTORE_FAILED',
            `Restore failed: ${String(error)}; restoring the safety copy also failed: ${String(recoveryError)}`,
          ),
          { cause: error, recoveryError },
        )
      }
    }
    throw Object.assign(new BackupError('RESTORE_FAILED', `Restore failed: ${String(error)}`), {
      cause: error,
      recoveredDb: recovered,
    })
  }
}

/**
 * Copy one backup file into an extra folder (typically a cloud-synced
 * directory such as OneDrive). The same file name is mirrored there and an
 * existing copy is overwritten, so the extra folder stays a mirror of the
 * local backups. Returns the destination path.
 */
export function copyBackupToDir(dataDir, file, dir) {
  if (!isSafeBackupName(file)) {
    throw new BackupError('BACKUP_INVALID', 'That file name is not a backup of this app')
  }
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new BackupError('BACKUP_COPY_FAILED', 'Extra backup folder is not configured')
  }
  const targetDir = dir.trim()
  if (/[\u0000-\u001F\u007F]/.test(targetDir)) {
    throw new BackupError('BACKUP_COPY_FAILED', 'Extra backup folder contains invalid characters')
  }
  const source = join(backupDir(dataDir), file)
  if (!existsSync(source)) {
    throw new BackupError('BACKUP_NOT_FOUND', 'Backup file not found')
  }
  try {
    mkdirSync(targetDir, { recursive: true })
    const destination = join(targetDir, file)
    copyFileSync(source, destination)
    return destination
  } catch (error) {
    throw new BackupError('BACKUP_COPY_FAILED', `Could not copy the backup: ${String(error)}`)
  }
}

/** Raw bytes of one backup, for the Download action. */
export function readBackupFile(dataDir, name) {
  validateBackup(dataDir, name)
  return readFileSync(join(backupDir(dataDir), name))
}

/** Delete one backup file (the live database is never touched). */
export function removeBackup(dataDir, name) {
  if (!isSafeBackupName(name)) {
    throw new BackupError('BACKUP_INVALID', 'That file name is not a backup of this app')
  }
  const path = join(backupDir(dataDir), name)
  if (!existsSync(path)) {
    throw new BackupError('BACKUP_NOT_FOUND', 'Backup file not found')
  }
  rmSync(path, { force: true })
  return { file: name, removed: true }
}
