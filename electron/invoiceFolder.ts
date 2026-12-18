import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

/**
 * La carpeta donde se proponen guardar los PDF de las facturas.
 *
 * Vive en `userData` (`%APPDATA%\Parkit` en Windows), que es POR USUARIO DEL
 * SISTEMA: en una PC compartida, el dueño y el empleado usan cada uno su
 * sesión de Windows y cada uno tiene la suya sin hacer nada especial. Tampoco
 * viaja con la cuenta de Parkit: en otra computadora se arranca de cero.
 *
 * Pasó en un estacionamiento real: el diálogo le proponía al empleado una
 * carpeta del administrador, y Windows le pedía la contraseña del admin cada
 * vez que guardaba una factura.
 *
 * La ruta la escribe SOLO el proceso main, con rutas que salieron de un
 * diálogo nativo. El renderer no puede mandar una.
 */
export interface InvoiceFolder {
  path: string;
  /** `true` cuando no hay una guardada (o ya no existe) y se usa Descargas. */
  isDefault: boolean;
}

const FILE_NAME = 'invoice-folder.json';

function configPath(): string {
  return path.join(app.getPath('userData'), FILE_NAME);
}

function readStoredPath(): string | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const value = (parsed as Record<string, unknown>).path;
    return typeof value === 'string' && path.isAbsolute(value) ? value : null;
  } catch {
    return null;
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Nunca tira. Si la guardada ya no existe (se borró, era un pendrive que no
 * está enchufado), cae a Descargas: proponer una carpeta inexistente deja el
 * diálogo en un lugar arbitrario.
 */
export async function readInvoiceFolder(): Promise<InvoiceFolder> {
  const stored = readStoredPath();
  if (stored && (await isDirectory(stored))) {
    return { path: stored, isDefault: false };
  }
  return { path: app.getPath('downloads'), isDefault: true };
}

/** Nunca tira: no poder recordarla no puede hacer fallar un guardado. */
export function rememberInvoiceFolder(dir: string): void {
  try {
    fs.writeFileSync(configPath(), JSON.stringify({ path: dir }));
  } catch {
    // Sin preferencia guardada, la próxima vez propone Descargas.
  }
}

export function resetInvoiceFolder(): void {
  try {
    fs.rmSync(configPath(), { force: true });
  } catch {
    // Idem: lo peor que pasa es que siga proponiendo la anterior.
  }
}
