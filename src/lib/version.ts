/**
 * Single source of truth for the UI version string.
 *
 * `package.json` drives it: bump the version there (and in
 * `src-tauri/tauri.conf.json` + `src-tauri/Cargo.toml`, which the installer
 * reads) and Settings → About follows automatically.
 */
import { version } from '../../package.json'

export const APP_VERSION: string = version
