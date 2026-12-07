import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cancelPaymentIntent,
  listOpenPaymentIntents,
  type PaymentIntentDto,
} from '../../lib/api/payment-intents';

/** Lo mismo que poolea el modal de cobro. No hace falta ir más rápido. */
const POLL_INTERVAL_MS = 5_000;

/**
 * El cobro con QR que está esperando a que alguien escanee, visto desde
 * afuera del modal de cobro.
 *
 * Hay a lo sumo uno por playa, y mientras viva el cartel impreso del
 * mostrador está comprometido con ESE importe: ningún otro auto puede
 * cobrarse por QR, y el que escanee paga el monto del anterior. El operario
 * necesita verlo y poder cancelarlo sin depender de volver a abrir el egreso
 * del auto que lo generó — que puede no ser el que tiene adelante.
 *
 * Se consulta por API y no por Dexie porque los intentos NO se sincronizan:
 * la tabla no tiene `sync_seq` y es deliberado (ver la migración
 * `20260921140000_payment_intents`). El polling vive mientras `enabled` esté
 * prendido y muere con él, igual que el del modal: una app de escritorio
 * abierta todo el turno no puede ir acumulando timers.
 */
export function useOpenQrCharge(input: {
  tenantId: string;
  accessToken: string;
  isOnline: boolean;
  enabled: boolean;
}): {
  charge: PaymentIntentDto | null;
  canceling: boolean;
  cancel: () => Promise<boolean>;
} {
  const { tenantId, accessToken, isOnline, enabled } = input;
  const [charge, setCharge] = useState<PaymentIntentDto | null>(null);
  const [canceling, setCanceling] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const open = await listOpenPaymentIntents({
        tenantId,
        bearer: accessToken,
      });
      if (mountedRef.current) setCharge(open[0] ?? null);
    } catch {
      // Un poll que falla no se muestra: el próximo tick reintenta. Lo que no
      // hay que hacer es borrar lo que ya se mostraba por un error de red.
    }
  }, [accessToken, tenantId]);

  useEffect(() => {
    if (!enabled || !isOnline) {
      setCharge(null);
      return;
    }
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, isOnline, refresh]);

  const cancel = useCallback(async (): Promise<boolean> => {
    if (!charge) return false;
    setCanceling(true);
    try {
      await cancelPaymentIntent({
        tenantId,
        id: charge.id,
        bearer: accessToken,
      });
      if (mountedRef.current) setCharge(null);
      return true;
    } catch {
      // Puede haberse aprobado justo antes del click. Se relee en vez de
      // asumir: si el cliente pagó, ese cobro tiene que seguir existiendo.
      await refresh();
      return false;
    } finally {
      if (mountedRef.current) setCanceling(false);
    }
  }, [accessToken, charge, refresh, tenantId]);

  return { charge, canceling, cancel };
}
