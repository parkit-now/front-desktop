import { describe, expect, it } from 'vitest';
import type { LocalClient } from '../../lib/db/localDb';
import {
  draftFromClient,
  emptyDraft,
  planPlateSave,
  validatePlateForm,
  type PlateClientDraft,
} from './plateClientForm';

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
    version: 3,
    syncSeq: 1,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    deletedAt: null,
    ...input,
  };
}

function draft(input: Partial<PlateClientDraft>): PlateClientDraft {
  return { ...emptyDraft(), ...input };
}

const husband = client({ id: 'husband', cuit: HUSBAND, name: 'Juan' });

describe('validación del diálogo de patente', () => {
  it('pide patente, al menos un cliente y CUIT o nombre en cada uno', () => {
    expect(validatePlateForm('', [draft({ name: 'Ana' })])).toBe(
      'Ingresá una patente válida.',
    );
    expect(validatePlateForm('AB123CD', [])).toBe(
      'Agregá al menos un cliente.',
    );
    expect(validatePlateForm('AB123CD', [draft({ email: 'a@b.co' })])).toBe(
      'Cada cliente necesita un CUIT o un nombre.',
    );
  });

  it('rechaza CUIT inválidos, repetidos y emails mal escritos', () => {
    expect(validatePlateForm('AB123CD', [draft({ cuit: '20427205209' })])).toBe(
      'Ingresá un CUIT válido.',
    );
    expect(
      validatePlateForm('AB123CD', [
        draft({ cuit: '20-42720520-8' }),
        draft({ cuit: HUSBAND }),
      ]),
    ).toBe('Hay un CUIT repetido.');
    expect(
      validatePlateForm('AB123CD', [draft({ name: 'Ana', email: 'no-mail' })]),
    ).toBe('Ingresá un email válido.');
    expect(
      validatePlateForm('ab-123-cd', [
        draft({ cuit: HUSBAND }),
        draft({ cuit: WIFE }),
      ]),
    ).toBeNull();
  });
});

describe('guardar una patente con varios clientes', () => {
  it('agrega un CUIT nuevo sin tocar al que ya estaba', () => {
    const ops = planPlateSave({
      plate: 'AB123CD',
      drafts: [
        draftFromClient(husband),
        draft({ cuit: '27-12345678-0', name: 'Ana', nameAutomatic: true }),
      ],
      original: [husband],
      clients: [husband],
    });
    expect(ops).toEqual([
      {
        kind: 'create',
        body: {
          plates: ['AB123CD'],
          cuit: WIFE,
          name: 'Ana',
          email: null,
          phone: null,
          nameIsAutomatic: true,
        },
      },
    ]);
  });

  it('reutiliza la ficha de un CUIT que ya es cliente de otra patente', () => {
    const company = client({
      id: 'company',
      cuit: WIFE,
      name: 'Taller SRL',
      plates: ['ZZ999ZZ'],
    });
    const ops = planPlateSave({
      plate: 'AB123CD',
      drafts: [
        draftFromClient(husband),
        draft({ cuit: WIFE, name: 'Taller SRL', phone: '+5491100000000' }),
      ],
      original: [husband],
      clients: [husband, company],
    });
    expect(ops).toEqual([
      {
        kind: 'update',
        row: company,
        body: { plates: ['ZZ999ZZ', 'AB123CD'], phone: '+5491100000000' },
      },
    ]);
  });

  it('quitar un cliente le saca la patente, y lo borra si era la única', () => {
    const wife = client({
      id: 'wife',
      cuit: WIFE,
      plates: ['AB123CD', 'ZZ999ZZ'],
    });
    expect(
      planPlateSave({
        plate: 'AB123CD',
        drafts: [],
        original: [husband, wife],
        clients: [husband, wife],
      }),
    ).toEqual([
      { kind: 'remove', row: husband },
      { kind: 'update', row: wife, body: { plates: ['ZZ999ZZ'] } },
    ]);
  });

  it('sin cambios no manda nada, y edita solo lo que cambió', () => {
    expect(
      planPlateSave({
        plate: 'AB123CD',
        drafts: [draftFromClient(husband)],
        original: [husband],
        clients: [husband],
      }),
    ).toEqual([]);
    expect(
      planPlateSave({
        plate: 'AB123CD',
        drafts: [{ ...draftFromClient(husband), email: ' juan@example.com ' }],
        original: [husband],
        clients: [husband],
      }),
    ).toEqual([
      { kind: 'update', row: husband, body: { email: 'juan@example.com' } },
    ]);
  });

  it('al agregar una patente que ya existía, suma clientes sin sacar a nadie', () => {
    expect(
      planPlateSave({
        plate: 'AB123CD',
        drafts: [draft({ name: 'Ana' })],
        original: [],
        clients: [husband],
      }),
    ).toEqual([
      {
        kind: 'create',
        body: {
          plates: ['AB123CD'],
          cuit: null,
          name: 'Ana',
          email: null,
          phone: null,
        },
      },
    ]);
  });
});
