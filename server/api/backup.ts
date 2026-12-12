/**
 * Database backup endpoints (desktop app).
 *
 * The actual work — `VACUUM INTO`, integrity checks, the file swap — lives
 * in `server/backup.mjs` and is injected as `env.BACKUP`, because this file
 * is bundled into the local Node server, where `node:fs` is available; on a
 * host without that surface the endpoints answer 501 instead. On a host without that surface the
 * endpoints answer 501 instead of pretending to work.
 *
 *   GET  /api/backup              status + list of existing backups
 *   POST /api/backup              take a backup now
 *   POST /api/backup/restore      restore one file (same app data folder)
 *   POST /api/backup/delete       delete one backup file
 *   GET  /api/backup/download     raw .db download for off-machine copies
 */
import { z } from 'zod'
import { parseBody } from '../../shared/validation'
import { fail, json } from './_lib/errors'

interface BackupFile {
  file: string
  sizeBytes: number
  createdAt: string
}

/** The server injects this object; handlers never touch the filesystem. */
interface BackupSurface {
  dir: string
  dbPath: string
  dbSizeBytes: () => number
  list: () => BackupFile[]
  create: () => BackupFile
  read: (name: string) => Uint8Array
  remove: (name: string) => { file: string; removed: boolean }
  restore: (name: string) => Promise<{ restoredFrom: string; safetyFile: string }>
}

interface BackupContext {
  request: Request
  env: { BACKUP?: BackupSurface; [key: string]: unknown }
  data?: { actor?: { email: string } }
}

const fileBody = z.object({ file: z.string().trim().min(1).max(160) })

function surface(context: BackupContext): BackupSurface | null {
  const backup = context.env.BACKUP
  return backup && typeof backup.list === 'function' ? backup : null
}

/** Map the server's error codes onto HTTP statuses. */
function toFailure(error: unknown): Response {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code: unknown }).code)
      : 'INTERNAL_ERROR'
  const status =
    code === 'BACKUP_NOT_FOUND'
      ? 404
      : code === 'BACKUP_INVALID'
        ? 400
        : code === 'BACKUP_CORRUPT'
          ? 422
          : 500
  const message = error instanceof Error ? error.message : 'Backup operation failed'
  return fail(code, status, message)
}

export async function onRequestGet(context: BackupContext): Promise<Response> {
  const backup = surface(context)
  if (!backup) return fail('BACKUP_UNAVAILABLE', 501, 'Backups are only available in the desktop app')
  try {
    return json({
      dir: backup.dir,
      dbPath: backup.dbPath,
      dbSizeBytes: backup.dbSizeBytes(),
      backups: backup.list(),
    })
  } catch (error) {
    return toFailure(error)
  }
}

export async function onRequestPostCreate(context: BackupContext): Promise<Response> {
  const backup = surface(context)
  if (!backup) return fail('BACKUP_UNAVAILABLE', 501, 'Backups are only available in the desktop app')
  try {
    return json(backup.create(), 201)
  } catch (error) {
    return toFailure(error)
  }
}

export async function onRequestPostRestore(context: BackupContext): Promise<Response> {
  const backup = surface(context)
  if (!backup) return fail('BACKUP_UNAVAILABLE', 501, 'Backups are only available in the desktop app')
  const parsed = await parseBody(fileBody, context.request)
  if (!parsed.ok) return parsed.response
  try {
    const result = await backup.restore(parsed.data.file)
    return json({ ...result, reloadRequired: true })
  } catch (error) {
    return toFailure(error)
  }
}

export async function onRequestPostDelete(context: BackupContext): Promise<Response> {
  const backup = surface(context)
  if (!backup) return fail('BACKUP_UNAVAILABLE', 501, 'Backups are only available in the desktop app')
  const parsed = await parseBody(fileBody, context.request)
  if (!parsed.ok) return parsed.response
  try {
    return json(backup.remove(parsed.data.file))
  } catch (error) {
    return toFailure(error)
  }
}

export async function onRequestGetDownload(context: BackupContext): Promise<Response> {
  const backup = surface(context)
  if (!backup) return fail('BACKUP_UNAVAILABLE', 501, 'Backups are only available in the desktop app')
  const file = new URL(context.request.url).searchParams.get('file') ?? ''
  if (!file) return fail('BACKUP_INVALID', 400, 'A backup file name is required')
  try {
    const bytes = backup.read(file)
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${file}"`,
        'cache-control': 'no-store',
      },
    })
  } catch (error) {
    return toFailure(error)
  }
}
