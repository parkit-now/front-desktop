import { FolderOpen, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useToast } from '../../lib/notifications/ToastProvider';

/**
 * Dónde se proponen guardar los PDF de las facturas en ESTE equipo.
 *
 * Es por usuario del sistema operativo, no por cuenta de Parkit ni por
 * estacionamiento: en una PC compartida, cada sesión de Windows tiene la suya.
 * La ruta la guarda el proceso main (`electron/invoiceFolder.ts`); desde acá
 * sólo se puede pedir el selector nativo o volver al default.
 */
export function InvoiceFolderCard() {
  // Fuera de Electron (vista previa web, tests) no hay dónde guardar nada.
  const supported = Boolean(window.parkitDesktop?.getInvoiceFolder);
  const { showToast } = useToast();
  const [folder, setFolder] = useState<DesktopInvoiceFolder | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    void window.parkitDesktop
      ?.getInvoiceFolder()
      .then((value) => {
        if (!cancelled) setFolder(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [supported]);

  if (!supported) return null;

  async function run(
    action: () => Promise<DesktopInvoiceFolder> | undefined,
    successMessage: (next: DesktopInvoiceFolder) => string | null,
  ): Promise<void> {
    setBusy(true);
    try {
      const next = await action();
      if (!next) return;
      const message = successMessage(next);
      setFolder(next);
      if (message) showToast({ message, kind: 'success' });
    } catch {
      showToast({
        message: 'No se pudo cambiar la carpeta. Probá de nuevo.',
        kind: 'error',
      });
    } finally {
      setBusy(false);
    }
  }

  function handlePick(): Promise<void> {
    const previous = folder?.path;
    return run(
      () => window.parkitDesktop?.pickInvoiceFolder(),
      // Cancelar el selector devuelve la misma carpeta: no hay nada que avisar.
      (next) => (next.path !== previous ? 'Carpeta guardada.' : null),
    );
  }

  function handleReset(): Promise<void> {
    return run(
      () => window.parkitDesktop?.resetInvoiceFolder(),
      () => 'Se vuelve a usar Descargas.',
    );
  }

  return (
    <section className="dashboard-card">
      <h2>Facturas en PDF</h2>
      <p className="muted">
        Al descargar una factura, el diálogo para guardarla se abre en esta
        carpeta. Es una configuración de esta computadora y de tu usuario de
        Windows. Si guardás en otra, la próxima vez se abre ahí.
      </p>

      <div className="printer-panel-field">
        <span className="form-label">Carpeta</span>
        {folder === null ? (
          <p className="muted">Buscando carpeta...</p>
        ) : (
          <p className="invoice-folder-path" title={folder.path}>
            {folder.path}
            {folder.isDefault ? (
              <span className="muted"> (Descargas, por defecto)</span>
            ) : null}
          </p>
        )}
      </div>

      <div className="printer-panel-actions">
        <button
          type="button"
          className="primary-button compact"
          onClick={() => void handlePick()}
          disabled={busy || folder === null}
        >
          <FolderOpen size={15} aria-hidden="true" />
          Cambiar carpeta…
        </button>
        {folder && !folder.isDefault ? (
          <button
            type="button"
            className="ghost-button compact"
            onClick={() => void handleReset()}
            disabled={busy}
          >
            <RotateCcw size={15} aria-hidden="true" />
            Volver a Descargas
          </button>
        ) : null}
      </div>
    </section>
  );
}
