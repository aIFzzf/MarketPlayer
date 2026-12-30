const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const dotenv = require('dotenv');

function checkHealth(url, signal) {
  return new Promise(resolve => {
    const request = http.get(url, { signal, timeout: 1000 }, response => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

function isExternalUrl(value) {
  try {
    return ['https:', 'http:', 'longbridge:', 'futunn:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function installNavigation(window, origin, shell, onError) {
  let oauthNavigation = false;
  const isHttps = value => { try { return new URL(value).protocol === 'https:'; } catch { return false; } };
  const startsOAuth = value => {
    try {
      const url = new URL(value), params = url.searchParams;
      return url.protocol === 'https:' && params.get('response_type') === 'code' &&
        params.get('redirect_uri') === `${origin}/api/account/broker/longbridge/oauth/callback` &&
        params.get('code_challenge_method') === 'S256' && /^[\w-]{43}$/.test(params.get('state') || '') &&
        /^[\w-]{43}$/.test(params.get('code_challenge') || '');
    } catch { return false; }
  };
  const isInternal = value => {
    try { return new URL(value).origin === origin; }
    catch { return false; }
  };
  const openExternal = value => {
    if (isExternalUrl(value)) shell.openExternal(value).catch(onError);
  };
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isInternal(url) || (oauthNavigation && isHttps(url)) || startsOAuth(url)) {
      if (startsOAuth(url)) oauthNavigation = true;
      window.loadURL(url).catch(onError);
    } else openExternal(url);
    return { action: 'deny' };
  });
  for (const event of ['will-navigate', 'will-redirect']) {
    window.webContents.on(event, (navigation, url) => {
      if (isInternal(url)) { oauthNavigation = false; return; }
      // Keep OAuth in the same sandboxed session so the HttpOnly callback cookie
      // survives login. HTTPS identity-provider redirects may follow discovery.
      if (startsOAuth(url)) oauthNavigation = true;
      if (oauthNavigation && isHttps(url)) return;
      navigation.preventDefault();
      openExternal(url);
    });
  }
  window.webContents.on('will-attach-webview', event => event.preventDefault());
}

/** Only a backend started by this app is owned (and stopped) by this app. */
function createBackendController({
  healthUrl, entrypoint, cwd, env, execPath = process.execPath,
  spawnProcess = spawn, healthCheck = checkHealth,
  startupTimeoutMs = 60000, pollIntervalMs = 300, shutdownTimeoutMs = 15000,
  externalOnly = false,
  onUnexpectedExit = () => {},
}) {
  const abort = new AbortController();
  let child;
  let exited = false;
  let ready = false;
  let failure;
  let diagnostics = '';
  let startPromise;
  let stopPromise;

  function start() {
    if (startPromise) return startPromise;
    startPromise = (async () => {
      if (abort.signal.aborted) throw new Error('Startup cancelled');
      const running = await healthCheck(healthUrl, abort.signal);
      if (abort.signal.aborted) throw new Error('Startup cancelled');
      if (running) return;
      if (externalOnly) {
        throw new Error(`External MarketPlayer control-plane daemon is not reachable at ${healthUrl}`);
      }

      // Electron supplies the Node runtime; no separate Node installation is needed.
      child = spawnProcess(execPath, [entrypoint], {
        cwd,
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const capture = chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-6000); };
      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);
      const failed = error => {
        failure = error;
        if (ready && !abort.signal.aborted) onUnexpectedExit(error);
      };
      child.once('error', error => failed(new Error(`Cannot start backend: ${error.message}`)));
      child.once('exit', (code, signal) => {
        exited = true;
        failed(new Error(`Backend exited (${signal || `code ${code}`}).\n${diagnostics}`));
      });
      const deadline = Date.now() + startupTimeoutMs;
      while (!abort.signal.aborted && Date.now() < deadline) {
        if (failure) throw failure;
        const healthy = await healthCheck(healthUrl, abort.signal);
        if (failure) throw failure;
        if (abort.signal.aborted) break;
        if (healthy) { ready = true; return; }
        await delay(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), undefined,
          { signal: abort.signal });
      }
      if (abort.signal.aborted) throw new Error('Startup cancelled');
      throw new Error(`Backend did not become healthy within ${startupTimeoutMs / 1000}s.\n${diagnostics}`);
    })();
    return startPromise;
  }

  function stop() {
    if (stopPromise) return stopPromise;
    abort.abort();
    stopPromise = new Promise(resolve => {
      if (!child?.pid || exited) { resolve(); return; }
      const finish = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish();
      }, shutdownTimeoutMs);
      child.once('exit', finish);
      child.kill('SIGTERM');
    });
    return stopPromise;
  }

  return { start, stop };
}

function createDesktopApp({ app, BrowserWindow, dialog, shell }, options = {}) {
  let window;
  let opening;
  let backend;
  let quitting = false;
  let shutdownComplete = false;
  let errorShown = false;
  let envPath;
  let cwd;

  function reportError(error) {
    if (quitting || errorShown) return;
    errorShown = true;
    dialog.showErrorBox('MarketPlayer could not start', [
      error.message,
      `Check your configuration in ${envPath || path.join(app.getPath('userData'), '.env')}.`,
      'Ensure PostgreSQL and Redis are running and DATABASE_URL / REDIS_URL are correct.',
      `Backend logs: ${path.join(cwd || app.getPath('userData'), 'logs')}`,
    ].join('\n\n'));
    app.quit();
  }

  async function openWindow() {
    if (quitting || !backend) return;
    if (window && !window.isDestroyed()) { window.show(); window.focus(); return; }
    if (opening) return opening;
    opening = (async () => {
      const current = new BrowserWindow({
        width: 1480, height: 940, title: 'MarketPlayer',
        backgroundColor: '#0c131d', show: false,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
      });
      window = current;
      current.on('closed', () => { if (window === current) window = undefined; });
      current.once('ready-to-show', () => { if (!quitting && !current.isDestroyed()) current.show(); });
      installNavigation(current, origin, shell, reportError);
      await current.loadFile(path.join(__dirname, 'splash.html'));
      await backend.start();
      if (!quitting && !current.isDestroyed()) await current.loadURL(`${origin}/dashboard/trade.html`);
    })().catch(reportError).finally(() => { opening = undefined; });
    return opening;
  }

  let origin;
  // Prevent two desktop instances from racing to spawn the same backend.
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  app.on('second-instance', () => { void openWindow(); });
  app.on('activate', () => { if (app.isReady()) void openWindow(); });
  app.on('window-all-closed', () => {
    if ((options.platform || process.platform) !== 'darwin') app.quit();
  });
  app.on('before-quit', event => {
    quitting = true;
    if (shutdownComplete || !backend) return;
    event.preventDefault();
    backend.stop().then(() => { shutdownComplete = true; app.quit(); });
  });

  const ready = app.whenReady().then(async () => {
    if (quitting) return;
    // `electron electron/main.js` sets app.getAppPath() to electron/, not the repo root.
    const root = path.resolve(__dirname, '..');
    cwd = app.isPackaged ? app.getPath('userData') : root;
    mkdirSync(cwd, { recursive: true });
    envPath = path.join(cwd, '.env');
    const env = { ...process.env };
    dotenv.config({ path: envPath, processEnv: env });
    const port = Number(env.PORT || 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
    origin = `http://localhost:${port}`;
    backend = (options.createBackend || createBackendController)({
      healthUrl: `${origin}/api/health`,
      entrypoint: path.join(root, 'dist/index.js'), cwd,
      externalOnly: env.MARKETPLAYER_EXTERNAL_BACKEND === '1' || env.MARKETPLAYER_EXTERNAL_BACKEND === 'true',
      env: { ...env, PORT: String(port), PUBLIC_BASE_URL: env.PUBLIC_BASE_URL || origin, PROMPT_DIR: env.PROMPT_DIR || path.join(root, 'prompts') },
      onUnexpectedExit: reportError,
    });
    await openWindow();
  }).catch(reportError);
  return { ready };
}

module.exports = { checkHealth, isExternalUrl, installNavigation, createBackendController, createDesktopApp };

if (require.main === module) createDesktopApp(require('electron'));
