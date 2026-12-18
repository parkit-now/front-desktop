import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  shell,
} from 'electron';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServiceManager, type ServiceConfig } from './services.js';
import { resolveServiceRuntime, type ServiceName } from './serviceRuntime.js';
import { destroyPdfWindows, renderPdfFromHtml } from './pdf.js';
import { rememberSavedFile, showSavedFileInFolder } from './savedFiles.js';
import {
  readInvoiceFolder,
  rememberInvoiceFolder,
  resetInvoiceFolder,
} from './invoiceFolder.js';
import { destroyPrintWindows, listPrinters, printTicketHtml } from './print.js';
import {
  cameraServiceEnv,
  clearCameraTuning,
  readCameraConfig,
  readCameraTuning,
  resolveCameraSource,
  resolveSourceFor,
  writeCameraConfig,
  type CameraConfigInput,
} from './cameraConfig.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const OAUTH_PROTOCOL = 'parkit';

// ── Deep-link (OAuth callback) plumbing ────────────────────────────────────
//
// The renderer runs the social-login flow in the user's real browser and
// asks Supabase to redirect to `parkit://auth/callback#access_token=...`.
// The OS hands that URL back to this process; we forward it to the renderer,
// which applies the session (`hydrateSessionFromUrl`).

let mainWindow: BrowserWindow | null = null;
// Holds a parkit:// URL that arrived before the renderer could receive it
// (cold start via deep link, or a callback during the initial page load).
let pendingDeepLink: string | null = null;

function isDeepLink(value: string): boolean {
  return value.startsWith(`${OAUTH_PROTOCOL}://`);
}

function deliverDeepLink(url: string): void {
  if (!isDeepLink(url)) return;

  const contents = mainWindow?.webContents;
  if (contents && !contents.isLoading()) {
    contents.send('oauth:callback', url);
  } else {
    pendingDeepLink = url;
  }

  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
}

// ── Window ─────────────────────────────────────────────────────────────────

function createWindow(): BrowserWindow {
  const windowIcon = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.png')
    : path.resolve(__dirname, '..', '..', 'build', 'icon.png');
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    icon: windowIcon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  }

  win.webContents.once('did-finish-load', () => {
    if (pendingDeepLink) {
      win.webContents.send('oauth:callback', pendingDeepLink);
      pendingDeepLink = null;
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  return win;
}

/**
 * Le manda al servicio de cámara la configuración guardada en este equipo.
 *
 * Reintenta porque el servicio puede tardar en levantar: con PyInstaller el
 * arranque en frío ronda los segundos, y en desarrollo lo lanza el Makefile en
 * paralelo con Electron. Si no contesta en ese lapso se abandona en silencio —
 * el servicio sigue con su cámara por defecto y el usuario puede volver a
 * guardar desde el panel.
 */
async function applyStoredCameraConfig(port: number): Promise<void> {
  const config = readCameraConfig();
  const source = resolveCameraSource();
  if (!source) return;

  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/config/source`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source,
          cameraId: config.cameraId,
          location: config.location,
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        await pushCameraTuning(port);
        return;
      }
    } catch {
      // Todavía no levantó.
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  console.warn('[camera] no se pudo aplicar la cámara guardada al servicio');
}

/**
 * Reaplica los ajustes de detección calibrados en este equipo.
 *
 * Se manda solo lo guardado: lo que nadie tocó lo resuelve el servicio con sus
 * propios defaults, así no hay dos lugares diciendo cuál es el valor normal.
 */
async function pushCameraTuning(port: number): Promise<void> {
  const tuning = readCameraTuning();
  if (Object.keys(tuning).length === 0) return;
  try {
    await fetch(`http://127.0.0.1:${port}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tuning),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    console.warn('[camera] no se pudieron aplicar los ajustes guardados');
  }
}

// ── App lifecycle ──────────────────────────────────────────────────────────

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  // Windows/Linux: a deep link launches a second instance whose argv carries
  // the URL; forward it to the already-running instance.
  app.on('second-instance', (_event, argv) => {
    const url = argv.find(isDeepLink);
    if (url) {
      deliverDeepLink(url);
    } else if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  // macOS: deep links arrive here (can fire before `whenReady`).
  app.on('open-url', (event, url) => {
    event.preventDefault();
    deliverDeepLink(url);
  });

  // Register parkit:// as this app's URL-scheme handler.
  if (process.defaultApp && process.argv.length >= 2) {
    // Dev run (`electron dist/main/main.js`): point the OS at this invocation.
    app.setAsDefaultProtocolClient(OAUTH_PROTOCOL, process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  } else {
    app.setAsDefaultProtocolClient(OAUTH_PROTOCOL);
  }

  // Cold start on Windows/Linux: the URL is already in our own argv.
  const argvDeepLink = process.argv.find(isDeepLink);
  if (argvDeepLink) pendingDeepLink = argvDeepLink;

  void app.whenReady().then(async () => {
    // userData is only available after app is ready.
    const userData = app.getPath('userData');
    const serviceLogDir = path.join(userData, 'logs', 'services');
    fs.mkdirSync(serviceLogDir, { recursive: true });

    // Runtime-dependent env, layered on top of whatever the resolver decided.
    const runtimeEnv: Partial<Record<ServiceName, Record<string, string>>> = {
      'lpr-service': {
        // La informa por `/health`, para que un arranque posterior distinga un
        // servicio de ESTA versión de uno que sobrevivió a una actualización.
        PARKIT_BUILD_VERSION: app.getVersion(),
      },
      'camera-service': {
        PARKIT_BUILD_VERSION: app.getVersion(),
        // Writable data dir so the service works when the bundle is read-only.
        CAMERA_DB_PATH: path.join(userData, 'camera.db'),
        CAMERA_IMAGES_DIR: path.join(userData, 'images'),
        // La cámara IP de este equipo, si está configurada. Devuelve `{}` cuando
        // no lo está, y entonces el servicio usa su default (la webcam USB): un
        // equipo que todavía no migró sigue andando igual.
        ...cameraServiceEnv(),
      },
    };
    const ports: Record<ServiceName, number> = {
      'lpr-service': 8765,
      'camera-service': 8766,
    };

    const runtime = resolveServiceRuntime();
    const serviceConfigs: ServiceConfig[] = (
      Object.entries(runtime.launchers) as [
        ServiceName,
        ServiceConfig['launcher'],
      ][]
    ).map(([name, launcher]) => ({
      name,
      port: ports[name],
      launcher,
      env: runtimeEnv[name],
      logPath: path.join(serviceLogDir, `${name}.log`),
    }));

    if (runtime.manage) {
      for (const cfg of serviceConfigs) {
        console.log(
          `[main] ${cfg.name}: ${cfg.launcher.source} → ${cfg.launcher.cmd}`,
        );
      }
    } else {
      console.log(
        '[main] service supervision disabled — camera/LPR are expected to be ' +
          'started externally (e.g. service Make targets, PARKIT_MANAGE_SERVICES=0)',
      );
    }

    const services = new ServiceManager(
      serviceConfigs,
      readOrCreateShutdownToken(userData),
      app.getVersion(),
    );
    await services.spawnAll();

    let failed: string[] = [];

    const win = createWindow();
    mainWindow = win;

    const healthCheck: Promise<void> = runtime.manage
      ? services.waitAllHealthy().then((names) => {
          failed = names;
          if (names.length > 0 && !win.isDestroyed()) {
            win.webContents.send('services:failed', names);
          }
        })
      : Promise.resolve();

    // Aplicarle al servicio la cámara guardada, ya arrancado.
    //
    // El `env` del spawn de arriba solo alcanza cuando ES Electron el que lanza
    // el servicio. Si se corre con PARKIT_MANAGE_SERVICES=0 o se adopta uno
    // externo, puede arrancar sin CAMERA_SOURCE y volver a la webcam.
    // Empujar la configuración después hace que
    // funcione sin importar quién arrancó el proceso.
    //
    // Es idempotente: si el servicio ya está en esa cámara, `set_source` corta
    // sin reconectar y el video no se interrumpe.
    //
    // Espera al chequeo de salud: empujar la configuración a un servicio que
    // todavía no levantó no sirve de nada.
    void healthCheck.then(() =>
      applyStoredCameraConfig(ports['camera-service']),
    );

    let shuttingDownServices = false;

    // El panel de configuración necesita `getUserMedia` una vez para que el
    // navegador revele los NOMBRES de las webcams (sin permiso, `enumerateDevices`
    // devuelve los dispositivos con el label vacío).
    //
    // Se concede explícitamente en vez de confiar en el default de Electron, que
    // es justo el tipo de cosa que cambia entre versiones mayores: si algún día
    // pasara a denegar, la lista se quedaría sin nombres sin que nadie entienda
    // por qué. Todo lo demás se niega — esta app no necesita micrófono,
    // ubicación ni notificaciones.
    win.webContents.session.setPermissionRequestHandler(
      (_contents, permission, callback) => {
        callback(permission === 'media');
      },
    );

    // Once the renderer is loaded, forward any health failures so the UI can
    // show an actionable error instead of silently operating with broken
    // services.
    // Si el chequeo terminó ANTES de que el renderer cargara, el `send` de
    // arriba se perdió: no había nadie escuchando. Se reenvía al terminar la
    // carga. El renderer también puede preguntar con `services:getFailed`.
    win.webContents.once('did-finish-load', () => {
      if (failed.length > 0) win.webContents.send('services:failed', failed);
    });

    // Allow the renderer to query health status on demand (e.g. after reload).
    ipcMain.handle('services:getFailed', () => services.getFailedServices());

    function isKnownServiceName(name: string): name is ServiceName {
      return name === 'lpr-service' || name === 'camera-service';
    }

    function notifyServiceRecovered(name: ServiceName): void {
      BrowserWindow.getAllWindows().forEach((candidate) =>
        candidate.webContents.send('services:recovered', name),
      );
    }

    ipcMain.handle('services:start', async (_event, name: string) => {
      if (!isKnownServiceName(name)) return services.getServiceStatus(name);
      const status = await services.startService(name);
      if (status.healthy) notifyServiceRecovered(name);
      return status;
    });

    ipcMain.handle('services:restart', async (_event, name: string) => {
      if (!isKnownServiceName(name)) return services.getServiceStatus(name);
      const status = await services.restartService(name);
      if (status.healthy) notifyServiceRecovered(name);
      return status;
    });

    // Open OAuth consent URLs in the user's default browser.
    ipcMain.handle('shell:openExternal', (_event, url: string) =>
      shell.openExternal(url),
    );

    ipcMain.handle('clipboard:writeText', (_event, value: unknown) => {
      if (typeof value !== 'string' || value.length > 4096)
        return { ok: false };
      try {
        clipboard.writeText(value);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    });

    // ── Cámara ──────────────────────────────────────────────────────────────
    //
    // La contraseña NUNCA cruza hacia el renderer: `readCameraConfig` la omite y
    // solo informa `hasPassword`. El panel manda `password` únicamente cuando el
    // usuario la escribe de nuevo; si no la manda, se conserva la guardada.
    const CAMERA_PORT = ports['camera-service'];

    async function refreshCameraServiceConfig() {
      const status = services.getServiceStatus('camera-service');
      if (status.healthy) await applyStoredCameraConfig(CAMERA_PORT);
      return services.getServiceStatus('camera-service');
    }

    ipcMain.handle('camera:getServiceStatus', () =>
      services.getServiceStatus('camera-service'),
    );

    ipcMain.handle('camera:startService', async () => {
      await services.startService('camera-service');
      const status = await refreshCameraServiceConfig();
      if (status.healthy) notifyServiceRecovered('camera-service');
      return status;
    });

    ipcMain.handle('camera:restartService', async () => {
      await services.restartService('camera-service');
      const status = await refreshCameraServiceConfig();
      if (status.healthy) notifyServiceRecovered('camera-service');
      return status;
    });

    ipcMain.handle('camera:getConfig', () => readCameraConfig());

    // Los ajustes vigentes salen del SERVICIO, no del archivo: el archivo solo
    // tiene lo que alguien cambió, y el panel tiene que mostrar los valores
    // reales con los que está corriendo la detección ahora mismo.
    ipcMain.handle('camera:getTuning', async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${CAMERA_PORT}/config`, {
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) return null;
        return (await res.json()) as unknown;
      } catch {
        return null;
      }
    });

    ipcMain.handle('camera:probe', async (_event, input: CameraConfigInput) => {
      const source = resolveSourceFor(input);
      if (!source) return { ok: false, error: 'falta_direccion' };
      try {
        const res = await fetch(`http://127.0.0.1:${CAMERA_PORT}/probe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source }),
          // El probe del servicio ya corta a los 5 s; este margen es para que
          // el error sea el suyo (descriptivo) y no un timeout nuestro.
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) return { ok: false, error: 'servicio_no_disponible' };
        return (await res.json()) as unknown;
      } catch {
        return { ok: false, error: 'servicio_no_disponible' };
      }
    });

    ipcMain.handle(
      'camera:setConfig',
      async (_event, input: CameraConfigInput) => {
        writeCameraConfig(input);
        const source = resolveCameraSource();
        if (!source) return { ok: true, reconnected: false };
        try {
          // Reconfigurar en caliente evita reiniciar la app entera para probar
          // un cambio de cámara. Si el servicio no contesta, la config igual
          // quedó guardada y se aplica en el próximo arranque.
          const res = await fetch(
            `http://127.0.0.1:${CAMERA_PORT}/config/source`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                source,
                cameraId: input.cameraId,
                location: input.location,
              }),
              signal: AbortSignal.timeout(10_000),
            },
          );
          await pushCameraTuning(CAMERA_PORT);
          return { ok: true, reconnected: res.ok };
        } catch {
          return { ok: true, reconnected: false };
        }
      },
    );

    ipcMain.handle('camera:resetTuning', async () => {
      // Primero el archivo: si el servicio no contestara, igual queremos que el
      // próximo arranque no reviva la calibración vieja.
      clearCameraTuning();
      try {
        const res = await fetch(
          `http://127.0.0.1:${CAMERA_PORT}/config/reset`,
          {
            method: 'POST',
            signal: AbortSignal.timeout(5_000),
          },
        );
        if (!res.ok) return null;
        return (await res.json()) as unknown;
      } catch {
        return null;
      }
    });

    // «Guardar como…» para archivos que arma el renderer (el PDF de una
    // factura). El renderer sólo propone el NOMBRE: la carpeta la elige la
    // persona en el diálogo, y `basename` descarta cualquier ruta que venga.
    //
    // El diálogo abre en la carpeta de facturas de este usuario del sistema
    // (`invoiceFolder.ts`), y la carpeta donde terminó guardando pasa a ser
    // la próxima propuesta.
    ipcMain.handle(
      'file:saveAs',
      async (
        _event,
        payload: { defaultName: string; data: Uint8Array },
      ): Promise<
        | { ok: true; path: string }
        | { ok: false; reason: 'canceled' | 'write-failed'; detail?: string }
      > => {
        const defaultName = path.basename(payload.defaultName) || 'archivo';
        const options = {
          defaultPath: path.join((await readInvoiceFolder()).path, defaultName),
          filters: defaultName.toLowerCase().endsWith('.pdf')
            ? [{ name: 'PDF', extensions: ['pdf'] }]
            : [],
        };
        const result = mainWindow
          ? await dialog.showSaveDialog(mainWindow, options)
          : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) {
          return { ok: false, reason: 'canceled' };
        }
        try {
          await fs.promises.writeFile(
            result.filePath,
            Buffer.from(payload.data),
          );
          rememberSavedFile(result.filePath);
          rememberInvoiceFolder(path.dirname(result.filePath));
          return { ok: true, path: result.filePath };
        } catch (error) {
          return {
            ok: false,
            reason: 'write-failed',
            detail: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );

    // Configuración de la carpeta de facturas. Ninguno recibe argumentos: la
    // única forma de fijar una ruta es elegirla en el diálogo nativo.
    ipcMain.handle('invoiceFolder:get', () => readInvoiceFolder());
    ipcMain.handle('invoiceFolder:pick', async () => {
      const current = await readInvoiceFolder();
      const options = {
        defaultPath: current.path,
        properties: ['openDirectory', 'createDirectory'] as Array<
          'openDirectory' | 'createDirectory'
        >,
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options);
      const picked = result.filePaths[0];
      if (result.canceled || !picked) return current;
      rememberInvoiceFolder(picked);
      return readInvoiceFolder();
    });
    ipcMain.handle('invoiceFolder:reset', () => {
      resetInvoiceFolder();
      return readInvoiceFolder();
    });

    ipcMain.handle('file:showInFolder', (_event, filePath: unknown) =>
      showSavedFileInFolder(filePath),
    );

    // El PDF de una factura: el renderer arma el HTML del comprobante y acá
    // se imprime a PDF con el Chromium de Electron (el backend ya no lo hace).
    ipcMain.handle('pdf:fromHtml', (_event, payload: { html: string }) =>
      renderPdfFromHtml(payload?.html),
    );

    ipcMain.handle('printer:list', () => listPrinters(mainWindow));
    ipcMain.handle(
      'printer:printTicket',
      (_event, payload: { html: string; deviceName: string | null }) =>
        printTicketHtml(mainWindow, payload),
    );

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow();
      }
    });

    app.on('before-quit', (event) => {
      if (shuttingDownServices) return;
      destroyPrintWindows();
      destroyPdfWindows();
      event.preventDefault();
      shuttingDownServices = true;
      void services.stopAll().finally(() => app.quit());
    });
  });
}

/**
 * El token que autoriza `POST /shutdown` de los servicios, estable por equipo.
 *
 * ANTES ERA ALEATORIO POR EJECUCIÓN, Y ESO IMPEDÍA LIMPIAR
 *
 * Si un servicio sobrevivía al cierre de la app, el arranque siguiente no
 * tenía forma de pedirle que se fuera: su token era el de la ejecución
 * anterior y rechazaba el nuevo. Quedaba reteniendo el puerto —y la conexión
 * con la cámara— hasta que alguien lo mataba a mano.
 *
 * Guardarlo no lo debilita. Lo que protege de verdad contra una página web
 * local es que el token viaja en un header propio, y un header propio obliga
 * a un preflight CORS que el servicio no concede. El valor en sí nunca se
 * expone al renderer.
 */
function readOrCreateShutdownToken(userData: string): string {
  const file = path.join(userData, 'service-shutdown-token');
  try {
    const stored = fs.readFileSync(file, 'utf8').trim();
    if (stored.length >= 32) return stored;
  } catch {
    // No existe todavía, o no se puede leer: se crea abajo.
  }

  const token = randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(file, token, { mode: 0o600 });
  } catch (error) {
    // Sin disco el token igual sirve para ESTA ejecución; lo único que se
    // pierde es poder retirar un servicio viejo en el próximo arranque.
    console.warn('[main] no se pudo guardar el token de cierre', error);
  }
  return token;
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
