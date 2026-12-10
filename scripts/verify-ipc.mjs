/**
 * Verify the Tauri IPC bridge from inside the running app's webview.
 *
 * Connects to WebView2's CDP endpoint and evaluates an `invoke` call —
 * the same path `saveBlob` uses. If permissions/capabilities are broken
 * this returns the exact rejection instead of a silent UI failure.
 */
const DEBUG_PORT = process.env.CDP_PORT ?? '9222';

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) {
    console.error('NO_PAGE_TARGET');
    process.exit(1);
  }
  console.log('page:', page.url, '|', page.title);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });

  function send(method, params) {
    id += 1;
    const myId = id;
    return new Promise((resolve) => {
      pending.set(myId, resolve);
      ws.send(JSON.stringify({ id: myId, method, params }));
    });
  }

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  const expression = `(async () => {
    const out = {};
    out.hasInternals = typeof window.__TAURI_INTERNALS__ !== 'undefined';
    try {
      out.ping = await window.__TAURI_INTERNALS__.invoke('app_ping');
    } catch (e) {
      out.pingError = (e && e.message) ? e.message : String(e);
    }
    // Probe save_file with missing args. ACL denial reads
    // "not allowed by ACL"; a permission that is granted instead fails
    // arg deserialization, which proves the command is reachable without
    // opening a blocking native dialog.
    try {
      await window.__TAURI_INTERNALS__.invoke('save_file', {});
      out.saveFileProbe = 'unexpectedly succeeded';
    } catch (e) {
      out.saveFileProbe = (e && e.message) ? e.message : String(e);
    }
    return out;
  })()`;

  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });

  console.log(JSON.stringify(result.result?.result?.value ?? result, null, 2));
  ws.close();
}

main().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
