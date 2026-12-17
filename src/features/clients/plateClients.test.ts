import { describe, expect, it } from 'vitest';
import type { LocalClient } from '../../lib/db/localDb';
import {
  clientsForPlate,
  defaultInvoiceReceiver,
  groupClientsByPlate,
} from './plateClients';

const HUSBAND = '20427205208';
const WIFE = '27123456780';

function client(input: Partial<LocalClient> & { id: string }): LocalClient {
  return {
    tenantId: 'tenant',
    plates: ['AB123CD'],
    plateLinks: [],
    cuit: null,
    name: null,
    email: null,
    phone: null,
    version: 1,
    syncSeq: 1,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    deletedAt: null,
    ...input,
  };
}

const husband = client({
  id: 'husband',
  cuit: HUSBAND,
  name: 'Juan',
  plateLinks: [{ plate: 'AB123CD', lastInvoicedAt: '2026-12-10T10:00:00Z' }],
});
const wife = client({
  id: 'wife',
  cuit: WIFE,
  name: 'Ana',
  plates: ['AB123CD', 'ZZ999ZZ'],
  plateLinks: [
    { plate: 'AB123CD', lastInvoicedAt: '2026-12-15T10:00:00Z' },
    { plate: 'ZZ999ZZ', lastInvoicedAt: null },
  ],
});

describe('clientes de una patente', () => {
  it('ordena por la última factura de esa patente, no de otras', () => {
    expect(
      clientsForPlate([husband, wife], 'ab-123-cd').map((c) => c.id),
    ).toEqual(['wife', 'husband']);
    const husbandLater = {
      ...husband,
      plateLinks: [
        { plate: 'AB123CD', lastInvoicedAt: '2026-12-16T10:00:00Z' },
      ],
    };
    expect(clientsForPlate([husbandLater, wife], 'AB123CD')[0].id).toBe(
      'husband',
    );
  });

  it('entre clientes nunca facturados va primero el editado más recientemente, e ignora borrados', () => {
    const older = client({ id: 'older', updatedAt: '2026-12-01T00:00:00Z' });
    const newer = client({ id: 'newer', updatedAt: '2026-12-05T00:00:00Z' });
    const gone = client({ id: 'gone', deletedAt: '2026-12-06T00:00:00Z' });
    expect(
      clientsForPlate([older, gone, newer], 'AB123CD').map((c) => c.id),
    ).toEqual(['newer', 'older']);
  });

  it('tolera filas guardadas antes de plateLinks', () => {
    const legacy = { ...husband } as Partial<LocalClient>;
    delete legacy.plateLinks;
    expect(
      clientsForPlate([legacy as LocalClient, wife], 'AB123CD')[0].id,
    ).toBe('wife');
  });

  it('agrupa una fila por patente con todos sus clientes', () => {
    const groups = groupClientsByPlate([husband, wife]);
    expect(groups.map((group) => group.plate)).toEqual(['AB123CD', 'ZZ999ZZ']);
    expect(groups[0].clients.map((c) => c.id)).toEqual(['wife', 'husband']);
    expect(groups[0].names).toBe('Ana · Juan');
    expect(groups[0].cuits).toBe(`${WIFE} · ${HUSBAND}`);
    expect(groups[1].clients.map((c) => c.id)).toEqual(['wife']);
  });
});

describe('a quién se factura por defecto', () => {
  it('al último CUIT facturado de la patente', () => {
    expect(defaultInvoiceReceiver([husband, wife], 'AB123CD')).toEqual({
      kind: 'client',
      client: wife,
    });
  });

  it('saltea clientes sin CUIT válido', () => {
    const noCuit = client({
      id: 'no-cuit',
      plateLinks: [
        { plate: 'AB123CD', lastInvoicedAt: '2026-12-20T00:00:00Z' },
      ],
    });
    expect(defaultInvoiceReceiver([noCuit, husband], 'AB123CD')).toMatchObject({
      kind: 'client',
      client: { id: 'husband' },
    });
  });

  it('a consumidor final si la patente tiene clientes pero ninguno con CUIT', () => {
    expect(
      defaultInvoiceReceiver([client({ id: 'contact' })], 'AB123CD'),
    ).toEqual({
      kind: 'final',
    });
  });

  it('sin clientes en la patente, decide el historial', () => {
    expect(defaultInvoiceReceiver([husband], 'OTHER1')).toEqual({
      kind: 'unknown',
    });
  });
});
