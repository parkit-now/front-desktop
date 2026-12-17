// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localDb, type LocalClient } from '../../lib/db/localDb';
import { setEnqueueUserId } from '../../lib/sync/enqueue';
import {
  button,
  change,
  cleanup,
  click,
  mount,
  waitForText,
} from '../../test/dom';
import { ClientsPanel } from './ClientsPanel';

vi.mock('../../lib/network/NetworkContext', () => ({
  useNetwork: () => ({ isOnline: false }),
}));
vi.mock('../../lib/sync/SyncContext', () => ({
  useSync: () => ({ triggerSync: vi.fn() }),
}));

const HUSBAND = '20427205208';
const WIFE = '27123456780';
const COMPANY = '30712345671';

function client(input: Partial<LocalClient> & { id: string }): LocalClient {
  return {
    tenantId: 'tenant',
    plates: ['AB123CD'],
    plateLinks: [],
    cuit: null,
    name: null,
    email: null,
    phone: null,
    version: 2,
    syncSeq: 1,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    deletedAt: null,
    ...input,
  };
}

function dialog(): HTMLElement {
  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

function input(id: string): HTMLInputElement {
  return dialog().querySelector<HTMLInputElement>(`#${CSS.escape(id)}`)!;
}

beforeEach(async () => {
  localStorage.clear();
  setEnqueueUserId('owner');
  await localDb.clients.bulkPut([
    client({
      id: 'husband',
      cuit: HUSBAND,
      name: 'Juan Pérez',
      email: 'juan@example.com',
      plateLinks: [
        { plate: 'AB123CD', lastInvoicedAt: '2026-12-10T10:00:00Z' },
      ],
    }),
    client({
      id: 'wife',
      cuit: WIFE,
      name: 'Ana Gómez',
      phone: '+5491111111111',
      plateLinks: [
        { plate: 'AB123CD', lastInvoicedAt: '2026-12-15T10:00:00Z' },
      ],
    }),
    client({
      id: 'company',
      cuit: COMPANY,
      name: 'Taller SRL',
      plates: ['ZZ999ZZ'],
    }),
  ]);
});

afterEach(async () => {
  await cleanup();
  setEnqueueUserId(null);
  localStorage.clear();
});

describe('clientes por patente', () => {
  it('muestra una fila por patente con todos sus clientes, el último facturado primero', async () => {
    const container = await mount(
      <ClientsPanel tenantId="tenant" userId="owner" accessToken="unused" />,
    );
    await waitForText('Ana Gómez');
    const rows = [...container.querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(2);
    const shared = rows.find((row) => row.textContent?.includes('Juan'))!;
    const lines = [...shared.querySelectorAll('.client-stack')[0].children].map(
      (line) => line.textContent,
    );
    expect(lines).toEqual([
      'Ana Gómez27-12345678-0',
      'Juan Pérez20-42720520-8',
    ]);
    expect(shared.textContent).toContain('juan@example.com');
    expect(shared.textContent).toContain('+5491111111111');
  });

  it('edita la patente: quita un CUIT y suma uno que ya es cliente de otra patente', async () => {
    await mount(
      <ClientsPanel tenantId="tenant" userId="owner" accessToken="unused" />,
    );
    await waitForText('Ana Gómez');
    await click(button('Editar clientes de AB123CD'));
    expect(dialog().textContent).toContain('Patente AB123CD');
    expect(input('plate-clients-plate').readOnly).toBe(true);

    // Sale el marido de esta patente (no tiene otra: se borra la ficha).
    await click(button('Quitar cliente 2', dialog()));
    // Entra la empresa, que ya es cliente de ZZ999ZZ.
    await click(button('Agregar CUIT', dialog()));
    const cuit = [...dialog().querySelectorAll<HTMLInputElement>('input')].find(
      (element) => element.id.endsWith('-cuit') && element.value === '',
    )!;
    await change(cuit, '30-71234567-1');
    await act(() =>
      Promise.resolve(
        cuit.dispatchEvent(new FocusEvent('focusout', { bubbles: true })),
      ),
    );
    await waitForText('También es cliente de ZZ999ZZ');

    await click(button('Guardar', dialog()));
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')).toBeNull(),
    );

    // Offline queda marcado como borrado hasta sincronizar.
    expect((await localDb.clients.get('husband'))?.deletedAt).toBeTruthy();
    expect((await localDb.clients.get('wife'))?.plates).toEqual(['AB123CD']);
    expect((await localDb.clients.get('company'))?.plates).toEqual([
      'ZZ999ZZ',
      'AB123CD',
    ]);
    const ops = await localDb.pendingOps.toArray();
    expect(ops.map((op) => [op.entityId, op.operation]).sort()).toEqual([
      ['company', 'update'],
      ['husband', 'delete'],
    ]);
  });

  it('agrega una patente nueva con un cliente sin CUIT', async () => {
    await mount(
      <ClientsPanel tenantId="tenant" userId="owner" accessToken="unused" />,
    );
    await waitForText('Ana Gómez');
    await click(button('Agregar patente'));
    await change(input('plate-clients-plate'), 'ac 456 ef');
    const name = [...dialog().querySelectorAll<HTMLInputElement>('input')].find(
      (element) => element.id.endsWith('-name'),
    )!;
    await change(name, 'Vecino');
    await click(button('Guardar', dialog()));
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')).toBeNull(),
    );
    const created = (await localDb.clients.toArray()).find(
      (row) => row.name === 'Vecino',
    );
    expect(created?.plates).toEqual(['AC456EF']);
    expect(created?.cuit).toBeNull();
  });

  it('no guarda con un CUIT repetido', async () => {
    await mount(
      <ClientsPanel tenantId="tenant" userId="owner" accessToken="unused" />,
    );
    await waitForText('Ana Gómez');
    await click(button('Editar clientes de AB123CD'));
    await click(button('Agregar CUIT', dialog()));
    const cuit = [...dialog().querySelectorAll<HTMLInputElement>('input')].find(
      (element) => element.id.endsWith('-cuit') && element.value === '',
    )!;
    await change(cuit, WIFE);
    await click(button('Guardar', dialog()));
    expect(dialog().textContent).toContain('Hay un CUIT repetido.');
    expect(await localDb.pendingOps.count()).toBe(0);
  });
});
