import { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { voidInvoice } from '../../lib/api/arca';
import type { LocalInvoice } from '../../lib/db/localDb';
import { localDb } from '../../lib/db/localDb';
import { translateApiError } from '../../lib/api/translate';
import { formatArs } from '../../lib/format/argentina';
import { useToast } from '../../lib/notifications/ToastProvider';
import { useEscapeKey } from '../../lib/ui/useEscapeKey';
import { formatVoucherNumber, voucherLabel } from './invoiceUtils';

/** Solo los dígitos: `0003-00000123` y `000300000123` valen lo mismo. */
const digits = (value: string) => value.replace(/\D/g, '');

const dateTime = (value: string | null | undefined) =>
  value
    ? new Intl.DateTimeFormat('es-AR', {
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date(value))
    : '';

/**
 * Anular una factura emitida porque el dueño ya hizo la nota de crédito en
 * ARCA. Es excepcional y a propósito tiene fricción: aviso de que Parkit no
 * toca ARCA, número de la nota de crédito, motivo y el número de la factura
 * tipeado para confirmar. Gemelo de `VoidInvoiceDialog` de la web.
 *
 * Solo con conexión: no se encola. Anular offline y que el servidor lo
 * rechace después dejaría la estadía en un estado que nadie vio.
 */
export function VoidInvoiceDialog({
  open,
  tenantId,
  bearer,
  invoice,
  onClose,
}: {
  open: boolean;
  tenantId: string;
  bearer: string;
  invoice: LocalInvoice;
  onClose: () => void;
}) {
  const { showToast } = useToast();
  const [creditNote, setCreditNote] = useState('');
  const [reason, setReason] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setCreditNote('');
    setReason('');
    setConfirmText('');
  }, [open, invoice.id]);
  useEscapeKey(onClose, !busy, open);

  if (!open) return null;

  const number =
    invoice.ptoVta != null && invoice.cbteNro != null
      ? formatVoucherNumber(invoice.ptoVta, invoice.cbteNro)
      : '';
  const label = voucherLabel(invoice) ?? number;
  const confirmed = number !== '' && digits(confirmText) === digits(number);
  const ready = confirmed && creditNote.trim() !== '' && reason.trim() !== '';

  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    try {
      const voided = await voidInvoice({
        tenantId,
        invoiceId: invoice.id,
        bearer,
        reason,
        creditNoteNumber: creditNote,
        expectedVersion: invoice.version,
      });
      await localDb.invoices.put(voided);
      showToast({
        message: `${label} anulada. Ya podés registrar o emitir la nueva.`,
        kind: 'success',
      });
      onClose();
    } catch (error) {
      showToast({ message: translateApiError(error), kind: 'error' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="confirm-dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <form
        className="confirm-dialog confirm-dialog-danger void-invoice-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="void-invoice-title"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="confirm-dialog-top">
          <span className="confirm-dialog-icon" aria-hidden="true">
            <AlertTriangle size={22} />
          </span>
          <button
            type="button"
            className="confirm-dialog-close"
            onClick={onClose}
            disabled={busy}
            aria-label="Cerrar"
          >
            <X size={17} />
          </button>
        </div>
        <div>
          <p className="confirm-dialog-kicker">Excepcional</p>
          <h3 id="void-invoice-title">Anular factura con nota de crédito</h3>
        </div>
        <div className="void-invoice-warning" role="alert">
          <strong>Esto no anula la factura en ARCA.</strong>
          <p>
            Hacelo solo si ya emitiste la nota de crédito en ARCA. Parkit marca
            la {label} como anulada y deja la estadía libre para registrar o
            emitir la nueva. Queda registrado quién la anuló y por qué.
          </p>
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="void-invoice-credit-note">
            Número de la nota de crédito
          </label>
          <input
            id="void-invoice-credit-note"
            placeholder="Ej. 0003-00000045"
            value={creditNote}
            maxLength={40}
            autoComplete="off"
            autoFocus
            onChange={(event) => setCreditNote(event.target.value)}
          />
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="void-invoice-reason">
            Motivo
          </label>
          <input
            id="void-invoice-reason"
            placeholder="Ej. Se facturó 143.000 en vez de 14.000"
            value={reason}
            maxLength={500}
            autoComplete="off"
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="void-invoice-confirm">
            Para confirmar, escribí el número de la factura: {number}
          </label>
          <input
            id="void-invoice-confirm"
            value={confirmText}
            maxLength={20}
            inputMode="numeric"
            autoComplete="off"
            onChange={(event) => setConfirmText(event.target.value)}
          />
        </div>
        <div className="confirm-dialog-actions">
          <button
            type="button"
            className="ghost-button"
            onClick={onClose}
            disabled={busy}
          >
            Cancelar
          </button>
          <button
            type="submit"
            className="confirm-dialog-primary danger"
            disabled={!ready || busy}
          >
            {busy ? 'Anulando...' : 'Anular factura'}
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * Las facturas de la estadía anuladas con una nota de crédito. Siguen
 * existiendo en ARCA: se muestran tachadas, con la nota de crédito y el
 * motivo.
 */
export function VoidedInvoices({
  invoices,
}: {
  invoices: readonly LocalInvoice[] | undefined;
}) {
  if (!invoices || invoices.length === 0) return null;
  return (
    <div className="voided-invoices">
      <h4 className="voided-invoices__title">Facturas anuladas</h4>
      <ul>
        {invoices.map((invoice) => (
          <li key={invoice.id} className="voided-invoice">
            <span className="voided-invoice__voucher">
              {voucherLabel(invoice) ?? 'Factura'} ·{' '}
              {formatArs(invoice.impTotal)}
            </span>
            <span>
              Nota de crédito {invoice.creditNoteNumber}
              {invoice.voidedAt ? ` · ${dateTime(invoice.voidedAt)}` : ''}
            </span>
            {invoice.voidReason ? (
              <span className="muted">{invoice.voidReason}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
