// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const DOWNLOADS = '/home/empleado/Descargas';
const appMock = vi.hoisted(() => ({
  getPath: (name: string) =>
    name === 'downloads' ? '/home/empleado/Descargas' : '/tmp/parkit-test',
}));
vi.mock('electron', () => ({ app: appMock }));

// El "disco": el archivo de preferencia y qué directorios existen.
const disk = vi.hoisted(() => ({
  content: null as string | null,
  dirs: new Set<string>(),
}));
const fsMock = vi.hoisted(() => ({
  readFileSync: vi.fn(() => {
    if (disk.content === null) throw new Error('ENOENT');
    return disk.content;
  }),
  writeFileSync: vi.fn((_p: string, data: string) => {
    disk.content = data;
  }),
  rmSync: vi.fn(() => {
    disk.content = null;
  }),
  promises: {
    stat: vi.fn((dir: string) =>
      disk.dirs.has(dir)
        ? Promise.resolve({ isDirectory: () => true })
        : Promise.reject(new Error('ENOENT')),
    ),
  },
}));
vi.mock('node:fs', () => ({ default: fsMock, ...fsMock }));

// Imported after the mocks are registered.
import {
  readInvoiceFolder,
  rememberInvoiceFolder,
  resetInvoiceFolder,
} from './invoiceFolder.js';

describe('invoiceFolder', () => {
  beforeEach(() => {
    disk.content = null;
    disk.dirs = new Set();
    vi.clearAllMocks();
  });

  it('sin preferencia guardada propone Descargas', async () => {
    expect(await readInvoiceFolder()).toEqual({
      path: DOWNLOADS,
      isDefault: true,
    });
  });

  it('recuerda la carpeta elegida', async () => {
    disk.dirs.add('/srv/facturas');

    rememberInvoiceFolder('/srv/facturas');

    expect(await readInvoiceFolder()).toEqual({
      path: '/srv/facturas',
      isDefault: false,
    });
  });

  it('si la carpeta guardada ya no existe, vuelve a Descargas', async () => {
    // Un pendrive desenchufado o una carpeta borrada: proponerla dejaría el
    // diálogo en un lugar arbitrario.
    rememberInvoiceFolder('/media/pendrive/facturas');

    expect(await readInvoiceFolder()).toEqual({
      path: DOWNLOADS,
      isDefault: true,
    });
  });

  it('un archivo corrupto degrada a Descargas sin tirar', async () => {
    disk.content = '{no es json';

    expect(await readInvoiceFolder()).toEqual({
      path: DOWNLOADS,
      isDefault: true,
    });
  });

  it('ignora una ruta relativa en el archivo', async () => {
    disk.content = JSON.stringify({ path: 'facturas' });
    disk.dirs.add('facturas');

    expect((await readInvoiceFolder()).isDefault).toBe(true);
  });

  it('reset vuelve a Descargas', async () => {
    disk.dirs.add('/srv/facturas');
    rememberInvoiceFolder('/srv/facturas');

    resetInvoiceFolder();

    expect(await readInvoiceFolder()).toEqual({
      path: DOWNLOADS,
      isDefault: true,
    });
  });

  it('no poder escribir la preferencia no tira', () => {
    fsMock.writeFileSync.mockImplementationOnce(() => {
      throw new Error('EACCES');
    });

    expect(() => rememberInvoiceFolder('/srv/facturas')).not.toThrow();
  });
});
