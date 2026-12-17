// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localDb } from '../../lib/db/localDb';
import { setEnqueueUserId } from '../../lib/sync/enqueue';
import { emptyPlateProfile } from '../clients/plateProfiles';
import {
  button,
  change,
  cleanup,
  click,
  mount,
  pageText,
  settle,
} from '../../test/dom';
import { EntryFormCore } from './EntryFormCore';

const mock = vi.hoisted(() => ({ create: vi.fn(), print: vi.fn() }));
vi.mock('../../lib/network/NetworkContext', () => ({
  useNetwork: () => ({ isOnline: false }),
}));
vi.mock('../../lib/api/entries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createEntry: mock.create,
}));
vi.mock('../../lib/print/printTicket', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  printEntryTicket: mock.print,
}));
vi.mock('./useReservationMatch', () => ({
  useReservationMatch: () => ({ match: null, upcoming: null }),
}));

const metadata = {
  tenantId: 'tenant',
  version: 1,
  syncSeq: 1,
  createdAt: '2026-11-04T10:00:00Z',
  updatedAt: '2026-11-04T10:00:00Z',
};

function input(placeholder: string) {
  return document.querySelector<HTMLInputElement>(
    `input[placeholder^="${placeholder}"]`,
  )!;
}

function plateOptions(): HTMLElement[] {
  const list = document.querySelector('[aria-label="Patentes conocidas"]');
  return [...(list?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
}

function optionFor(plate: string): HTMLElement {
  const found = plateOptions().find((option) =>
    option.textContent?.replace(/\s/g, '').startsWith(plate),
  );
  expect(found, `sugerencia ${plate}`).toBeTruthy();
  return found!;
}

async function press(element: HTMLElement, key: string) {
  await act(() =>
    Promise.resolve(
      element.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      ),
    ),
  );
  await settle();
}

async function focus(element: HTMLElement) {
  await act(() => Promise.resolve(element.focus()));
  await settle();
}

beforeEach(async () => {
  vi.clearAllMocks();
  mock.print.mockResolvedValue({ ok: true });
  setEnqueueUserId('operator');
  await localDb.vehicleTypes.put({
    ...metadata,
    id: 'auto',
    name: 'Auto',
    accepted: true,
  });
  await localDb.vehicles.put({
    ...metadata,
    id: 'gol',
    brand: 'Volkswagen',
    model: 'Gol',
    typeId: 'auto',
  });
  await localDb.rates.put({
    ...metadata,
    id: 'hora',
    name: 'Hora',
    isActive: true,
    hourPriceArs: '1000',
    stayPriceArs: '5000',
    fractionPriceArs: '500',
    mediaEstadiaPriceArs: '2500',
    autoFractionPrice: false,
  });
  await localDb.cashSessions.put({
    ...metadata,
    id: 'cash',
    openedAt: metadata.createdAt,
    openingCash: 0,
  });
  await localDb.plateProfiles.bulkPut([
    {
      ...emptyPlateProfile('tenant', 'AB123CD'),
      vehicleBrand: 'Volkswagen',
      vehicleModel: 'Gol',
      vehicleTypeId: 'auto',
      color: 'NEGRO',
      rateId: 'hora',
      lastEnteredAt: '2026-11-01T10:00:00Z',
    },
    {
      ...emptyPlateProfile('tenant', 'AB124CD'),
      vehicleBrand: 'Ford',
      vehicleModel: 'Ka',
      color: 'ROJO',
      lastEnteredAt: '2026-11-02T10:00:00Z',
    },
    {
      ...emptyPlateProfile('other', 'AB125CD'),
      vehicleBrand: 'Fiat',
      vehicleModel: 'Uno',
    },
  ]);
  await localDb.entries.put({
    ...metadata,
    id: 'inside',
    plate: 'AB124CD',
    enteredAt: metadata.createdAt,
  });
});

afterEach(async () => {
  await cleanup();
  setEnqueueUserId(null);
});

describe('sugerencias de patentes en el ingreso', () => {
  it('sugiere patentes conocidas del estacionamiento con vehículo y color, y marca las que están adentro', async () => {
    await mount(<EntryFormCore tenantId="tenant" accessToken="token" />);
    await change(input('Patente'), 'ab-12');
    expect(input('Patente').value).toBe('AB12');

    await vi.waitFor(() => expect(plateOptions()).toHaveLength(2));
    const text = plateOptions().map((option) => option.textContent);
    // Más reciente primero; la de otro estacionamiento no aparece.
    expect(text[0]).toContain('AB 124 CD');
    expect(text[0]).toContain('Ford Ka');
    expect(text[0]).toContain('Adentro');
    expect(text[1]).toContain('AB 123 CD');
    expect(text[1]).toContain('Volkswagen Gol');
    expect(pageText()).not.toContain('Fiat');
    expect(optionFor('AB124CD').getAttribute('aria-disabled')).toBe('true');
    expect(
      optionFor('AB123CD').querySelector('.dt-vehicle-swatch'),
    ).toBeTruthy();
  });

  it('elegir una sugerencia completa la patente y la ficha, y pasa a vehículo', async () => {
    await mount(<EntryFormCore tenantId="tenant" accessToken="token" />);
    await change(input('Patente'), 'AB12');
    await vi.waitFor(() => expect(plateOptions()).toHaveLength(2));

    // El auto que está adentro no se puede elegir.
    await act(() =>
      Promise.resolve(
        optionFor('AB124CD').dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true }),
        ),
      ),
    );
    await settle();
    expect(input('Patente').value).toBe('AB12');

    await act(() =>
      Promise.resolve(
        optionFor('AB123CD').dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true }),
        ),
      ),
    );
    await settle();
    expect(input('Patente').value).toBe('AB123CD');
    await vi.waitFor(() => {
      expect(input('Vehículo').value).toBe('Volkswagen Gol');
      expect(input('Color').value).toBe('NEGRO');
      expect(input('Tarifa').value).toBe('Hora');
    });
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(input('Vehículo')),
    );
    expect(plateOptions()).toHaveLength(0);
  });

  it('elegir otra sugerencia pisa el vehículo anterior con el de la nueva ficha', async () => {
    await localDb.vehicles.put({
      ...metadata,
      id: 'ka',
      brand: 'Ford',
      model: 'Ka',
      typeId: 'auto',
    });
    await localDb.plateProfiles.put({
      ...emptyPlateProfile('tenant', 'AB126CD'),
      vehicleBrand: 'Ford',
      vehicleModel: 'Ka',
      color: 'ROJO',
      lastEnteredAt: '2026-11-03T10:00:00Z',
    });
    await mount(<EntryFormCore tenantId="tenant" accessToken="token" />);
    const pick = async (plate: string) => {
      await act(() =>
        Promise.resolve(
          optionFor(plate).dispatchEvent(
            new MouseEvent('mousedown', { bubbles: true }),
          ),
        ),
      );
      await settle();
    };

    await change(input('Patente'), 'AB12');
    await vi.waitFor(() => expect(plateOptions()).toHaveLength(3));
    await pick('AB123CD');
    await vi.waitFor(() => {
      expect(input('Vehículo').value).toBe('Volkswagen Gol');
      expect(input('Color').value).toBe('NEGRO');
      expect(input('Tarifa').value).toBe('Hora');
    });

    // Se equivocó de auto: vuelve a la patente y elige otro de la lista.
    await focus(input('Patente'));
    await change(input('Patente'), 'AB12');
    await vi.waitFor(() => expect(plateOptions()).toHaveLength(3));
    await pick('AB126CD');

    expect(input('Patente').value).toBe('AB126CD');
    await vi.waitFor(() => {
      expect(input('Vehículo').value).toBe('Ford Ka');
      expect(input('Color').value).toBe('ROJO');
      // La ficha nueva no tiene tarifa: no queda la del auto anterior.
      expect(input('Tarifa').value).toBe('');
    });
  });

  it('nunca elige sola: Enter con lo tipeado sigue de largo, y con flechas elige', async () => {
    await mount(<EntryFormCore tenantId="tenant" accessToken="token" />);
    const plate = input('Patente');
    await focus(plate);
    await change(plate, 'AB123');
    await vi.waitFor(() => expect(plateOptions()).toHaveLength(1));

    await press(plate, 'Enter');
    expect(plate.value).toBe('AB123');
    expect(document.activeElement).toBe(input('Vehículo'));

    await focus(plate);
    await vi.waitFor(() => expect(plateOptions()).toHaveLength(1));
    await press(plate, 'ArrowDown');
    await press(plate, 'Enter');
    expect(plate.value).toBe('AB123CD');
  });

  it('Escape cierra las sugerencias', async () => {
    await mount(<EntryFormCore tenantId="tenant" accessToken="token" />);
    const plate = input('Patente');
    await focus(plate);
    await change(plate, 'AB12');
    await vi.waitFor(() => expect(plateOptions()).toHaveLength(2));
    await press(plate, 'Escape');
    expect(plateOptions()).toHaveLength(0);
    expect(plate.getAttribute('aria-expanded')).toBe('false');
  });

  it('busca con comodines pero no deja registrar una patente incompleta', async () => {
    await mount(<EntryFormCore tenantId="tenant" accessToken="token" />);
    await change(input('Patente'), 'AB?23CD');
    await vi.waitFor(() => expect(plateOptions()).toHaveLength(1));
    expect(optionFor('AB123CD')).toBeTruthy();

    await click('Registrar sin imprimir ticket');
    expect(pageText()).toContain('Completá la patente o elegí una sugerencia');
    expect(input('Patente').getAttribute('aria-invalid')).toBe('true');
    // Tampoco completó la ficha de `AB23CD` ni de nada parecido.
    expect(input('Vehículo').value).toBe('');
    expect(await localDb.entries.count()).toBe(1);
    expect(
      button('Registrar sin imprimir ticket').getAttribute('aria-disabled'),
    ).toBe('true');
  });

  it('con lectura dudosa de la cámara precarga lo leído sin completar la ficha sola', async () => {
    await mount(
      <EntryFormCore
        tenantId="tenant"
        accessToken="token"
        variant="auto"
        initialPlate="AB-123 CD"
        initialPlateNeedsReview
      />,
    );
    expect(input('Patente').value).toBe('AB123CD');
    await settle();
    expect(input('Vehículo').value).toBe('');

    await focus(input('Patente'));
    await vi.waitFor(() => expect(plateOptions()).toHaveLength(1));
  });

  it('con lectura confiable de la cámara completa la ficha como siempre', async () => {
    await mount(
      <EntryFormCore
        tenantId="tenant"
        accessToken="token"
        variant="auto"
        initialPlate="AB123CD"
      />,
    );
    await vi.waitFor(() =>
      expect(input('Vehículo').value).toBe('Volkswagen Gol'),
    );
  });
});
