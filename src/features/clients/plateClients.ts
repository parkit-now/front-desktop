import type { LocalClient } from '../../lib/db/localDb';
import { isValidCuit } from '../entries/invoiceUtils';
import { normalizeClientPlate } from './clientUtils';

/**
 * Una patente agrupa a sus clientes: un auto compartido (por ejemplo, un
 * matrimonio) tiene un cliente por CUIT, cada uno con su nombre y contacto.
 *
 * Funciones puras sobre las filas de `localDb.clients`. Las usan la tabla de
 * clientes (una fila por patente) y la facturación (a quién se factura por
 * defecto).
 */

type PlateLinks = LocalClient['plateLinks'];

/** Última factura a este cliente por esta patente (`null` si nunca). */
export function lastInvoicedAtFor(
  client: LocalClient,
  plate: string,
): string | null {
  // Las filas guardadas antes de `plateLinks` no lo traen hasta el próximo sync.
  const links = (client.plateLinks as PlateLinks | undefined) ?? [];
  return links.find((link) => link.plate === plate)?.lastInvoicedAt ?? null;
}

function ms(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Clientes vivos de la patente. Primero el último al que se le facturó esa
 * patente; entre los que nunca se facturaron, el editado más recientemente.
 */
export function clientsForPlate(
  clients: readonly LocalClient[],
  rawPlate: string,
): LocalClient[] {
  const plate = normalizeClientPlate(rawPlate);
  if (!plate) return [];
  return clients
    .filter((client) => !client.deletedAt && client.plates.includes(plate))
    .sort(
      (a, b) =>
        ms(lastInvoicedAtFor(b, plate)) - ms(lastInvoicedAtFor(a, plate)) ||
        ms(b.updatedAt) - ms(a.updatedAt) ||
        a.id.localeCompare(b.id),
    );
}

export type PlateClientGroup = {
  plate: string;
  clients: LocalClient[];
  /** La edición más reciente de sus clientes. */
  updatedAt: string;
  // Texto plano para buscar y filtrar en la tabla.
  names: string;
  cuits: string;
  emails: string;
  phones: string;
};

function joined(
  clients: readonly LocalClient[],
  key: 'name' | 'cuit' | 'email' | 'phone',
): string {
  return clients
    .map((client) => client[key])
    .filter(Boolean)
    .join(' · ');
}

/** Una fila por patente con todos sus clientes. */
export function groupClientsByPlate(
  clients: readonly LocalClient[],
): PlateClientGroup[] {
  const plates = new Set<string>();
  for (const client of clients) {
    if (client.deletedAt) continue;
    for (const plate of client.plates) plates.add(plate);
  }
  return [...plates].sort().map((plate) => {
    const list = clientsForPlate(clients, plate);
    const updatedAt = list.reduce(
      (latest, client) =>
        ms(client.updatedAt) > ms(latest) ? client.updatedAt : latest,
      list[0]?.updatedAt ?? '',
    );
    return {
      plate,
      clients: list,
      updatedAt,
      names: joined(list, 'name'),
      cuits: joined(list, 'cuit'),
      emails: joined(list, 'email'),
      phones: joined(list, 'phone'),
    };
  });
}

export type DefaultInvoiceReceiver =
  /** Facturar a este cliente (el último facturado de la patente). */
  | { kind: 'client'; client: LocalClient }
  /** La patente tiene clientes pero ninguno con CUIT: consumidor final. */
  | { kind: 'final' }
  /** La patente no tiene clientes: decide el historial de facturas. */
  | { kind: 'unknown' };

/** A quién se le factura por defecto esa patente. */
export function defaultInvoiceReceiver(
  clients: readonly LocalClient[],
  plate: string,
): DefaultInvoiceReceiver {
  const list = clientsForPlate(clients, plate);
  if (list.length === 0) return { kind: 'unknown' };
  const withCuit = list.find(
    (client) => client.cuit !== null && isValidCuit(client.cuit),
  );
  return withCuit ? { kind: 'client', client: withCuit } : { kind: 'final' };
}
