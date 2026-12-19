// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RAW_PRINT_SCRIPT,
  listWindowsPrinters,
  sendPrinterBytes,
  sendWindowsRawPrinter,
  setPrinterTransportHooks,
  type ChildProcessLike,
  type PrinterTransportHooks,
  type SocketLike,
  type SpawnOptionsLike,
} from '../../server/print/transport';

afterEach(() => {
  setPrinterTransportHooks(null);
});

class FakeChild extends EventEmitter {
  stdinData = '';
  stdin = {
    write: (data: string | Buffer) => {
      this.stdinData += typeof data === 'string' ? data : data.toString('utf8');
      return true;
    },
    end: () => undefined,
  };
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptionsLike;
}

function fakeSpawn(child: FakeChild): {
  hooks: PrinterTransportHooks;
  calls: SpawnCall[];
} {
  const calls: SpawnCall[] = [];
  return {
    calls,
    hooks: {
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return child as unknown as ChildProcessLike;
      },
    },
  };
}

class FakeSocket extends EventEmitter {
  written: Buffer[] = [];
  ended = false;
  destroyed = false;
  write(data: Buffer | string): boolean {
    this.written.push(Buffer.from(data));
    return true;
  }
  end(): this {
    this.ended = true;
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

function fakeConnect(socket: FakeSocket): {
  hooks: PrinterTransportHooks;
  connections: Array<{ host: string; port: number }>;
} {
  const connections: Array<{ host: string; port: number }> = [];
  return {
    connections,
    hooks: {
      connect: (options) => {
        connections.push(options);
        return socket as unknown as SocketLike;
      },
    },
  };
}

describe('sendWindowsRawPrinter', () => {
  const bytes = Buffer.from([0x1b, 0x40, 0x41, 0x42]);

  it('spawns PowerShell on stdin with env-based name/data and resolves on exit 0', async () => {
    const child = new FakeChild();
    const { hooks, calls } = fakeSpawn(child);
    const promise = sendWindowsRawPrinter('EPSON TM-T88VI', bytes, hooks);

    expect(calls).toHaveLength(1);
    expect(calls[0].command.toLowerCase()).toContain('powershell');
    expect(calls[0].args).toEqual(['-NoProfile', '-NonInteractive', '-Command', '-']);
    expect(calls[0].options.env.PRINTER_NAME).toBe('EPSON TM-T88VI');
    expect(
      Buffer.from(String(calls[0].options.env.PRINT_DATA_B64), 'base64'),
    ).toEqual(bytes);
    expect(child.stdinData).toBe(RAW_PRINT_SCRIPT);
    // The printer name never reaches the script text (no injection).
    expect(child.stdinData).not.toContain('EPSON');
    for (const token of [
      'OpenPrinterW',
      'StartDocPrinterW',
      'WritePrinter',
      'EndDocPrinter',
      'PRINTER_NAME',
      'PRINT_DATA_B64',
    ]) {
      expect(RAW_PRINT_SCRIPT).toContain(token);
    }

    child.emit('close', 0);
    await expect(promise).resolves.toBeUndefined();
  });

  it('rejects on non-zero exit with stderr text', async () => {
    const child = new FakeChild();
    const { hooks } = fakeSpawn(child);
    const promise = sendWindowsRawPrinter('EPSON', bytes, hooks);
    child.stderr.emit('data', Buffer.from('OpenPrinter failed: 1801'));
    child.emit('close', 1);
    await expect(promise).rejects.toThrow('OpenPrinter failed: 1801');
  });

  it('rejects on stderr output even when exit code is 0', async () => {
    const child = new FakeChild();
    const { hooks } = fakeSpawn(child);
    const promise = sendWindowsRawPrinter('EPSON', bytes, hooks);
    child.stderr.emit('data', 'some warning');
    child.emit('close', 0);
    await expect(promise).rejects.toThrow('some warning');
  });

  it('rejects on spawn error event and on synchronous spawn throws', async () => {
    const child = new FakeChild();
    const { hooks } = fakeSpawn(child);
    const promise = sendWindowsRawPrinter('EPSON', bytes, hooks);
    child.emit('error', new Error('ENOENT powershell.exe'));
    await expect(promise).rejects.toThrow('ENOENT powershell.exe');

    await expect(
      sendWindowsRawPrinter('EPSON', bytes, {
        spawn: () => {
          throw new Error('spawn blew up');
        },
      }),
    ).rejects.toThrow('spawn blew up');
  });

  it('kills the child and rejects on timeout', async () => {
    const child = new FakeChild();
    const { hooks } = fakeSpawn(child);
    const promise = sendWindowsRawPrinter('EPSON', bytes, {
      ...hooks,
      spawnTimeoutMs: 20,
    });
    await expect(promise).rejects.toThrow(/timed out/);
    expect(child.killed).toBe(true);
  });

  it('rejects when the printer name is empty', async () => {
    const child = new FakeChild();
    const { hooks, calls } = fakeSpawn(child);
    await expect(sendWindowsRawPrinter('   ', bytes, hooks)).rejects.toThrow(/name/i);
    expect(calls).toHaveLength(0);
  });

  it('uses globally installed hooks via setPrinterTransportHooks', async () => {
    const child = new FakeChild();
    const { hooks, calls } = fakeSpawn(child);
    setPrinterTransportHooks(hooks);
    const promise = sendWindowsRawPrinter('Global', bytes);
    expect(calls).toHaveLength(1);
    child.emit('close', 0);
    await expect(promise).resolves.toBeUndefined();
  });
});

describe('listWindowsPrinters', () => {
  it('runs Get-Printer and returns trimmed non-empty lines', async () => {
    const child = new FakeChild();
    const { hooks, calls } = fakeSpawn(child);
    const promise = listWindowsPrinters(hooks);

    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-Printer | Select -ExpandProperty Name',
    ]);
    child.stdout.emit('data', Buffer.from('EPSON TM-T88VI\r\nMicrosoft Print to PDF\r\n'));
    child.stdout.emit('data', Buffer.from('\r\n  Fax  \n'));
    child.emit('close', 0);
    await expect(promise).resolves.toEqual(['EPSON TM-T88VI', 'Microsoft Print to PDF', 'Fax']);
  });

  it('rejects on non-zero exit or stderr', async () => {
    const child = new FakeChild();
    const { hooks } = fakeSpawn(child);
    const promise = listWindowsPrinters(hooks);
    child.stderr.emit('data', Buffer.from('Get-Printer failed'));
    child.emit('close', 1);
    await expect(promise).rejects.toThrow('Get-Printer failed');
  });
});

describe('sendPrinterBytes network transport', () => {
  const bytes = Buffer.from([0x1d, 0x56, 0x66, 0x00]);

  it('connects, writes and ends, resolving on close', async () => {
    const socket = new FakeSocket();
    const { hooks, connections } = fakeConnect(socket);
    const promise = sendPrinterBytes(
      bytes,
      { connection: 'network', host: '192.168.1.50', port: 9101 },
      hooks,
    );
    expect(connections).toEqual([{ host: '192.168.1.50', port: 9101 }]);
    socket.emit('connect');
    expect(socket.written).toEqual([bytes]);
    expect(socket.ended).toBe(true);
    socket.emit('close');
    await expect(promise).resolves.toBeUndefined();
  });

  it('also resolves on end', async () => {
    const socket = new FakeSocket();
    const { hooks } = fakeConnect(socket);
    const promise = sendPrinterBytes(
      bytes,
      { connection: 'network', host: '10.0.0.2' },
      hooks,
    );
    socket.emit('connect');
    socket.emit('end');
    await expect(promise).resolves.toBeUndefined();
  });

  it('rejects on socket error', async () => {
    const socket = new FakeSocket();
    const { hooks } = fakeConnect(socket);
    const promise = sendPrinterBytes(
      bytes,
      { connection: 'network', host: '10.0.0.2', port: 9100 },
      hooks,
    );
    socket.emit('connect');
    socket.emit('error', new Error('ECONNREFUSED'));
    await expect(promise).rejects.toThrow('ECONNREFUSED');
  });

  it('destroys the socket and rejects after the timeout', async () => {
    const socket = new FakeSocket();
    const { hooks } = fakeConnect(socket);
    const promise = sendPrinterBytes(
      bytes,
      { connection: 'network', host: '10.0.0.2', port: 9100 },
      { ...hooks, timeoutMs: 20 },
    );
    await expect(promise).rejects.toThrow(/timed out/);
    expect(socket.destroyed).toBe(true);
  });

  it('rejects missing host/port and delegates usb to the raw printer path', async () => {
    const socket = new FakeSocket();
    const { hooks } = fakeConnect(socket);
    await expect(
      sendPrinterBytes(bytes, { connection: 'network', host: '  ' }, hooks),
    ).rejects.toThrow(/host/i);
    await expect(
      sendPrinterBytes(bytes, { connection: 'network', host: '1.2.3.4', port: 70000 }, hooks),
    ).rejects.toThrow(/port/i);
    await expect(
      sendPrinterBytes(bytes, { connection: 'usb', name: '' }, hooks),
    ).rejects.toThrow(/name/i);
    await expect(
      sendPrinterBytes(
        bytes,
        { connection: 'serial' as 'network' },
        hooks,
      ),
    ).rejects.toThrow(/Unknown printer connection/);

    const child = new FakeChild();
    const { hooks: usbHooks, calls } = fakeSpawn(child);
    const usbPromise = sendPrinterBytes(bytes, { connection: 'usb', name: 'POS-80' }, usbHooks);
    expect(calls).toHaveLength(1);
    expect(calls[0].options.env.PRINTER_NAME).toBe('POS-80');
    child.emit('close', 0);
    await expect(usbPromise).resolves.toBeUndefined();
  });
});
