// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, click, mount, pageText, waitForText } from '../../test/dom';
import { InvoiceFolderCard } from './InvoiceFolderCard';

const toast = vi.hoisted(() => vi.fn());
// `mount` envuelve en el `ToastProvider` real; sólo se reemplaza el hook.
vi.mock('../../lib/notifications/ToastProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useToast: () => ({ showToast: toast }),
}));

const DOWNLOADS = { path: 'C:\\Users\\empleado\\Downloads', isDefault: true };
const CHOSEN = { path: 'D:\\Facturas', isDefault: false };

function installDesktop(initial: DesktopInvoiceFolder) {
  const api = {
    getInvoiceFolder: vi.fn(() => Promise.resolve(initial)),
    pickInvoiceFolder: vi.fn(() => Promise.resolve(CHOSEN)),
    resetInvoiceFolder: vi.fn(() => Promise.resolve(DOWNLOADS)),
  };
  window.parkitDesktop = api as never;
  return api;
}

describe('InvoiceFolderCard', () => {
  beforeEach(() => {
    toast.mockReset();
  });

  afterEach(async () => {
    delete window.parkitDesktop;
    await cleanup();
  });

  it('sin el puente de escritorio no se muestra', async () => {
    await mount(<InvoiceFolderCard />);

    expect(pageText()).not.toContain('Facturas en PDF');
  });

  it('muestra Descargas como default y no ofrece volver a Descargas', async () => {
    installDesktop(DOWNLOADS);
    await mount(<InvoiceFolderCard />);

    await waitForText(DOWNLOADS.path);
    expect(pageText()).toContain('(Descargas, por defecto)');
    expect(pageText()).not.toContain('Volver a Descargas');
  });

  it('«Cambiar carpeta…» abre el selector y muestra la elegida', async () => {
    const api = installDesktop(DOWNLOADS);
    await mount(<InvoiceFolderCard />);
    await waitForText(DOWNLOADS.path);

    await click('Cambiar carpeta…');

    expect(api.pickInvoiceFolder).toHaveBeenCalledTimes(1);
    // El renderer no manda rutas: la única forma de fijarla es el diálogo.
    expect(api.pickInvoiceFolder).toHaveBeenCalledWith();
    await waitForText(CHOSEN.path);
    expect(pageText()).toContain('Volver a Descargas');
    expect(toast).toHaveBeenCalledWith({
      message: 'Carpeta guardada.',
      kind: 'success',
    });
  });

  it('cancelar el selector no avisa nada', async () => {
    const api = installDesktop(CHOSEN);
    api.pickInvoiceFolder.mockResolvedValue(CHOSEN);
    await mount(<InvoiceFolderCard />);
    await waitForText(CHOSEN.path);

    await click('Cambiar carpeta…');

    expect(toast).not.toHaveBeenCalled();
  });

  it('«Volver a Descargas» restablece el default', async () => {
    const api = installDesktop(CHOSEN);
    await mount(<InvoiceFolderCard />);
    await waitForText(CHOSEN.path);

    await click('Volver a Descargas');

    expect(api.resetInvoiceFolder).toHaveBeenCalledTimes(1);
    await waitForText(DOWNLOADS.path);
    expect(pageText()).not.toContain('Volver a Descargas');
  });

  it('si falla, avisa con un error en castellano', async () => {
    const api = installDesktop(DOWNLOADS);
    api.pickInvoiceFolder.mockRejectedValue(new Error('boom'));
    await mount(<InvoiceFolderCard />);
    await waitForText(DOWNLOADS.path);

    await click('Cambiar carpeta…');

    expect(toast).toHaveBeenCalledWith({
      message: 'No se pudo cambiar la carpeta. Probá de nuevo.',
      kind: 'error',
    });
  });
});
