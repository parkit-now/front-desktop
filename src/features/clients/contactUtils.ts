import type { LocalClient } from '../../lib/db/localDb';
import { clientsForPlate } from './plateClients';

/**
 * El cliente cuyo contacto se muestra al cobrar: el del CUIT facturado o, a
 * consumidor final, el que se factura por defecto en esa patente (el último
 * facturado: una patente puede tener varios clientes).
 */
export function clientForInvoice(
  rows: LocalClient[],
  plate: string,
  receiverCuit?: string | null,
): LocalClient | null {
  if (receiverCuit)
    return (
      rows.find((row) => !row.deletedAt && row.cuit === receiverCuit) ?? null
    );
  return clientsForPlate(rows, plate)[0] ?? null;
}

export function whatsappUrl(phone: string | null): string | null {
  const normalized = phone?.replace(/[\s()-]/g, '') ?? '';
  return /^\+[1-9]\d{7,14}$/.test(normalized)
    ? `https://wa.me/${normalized.slice(1)}`
    : null;
}
