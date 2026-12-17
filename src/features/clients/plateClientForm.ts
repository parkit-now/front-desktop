import type { UpdateClientDto } from '../../lib/api/clients';
import type { LocalClient } from '../../lib/db/localDb';
import { isValidCuit, normalizeCuit } from '../entries/invoiceUtils';
import { normalizeClientPlate } from './clientUtils';

/**
 * El formulario de una patente con sus clientes. Cada fila es un CUIT con su
 * nombre y contacto. Guardar no tiene endpoint propio: se traduce a las
 * mutaciones por cliente que ya existen (online o en la cola offline).
 */

export type PlateClientDraft = {
  /** Para la `key` de React: los clientes nuevos todavía no tienen id. */
  key: string;
  /** El cliente que edita esta fila (`null`: uno nuevo). */
  clientId: string | null;
  cuit: string;
  name: string;
  /** El nombre lo completó ARCA, no el dueño. */
  nameAutomatic: boolean;
  email: string;
  phone: string;
};

let draftCounter = 0;

export function emptyDraft(): PlateClientDraft {
  draftCounter += 1;
  return {
    key: `new-${draftCounter}`,
    clientId: null,
    cuit: '',
    name: '',
    nameAutomatic: false,
    email: '',
    phone: '',
  };
}

export function draftFromClient(client: LocalClient): PlateClientDraft {
  return {
    key: client.id,
    clientId: client.id,
    cuit: client.cuit ?? '',
    name: client.name ?? '',
    nameAutomatic: false,
    email: client.email ?? '',
    phone: client.phone ?? '',
  };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Error para mostrar, o `null` si se puede guardar. */
export function validatePlateForm(
  rawPlate: string,
  drafts: readonly PlateClientDraft[],
): string | null {
  const plate = normalizeClientPlate(rawPlate);
  if (!/^[A-Z0-9]{1,20}$/.test(plate)) return 'Ingresá una patente válida.';
  if (drafts.length === 0) return 'Agregá al menos un cliente.';
  const cuits = new Set<string>();
  for (const draft of drafts) {
    const cuit = normalizeCuit(draft.cuit);
    if (!cuit && !draft.name.trim())
      return 'Cada cliente necesita un CUIT o un nombre.';
    if (cuit && !isValidCuit(cuit)) return 'Ingresá un CUIT válido.';
    if (cuit && cuits.has(cuit)) return 'Hay un CUIT repetido.';
    if (cuit) cuits.add(cuit);
    if (draft.email.trim() && !EMAIL.test(draft.email.trim()))
      return 'Ingresá un email válido.';
  }
  return null;
}

/** El cliente que ya existe con ese CUIT (en cualquier patente). */
export function clientWithCuit(
  clients: readonly LocalClient[],
  rawCuit: string,
): LocalClient | null {
  const cuit = normalizeCuit(rawCuit);
  if (!cuit) return null;
  return (
    clients.find((client) => !client.deletedAt && client.cuit === cuit) ?? null
  );
}

export type PlateSaveOp =
  | { kind: 'create'; body: UpdateClientDto & { plates: string[] } }
  | { kind: 'update'; row: LocalClient; body: UpdateClientDto }
  | { kind: 'remove'; row: LocalClient };

function text(value: string): string | null {
  return value.trim() || null;
}

/**
 * Las mutaciones para dejar la patente con exactamente estos clientes.
 *
 * - Una fila con el CUIT de un cliente existente (de otra patente) reutiliza
 *   esa ficha: se le agrega la patente y se actualizan sus datos, que son los
 *   mismos en todas sus patentes.
 * - Un cliente que estaba en la patente y ya no figura la pierde. Si era su
 *   única patente se borra, como al borrarlo desde la tabla.
 * - `original` son los clientes de la patente al abrir el diálogo. Al agregar
 *   una patente nueva va vacío: si la patente ya existía, se suman clientes
 *   sin sacar a nadie.
 */
export function planPlateSave({
  plate: rawPlate,
  drafts,
  original,
  clients,
}: {
  plate: string;
  drafts: readonly PlateClientDraft[];
  original: readonly LocalClient[];
  clients: readonly LocalClient[];
}): PlateSaveOp[] {
  const plate = normalizeClientPlate(rawPlate);
  const ops: PlateSaveOp[] = [];
  const kept = new Set<string>();

  for (const draft of drafts) {
    const cuit = normalizeCuit(draft.cuit) || null;
    const target =
      (draft.clientId &&
        clients.find(
          (client) => client.id === draft.clientId && !client.deletedAt,
        )) ||
      (cuit ? clientWithCuit(clients, cuit) : null);
    const fields = {
      cuit,
      name: text(draft.name),
      email: text(draft.email),
      phone: text(draft.phone),
    };

    if (!target) {
      ops.push({
        kind: 'create',
        body: {
          plates: [plate],
          ...fields,
          ...(fields.name && draft.nameAutomatic && { nameIsAutomatic: true }),
        },
      });
      continue;
    }

    kept.add(target.id);
    const body: UpdateClientDto = {};
    if (!target.plates.includes(plate)) body.plates = [...target.plates, plate];
    if (fields.cuit !== target.cuit) body.cuit = fields.cuit;
    if (fields.name !== target.name) {
      body.name = fields.name;
      if (fields.name && draft.nameAutomatic) body.nameIsAutomatic = true;
    }
    if (fields.email !== target.email) body.email = fields.email;
    if (fields.phone !== target.phone) body.phone = fields.phone;
    if (Object.keys(body).length > 0)
      ops.push({ kind: 'update', row: target, body });
  }

  for (const client of original) {
    if (kept.has(client.id)) continue;
    const remaining = client.plates.filter((item) => item !== plate);
    ops.push(
      remaining.length === 0
        ? { kind: 'remove', row: client }
        : { kind: 'update', row: client, body: { plates: remaining } },
    );
  }
  return ops;
}
