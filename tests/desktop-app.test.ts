import { EventEmitter } from 'node:events';
import path from 'node:path';

jest.mock('dotenv', () => ({ config: jest.fn() }));

const {
  createBackendController, createDesktopApp, installNavigation, isExternalUrl,
} = require('../electron/main');

class BackendChild extends EventEmitter {
  pid = 12345;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = jest.fn((signal: string) => {
    queueMicrotask(() => this.emit('exit', null, signal));
    return true;
  });
}

function backendFixture(overrides = {}) {
  const child = new BackendChild();
  const spawnProcess = jest.fn(() => child);
  const healthCheck = jest.fn().mockResolvedValue(false);
  const onUnexpectedExit = jest.fn();
  const controller = createBackendController({
    healthUrl: 'http://localhost:3456/api/health', entrypoint: '/app/dist/index.js',
    cwd: '/data', env: { PORT: '3456' }, execPath: '/app/Electron',
    spawnProcess, healthCheck, onUnexpectedExit,
    startupTimeoutMs: 30, pollIntervalMs: 1, shutdownTimeoutMs: 5,
    ...overrides,
  });
  return { controller, child, spawnProcess, healthCheck, onUnexpectedExit };
}

describe('desktop backend ownership', () => {
  it('reuses a healthy backend without spawning or stopping it', async () => {
    const { controller, healthCheck, spawnProcess } = backendFixture();
    healthCheck.mockResolvedValue(true);
    const starting = controller.start();
    expect(controller.start()).toBe(starting);
    await starting;
    await controller.stop();
    expect(healthCheck).toHaveBeenCalledWith('http://localhost:3456/api/health', expect.any(AbortSignal));
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('spawns the compiled backend using the bundled Node runtime and waits for health', async () => {
    const { controller, healthCheck, spawnProcess } = backendFixture({ startupTimeoutMs: 1000 });
    healthCheck.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await controller.start();
    expect(healthCheck).toHaveBeenCalledTimes(3);
    expect(spawnProcess).toHaveBeenCalledWith('/app/Electron', ['/app/dist/index.js'], {
      cwd: '/data', env: { PORT: '3456', ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    await controller.stop();
  });

  it('reports an early backend exit with DB / Redis diagnostics', async () => {
    const { controller, child, healthCheck } = backendFixture();
    healthCheck.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
      child.stderr.emit('data', Buffer.from('Redis connection refused'));
      child.emit('exit', 1, null);
      return false;
    });
    await expect(controller.start()).rejects.toThrow('Redis connection refused');
    await controller.stop();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('reports spawn errors', async () => {
    const { controller, child, spawnProcess } = backendFixture();
    spawnProcess.mockImplementation(() => {
      queueMicrotask(() => child.emit('error', new Error('ENOENT')));
      return child;
    });
    await expect(controller.start()).rejects.toThrow('Cannot start backend: ENOENT');
    await controller.stop();
  });

  it('times out if health never returns 200 and stops the child', async () => {
    const { controller, child } = backendFixture({ startupTimeoutMs: 5 });
    await expect(controller.start()).rejects.toThrow('did not become healthy');
    await controller.stop();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('cancels startup before spawning when quit happens during the initial probe', async () => {
    const { controller, healthCheck, spawnProcess } = backendFixture();
    let finish!: (healthy: boolean) => void;
    healthCheck.mockReturnValue(new Promise<boolean>(resolve => { finish = resolve; }));
    const starting = controller.start();
    await controller.stop();
    finish(false);
    await expect(starting).rejects.toThrow('Startup cancelled');
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('stops only once, waits for child exit, and suppresses exit errors while quitting', async () => {
    const { controller, child, healthCheck, onUnexpectedExit } = backendFixture();
    healthCheck.mockResolvedValueOnce(false).mockResolvedValue(true);
    await controller.start();
    child.kill.mockImplementation(() => true);
    const stopping = controller.stop();
    expect(controller.stop()).toBe(stopping);
    let finished = false;
    void stopping.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    child.emit('exit', 0, null);
    await stopping;
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(onUnexpectedExit).not.toHaveBeenCalled();
  });

  it('force kills a child that does not exit after SIGTERM', async () => {
    const { controller, child, healthCheck } = backendFixture();
    healthCheck.mockResolvedValueOnce(false).mockResolvedValue(true);
    await controller.start();
    child.kill.mockImplementation(() => true);
    await controller.stop();
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  });

  it('reports an unexpected exit after the dashboard becomes ready', async () => {
    const { controller, child, healthCheck, onUnexpectedExit } = backendFixture();
    healthCheck.mockResolvedValueOnce(false).mockResolvedValue(true);
    await controller.start();
    child.emit('exit', 1, null);
    expect(onUnexpectedExit).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('code 1') }));
    await controller.stop();
  });
});

class DesktopWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: jest.fn() });
  loadFile = jest.fn(async () => {});
  loadURL = jest.fn(async (_url: string) => {});
  show = jest.fn();
  focus = jest.fn();
  isDestroyed = jest.fn(() => false);
}

describe('desktop navigation', () => {
  it.each(['https://example.com', 'longbridge://trade?symbol=AAPL', 'futunn://trade', 'http://example.com'])(
    'opens %s externally for both popups and navigation', async url => {
      const window = new DesktopWindow();
      const shell = { openExternal: jest.fn().mockResolvedValue(undefined) };
      installNavigation(window, 'http://localhost:3456', shell, jest.fn());
      const handler = window.webContents.setWindowOpenHandler.mock.calls[0][0];
      expect(handler({ url })).toEqual({ action: 'deny' });
      for (const event of ['will-navigate', 'will-redirect']) {
        const navigation = { preventDefault: jest.fn() };
        window.webContents.emit(event, navigation, url);
        expect(navigation.preventDefault).toHaveBeenCalled();
      }
      expect(shell.openExternal).toHaveBeenCalledTimes(3);
      expect(shell.openExternal).toHaveBeenCalledWith(url);
      expect(window.loadURL).not.toHaveBeenCalled();
    },
  );

  it('keeps PKCE login and HTTPS provider redirects in the cookie-bearing app session, then restores normal navigation', () => {
    const window = new DesktopWindow(), shell = { openExternal: jest.fn().mockResolvedValue(undefined) };
    const origin = 'http://localhost:3456';
    installNavigation(window, origin, shell, jest.fn());
    const params = new URLSearchParams({ response_type: 'code', redirect_uri: origin + '/api/account/broker/longbridge/oauth/callback',
      state: 's'.repeat(43), code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' });
    for (const url of ['https://mcp.longbridge.com/authorize?' + params, 'https://login.longbridge.com/login',
      origin + '/api/account/broker/longbridge/oauth/callback?code=code&state=' + 's'.repeat(43)]) {
      const event = { preventDefault: jest.fn() };
      window.webContents.emit('will-redirect', event, String(url)); expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(shell.openExternal).not.toHaveBeenCalled();
    const event = { preventDefault: jest.fn() };
    window.webContents.emit('will-navigate', event, 'https://example.com'); expect(event.preventDefault).toHaveBeenCalled();
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com');
  });

  it('keeps same-origin navigation in the app and handles same-origin popups in its window', () => {
    const window = new DesktopWindow();
    const shell = { openExternal: jest.fn() };
    installNavigation(window, 'http://localhost:3456', shell, jest.fn());
    const navigation = { preventDefault: jest.fn() };
    const url = 'http://localhost:3456/dashboard/trade.html';
    window.webContents.emit('will-navigate', navigation, url);
    expect(navigation.preventDefault).not.toHaveBeenCalled();
    window.webContents.setWindowOpenHandler.mock.calls[0][0]({ url });
    expect(window.loadURL).toHaveBeenCalledWith(url);
    expect(shell.openExternal).not.toHaveBeenCalled();
  });

  it.each(['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,test', 'invalid-url'])(
    'blocks unsafe URL %s', url => {
      expect(isExternalUrl(url)).toBe(false);
      const window = new DesktopWindow();
      const shell = { openExternal: jest.fn() };
      installNavigation(window, 'http://localhost:3456', shell, jest.fn());
      const event = { preventDefault: jest.fn() };
      window.webContents.emit('will-navigate', event, url);
      expect(event.preventDefault).toHaveBeenCalled();
      expect(window.webContents.setWindowOpenHandler.mock.calls[0][0]({ url })).toEqual({ action: 'deny' });
      expect(shell.openExternal).not.toHaveBeenCalled();
    },
  );
});

function desktopFixture() {
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    requestSingleInstanceLock: jest.fn(() => true),
    quit: jest.fn(), whenReady: jest.fn().mockResolvedValue(undefined), isReady: () => true,
    getAppPath: () => path.resolve(__dirname, '..'),
    getPath: () => path.resolve(__dirname, '..'),
  });
  const windows: DesktopWindow[] = [];
  const BrowserWindow = jest.fn(() => { const window = new DesktopWindow(); windows.push(window); return window; });
  const dialog = { showErrorBox: jest.fn() };
  const backend = { start: jest.fn().mockResolvedValue(undefined), stop: jest.fn().mockResolvedValue(undefined) };
  const createBackend = jest.fn(() => backend);
  const electron = { app, BrowserWindow, dialog, shell: { openExternal: jest.fn() } };
  return { electron, app, BrowserWindow, windows, dialog, backend, createBackend };
}

describe('desktop app lifecycle', () => {
  it('shows a secure dark window with a splash before loading the dashboard', async () => {
    const { electron, BrowserWindow, windows, createBackend } = desktopFixture();
    const runtime = createDesktopApp(electron, { createBackend, platform: 'darwin' });
    await runtime.ready;
    expect(BrowserWindow).toHaveBeenCalledWith(expect.objectContaining({
      width: 1480, height: 940, backgroundColor: '#0c131d',
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
    }));
    expect(windows[0].loadFile).toHaveBeenCalledWith(expect.stringContaining('splash.html'));
    expect(windows[0].loadURL).toHaveBeenCalledWith(expect.stringMatching(/^http:\/\/localhost:\d+\/dashboard\/trade.html$/));
    expect(windows[0].loadFile.mock.invocationCallOrder[0]).toBeLessThan(windows[0].loadURL.mock.invocationCallOrder[0]);
  });

  it('keeps running on macOS when the last window closes and recreates it on activate', async () => {
    const { electron, app, windows, backend, createBackend } = desktopFixture();
    await createDesktopApp(electron, { createBackend, platform: 'darwin' }).ready;
    windows[0].isDestroyed.mockReturnValue(true);
    windows[0].emit('closed');
    app.emit('window-all-closed');
    expect(app.quit).not.toHaveBeenCalled();
    app.emit('activate');
    await new Promise(resolve => setImmediate(resolve));
    expect(windows).toHaveLength(2);
    expect(createBackend).toHaveBeenCalledTimes(1);
    expect(backend.stop).not.toHaveBeenCalled();
  });

  it('waits for backend shutdown before allowing quit', async () => {
    const { electron, app, backend, createBackend } = desktopFixture();
    await createDesktopApp(electron, { createBackend }).ready;
    let stopped!: () => void;
    backend.stop.mockReturnValue(new Promise<void>(resolve => { stopped = resolve; }));
    const event = { preventDefault: jest.fn() };
    app.emit('before-quit', event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(app.quit).not.toHaveBeenCalled();
    stopped();
    await new Promise(resolve => setImmediate(resolve));
    expect(app.quit).toHaveBeenCalledTimes(1);
    const finalQuit = { preventDefault: jest.fn() };
    app.emit('before-quit', finalQuit);
    expect(finalQuit.preventDefault).not.toHaveBeenCalled();
  });

  it('shows actionable DB / Redis / configuration errors and quits on boot failure', async () => {
    const { electron, app, dialog, backend, createBackend, windows } = desktopFixture();
    backend.start.mockRejectedValue(new Error('PostgreSQL connection refused'));
    await createDesktopApp(electron, { createBackend }).ready;
    expect(dialog.showErrorBox).toHaveBeenCalledWith('MarketPlayer could not start', expect.stringMatching(/PostgreSQL connection refused[\s\S]*\.env[\s\S]*REDIS_URL[\s\S]*logs/));
    expect(windows[0].loadURL).not.toHaveBeenCalled();
    expect(app.quit).toHaveBeenCalled();
  });

  it('quits a second desktop instance before it can start a backend', () => {
    const { electron, app, createBackend } = desktopFixture();
    app.requestSingleInstanceLock.mockReturnValue(false);
    createDesktopApp(electron, { createBackend });
    expect(app.quit).toHaveBeenCalled();
    expect(createBackend).not.toHaveBeenCalled();
  });
});
