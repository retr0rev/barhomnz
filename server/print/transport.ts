/**
 * Printer transport (v3, Feature 1): raw ESC/POS bytes to a network or
 * Windows (USB/driver) receipt printer.
 *
 * - Network: `net.connect({host, port})`, write + end, resolve on
 *   close/end, reject on socket error or after 4s.
 * - USB/Windows: `sendWindowsRawPrinter(name, bytes)` spawns PowerShell
 *   (`-NoProfile -NonInteractive -Command -`) and feeds a script on
 *   stdin that compiles a tiny C# P/Invoke helper
 *   (`OpenPrinterW`/`StartDocPrinterW`/`WritePrinter`/`EndDocPrinter`)
 *   and sends the bytes. The printer name and base64 data travel via
 *   environment variables (`PRINTER_NAME`, `PRINT_DATA_B64`) so user
 *   text is never interpolated into the script.
 * - `listWindowsPrinters()` runs `Get-Printer | Select -ExpandProperty
 *   Name` and splits the trimmed output lines.
 *
 * Tests inject fake `spawn` / `connect` implementations either per call
 * (`hooks` argument) or globally via {@link setPrinterTransportHooks};
 * nothing in the default path touches real printers during unit tests.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import * as net from 'node:net';

export interface PrinterTransportSettings {
  connection: 'network' | 'usb';
  host?: string;
  port?: number;
  name?: string;
}

export interface SpawnOptionsLike {
  env: NodeJS.ProcessEnv;
  windowsHide?: boolean;
  stdio?: Array<'pipe' | 'ignore' | 'inherit'>;
}

export interface ChildProcessLike {
  stdin: {
    write(data: string | Buffer): unknown;
    end(): unknown;
    on?(event: 'error', listener: (error: Error) => void): unknown;
  } | null;
  stdout?: { on(event: 'data', listener: (chunk: string | Buffer) => void): unknown } | null;
  stderr?: { on(event: 'data', listener: (chunk: string | Buffer) => void): unknown } | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  kill?(signal?: string): unknown;
}

export interface SocketLike {
  write(data: Buffer | string): unknown;
  end(): unknown;
  destroy?(): unknown;
  on(event: 'connect', listener: () => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface PrinterTransportHooks {
  spawn?: (
    command: string,
    args: string[],
    options: SpawnOptionsLike,
  ) => ChildProcessLike;
  connect?: (options: { host: string; port: number }) => SocketLike;
  /** Network timeout in ms (default 4000); also a fallback for spawns. */
  timeoutMs?: number;
  /** PowerShell spawn timeout in ms (default 30000). */
  spawnTimeoutMs?: number;
}

const NETWORK_TIMEOUT_MS = 4000;
const SPAWN_TIMEOUT_MS = 30000;

let globalHooks: PrinterTransportHooks | null = null;

/**
 * Install (or clear with `null`) transport hooks for every subsequent
 * call — the seam unit tests use to avoid real printers/network.
 */
export function setPrinterTransportHooks(hooks: PrinterTransportHooks | null): void {
  globalHooks = hooks;
}

function resolveHooks(hooks?: PrinterTransportHooks): PrinterTransportHooks {
  return { ...(globalHooks ?? {}), ...(hooks ?? {}) };
}

function chunkToText(chunk: string | Buffer): string {
  return typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

const defaultSpawn = (
  command: string,
  args: string[],
  options: SpawnOptionsLike,
): ChildProcessLike =>
  nodeSpawn(command, args, options as Parameters<typeof nodeSpawn>[2]) as unknown as ChildProcessLike;

const defaultConnect = (options: { host: string; port: number }): SocketLike =>
  net.connect({ host: options.host, port: options.port }) as unknown as SocketLike;

/**
 * PowerShell script fed on stdin (`-Command -`). All user-controlled
 * values arrive through environment variables.
 */
export const RAW_PRINT_SCRIPT = `$ErrorActionPreference = 'Stop'
$src = @'
using System;
using System.Runtime.InteropServices;

public static class BarhomnzRawPrinter
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DOCINFOW
    {
        public string pDocName;
        public string pOutputFile;
        public string pDataType;
    }

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool OpenPrinter(string pPrinterName, out IntPtr hPrinter, IntPtr pDefault);

    [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern int StartDocPrinter(IntPtr hPrinter, int level, ref DOCINFOW pDocInfo);

    [DllImport("winspool.drv", EntryPoint = "StartPagePrinter", SetLastError = true)]
    public static extern bool StartPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "WritePrinter", SetLastError = true)]
    public static extern bool WritePrinter(IntPtr hPrinter, byte[] pBytes, int dwCount, out int dwWritten);

    [DllImport("winspool.drv", EntryPoint = "EndPagePrinter", SetLastError = true)]
    public static extern bool EndPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "EndDocPrinter", SetLastError = true)]
    public static extern bool EndDocPrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "ClosePrinter", SetLastError = true)]
    public static extern bool ClosePrinter(IntPtr hPrinter);

    public static void Send(string printerName, byte[] data)
    {
        IntPtr hPrinter;
        if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero))
        {
            throw new Exception("OpenPrinter failed: " + Marshal.GetLastWin32Error());
        }
        try
        {
            DOCINFOW doc = new DOCINFOW();
            doc.pDocName = "Barhomnz Receipt";
            doc.pOutputFile = null;
            doc.pDataType = "RAW";
            int job = StartDocPrinter(hPrinter, 1, ref doc);
            if (job == 0)
            {
                throw new Exception("StartDocPrinter failed: " + Marshal.GetLastWin32Error());
            }
            try
            {
                if (!StartPagePrinter(hPrinter))
                {
                    throw new Exception("StartPagePrinter failed: " + Marshal.GetLastWin32Error());
                }
                try
                {
                    int written;
                    if (!WritePrinter(hPrinter, data, data.Length, out written))
                    {
                        throw new Exception("WritePrinter failed: " + Marshal.GetLastWin32Error());
                    }
                    if (written != data.Length)
                    {
                        throw new Exception("WritePrinter wrote " + written + " of " + data.Length + " bytes");
                    }
                }
                finally
                {
                    EndPagePrinter(hPrinter);
                }
            }
            finally
            {
                EndDocPrinter(hPrinter);
            }
        }
        finally
        {
            ClosePrinter(hPrinter);
        }
    }
}
'@
Add-Type -TypeDefinition $src
$printerName = $env:PRINTER_NAME
if ([string]::IsNullOrEmpty($printerName)) { throw 'PRINTER_NAME is not set' }
$data = [Convert]::FromBase64String($env:PRINT_DATA_B64)
[BarhomnzRawPrinter]::Send($printerName, $data)
`;

/**
 * Send raw bytes to a Windows printer queue (USB or any installed printer
 * driver) via PowerShell + C# P/Invoke.
 */
export function sendWindowsRawPrinter(
  name: string,
  bytes: Buffer,
  hooks?: PrinterTransportHooks,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const printerName = (name ?? '').trim();
    if (!printerName) {
      reject(new Error('Windows printer name is required'));
      return;
    }
    const merged = resolveHooks(hooks);
    const spawnFn = merged.spawn ?? defaultSpawn;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PRINTER_NAME: printerName,
      PRINT_DATA_B64: Buffer.from(bytes).toString('base64'),
    };

    let child: ChildProcessLike;
    try {
      child = spawnFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '-'],
        { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
    } catch (error) {
      reject(asError(error));
      return;
    }

    let settled = false;
    let stderr = '';
    const timeoutMs = merged.spawnTimeoutMs ?? merged.timeoutMs ?? SPAWN_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill?.();
      } catch {
        // Ignore kill errors; the timeout failure is what matters.
      }
      reject(new Error(`Raw printing to "${printerName}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };

    child.stdout?.on('data', () => {
      // Drain stdout so the child never blocks on a full pipe.
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunkToText(chunk);
    });
    child.on('error', (error) => finish(asError(error)));
    child.on('close', (code) => {
      const errorText = stderr.trim();
      if (code === 0 && errorText.length === 0) {
        finish();
        return;
      }
      finish(
        new Error(errorText || `PowerShell exited with code ${code === null ? 'null' : code}`),
      );
    });
    // Writing to a child that exited (or was killed on timeout) can emit EPIPE
    // on stdin. Without this listener that stream error is uncaught and takes
    // the whole local server down.
    child.stdin?.on?.('error', (error) => finish(asError(error)));

    try {
      child.stdin?.write(RAW_PRINT_SCRIPT);
      child.stdin?.end();
    } catch (error) {
      finish(asError(error));
    }
  });
}

/** List installed Windows printer names (trimmed, non-empty lines). */
export function listWindowsPrinters(hooks?: PrinterTransportHooks): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const merged = resolveHooks(hooks);
    const spawnFn = merged.spawn ?? defaultSpawn;

    let child: ChildProcessLike;
    try {
      child = spawnFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', 'Get-Printer | Select -ExpandProperty Name'],
        { env: { ...process.env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      reject(asError(error));
      return;
    }

    let settled = false;
    let stdout = '';
    let stderr = '';
    const timeoutMs = merged.spawnTimeoutMs ?? merged.timeoutMs ?? SPAWN_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill?.();
      } catch {
        // Ignore.
      }
      reject(new Error(`Listing printers timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (error?: Error, printers?: string[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(printers ?? []);
    };

    child.stdout?.on('data', (chunk) => {
      stdout += chunkToText(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunkToText(chunk);
    });
    child.on('error', (error) => finish(asError(error)));
    child.on('close', (code) => {
      const errorText = stderr.trim();
      if (code !== 0 || errorText.length > 0) {
        finish(
          new Error(errorText || `PowerShell exited with code ${code === null ? 'null' : code}`),
        );
        return;
      }
      const printers = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      finish(undefined, printers);
    });
  });
}

function sendNetworkBytes(
  bytes: Buffer,
  host: string,
  port: number,
  hooks: PrinterTransportHooks,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const connectFn = hooks.connect ?? defaultConnect;
    let socket: SocketLike;
    try {
      socket = connectFn({ host, port });
    } catch (error) {
      reject(asError(error));
      return;
    }

    let settled = false;
    const timeoutMs = hooks.timeoutMs ?? NETWORK_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy?.();
      } catch {
        // Ignore.
      }
      reject(new Error(`Printer connection to ${host}:${port} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };

    socket.on('error', (error) => finish(asError(error)));
    socket.on('close', () => finish());
    socket.on('end', () => finish());
    socket.on('connect', () => {
      if (settled) return;
      try {
        socket.write(bytes);
        socket.end();
      } catch (error) {
        finish(asError(error));
      }
    });
  });
}

/**
 * Send raw ESC/POS bytes using the resolved printer transport settings.
 * Network errors/timeouts and USB/Windows failures reject with an Error.
 */
export async function sendPrinterBytes(
  bytes: Buffer,
  settings: PrinterTransportSettings,
  hooks?: PrinterTransportHooks,
): Promise<void> {
  const merged = resolveHooks(hooks);
  if (settings.connection === 'network') {
    const host = (settings.host ?? '').trim();
    if (!host) throw new Error('Printer host is not configured');
    const port = settings.port ?? 9100;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid printer port: ${port}`);
    }
    await sendNetworkBytes(Buffer.from(bytes), host, port, merged);
    return;
  }
  if (settings.connection === 'usb') {
    const name = (settings.name ?? '').trim();
    if (!name) throw new Error('Printer name is not configured');
    await sendWindowsRawPrinter(name, Buffer.from(bytes), merged);
    return;
  }
  throw new Error(
    `Unknown printer connection: ${String((settings as { connection?: unknown }).connection)}`,
  );
}
