import { QrCode } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { PaymentIntentDto } from '../../lib/api/payment-intents';
import { formatArs } from '../../lib/format/argentina';

/** Lo que falta para que venza, en `m:ss`. Vencido, `0:00`. */
function countdown(expiresAt: string): string {
  const left = Math.max(
    0,
    Math.floor((Date.parse(expiresAt) - Date.now()) / 1000),
  );
  const minutes = Math.floor(left / 60);
  return `${minutes}:${String(left % 60).padStart(2, '0')}`;
}

/**
 * El cobro con QR que está esperando, avisado desde la lista de autos en base.
 *
 * Existe porque el cartel del mostrador es uno solo y estático: mientras este
 * cobro viva, el próximo cliente que escanee paga ESTE importe, y ningún otro
 * auto puede cobrarse por QR. Si el cliente que lo pidió se demora, el
 * operario necesita poder liberarlo sin ir a buscar el egreso del auto que lo
 * generó.
 */
export function OpenQrChargeNotice({
  charge,
  plate,
  canceling,
  onCancel,
}: {
  charge: PaymentIntentDto;
  plate: string | null;
  canceling: boolean;
  onCancel: () => void;
}) {
  const [left, setLeft] = useState(() => countdown(charge.expiresAt));

  useEffect(() => {
    setLeft(countdown(charge.expiresAt));
    const timer = setInterval(
      () => setLeft(countdown(charge.expiresAt)),
      1_000,
    );
    return () => clearInterval(timer);
  }, [charge.expiresAt]);

  return (
    <div className="open-qr-notice" role="status">
      <QrCode size={18} aria-hidden="true" />
      <div className="open-qr-notice__text">
        <strong>
          Cobro con QR esperando{plate ? ` · ${plate}` : ''} ·{' '}
          {formatArs(charge.amount)}
        </strong>
        <span className="muted">
          Vence en {left}. Hasta entonces el cartel del mostrador cobra este
          importe y no se puede cobrar otro auto con QR.
        </span>
      </div>
      <button
        type="button"
        className="ghost-button compact"
        onClick={onCancel}
        disabled={canceling}
      >
        {canceling ? 'Cancelando...' : 'Cancelar cobro'}
      </button>
    </div>
  );
}
