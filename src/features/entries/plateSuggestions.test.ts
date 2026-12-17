import { describe, expect, it } from 'vitest';
import type { LocalClient } from '../../lib/db/localDb';
import { emptyPlateProfile } from '../clients/plateProfiles';
import {
  buildPlateCandidates,
  matchPlates,
  parsePlateQuery,
  type PlateCandidate,
} from './plateSuggestions';

function candidate(
  plate: string,
  lastEnteredAt: string | null = null,
): PlateCandidate {
  return {
    plate,
    brand: null,
    model: null,
    color: null,
    lastEnteredAt,
    clientName: null,
    parked: false,
  };
}

const plates = (result: PlateCandidate[]) => result.map((row) => row.plate);

describe('parsePlateQuery', () => {
  it('pasa a mayúsculas, saca separadores y deja solo letras, números y comodines', () => {
    expect(parsePlateQuery(' ae-656 oj ')).toBe('AE656OJ');
    expect(parsePlateQuery('a.b/1?2*')).toBe('AB1?2*');
    expect(parsePlateQuery('<img src=x>')).toBe('IMGSRCX');
  });

  it('junta varios * seguidos en uno', () => {
    expect(parsePlateQuery('AB***12')).toBe('AB*12');
  });
});

describe('matchPlates', () => {
  const all = [
    candidate('XAE6561'),
    candidate('AE656OJ'),
    candidate('BAE6512'),
    candidate('AE600ZZ'),
    candidate('AC656OJ'),
  ];

  it('pone primero las que empiezan con lo escrito y después las que lo contienen', () => {
    expect(plates(matchPlates('AE6', all))).toEqual([
      'AE600ZZ',
      'AE656OJ',
      'BAE6512',
      'XAE6561',
    ]);
  });

  it('la patente exacta va primera', () => {
    expect(plates(matchPlates('AE656OJ', all))[0]).toBe('AE656OJ');
  });

  it('? es exactamente un carácter que no se leyó', () => {
    expect(plates(matchPlates('A?656OJ', all))).toEqual(['AC656OJ', 'AE656OJ']);
    expect(matchPlates('AE6?', [candidate('AE6')])).toEqual([]);
  });

  it('* es cualquier cantidad de caracteres, incluso ninguno', () => {
    expect(plates(matchPlates('AE*OJ', all))).toEqual(['AE656OJ']);
    expect(plates(matchPlates('AE6*56', all))).toEqual(['AE656OJ', 'XAE6561']);
  });

  it('con comodines, las que coinciden desde el principio van primero', () => {
    expect(plates(matchPlates('AE65?', all))).toEqual([
      'AE656OJ',
      'BAE6512',
      'XAE6561',
    ]);
  });

  it('no sugiere con menos de dos caracteres reales', () => {
    expect(matchPlates('A', all)).toEqual([]);
    expect(matchPlates('A??', all)).toEqual([]);
    expect(matchPlates('*', all)).toEqual([]);
    expect(matchPlates('', all)).toEqual([]);
  });

  it('ignora caracteres de expresiones regulares: no hay inyección de patrón', () => {
    expect(matchPlates('.*', all)).toEqual([]);
    expect(plates(matchPlates('AE(6)[5]', all))).toEqual(
      plates(matchPlates('AE65', all)),
    );
  });

  it('a igual coincidencia, la que vino más recientemente primero', () => {
    const result = matchPlates('AB', [
      candidate('AB111CD', '2026-01-01T00:00:00Z'),
      candidate('AB222CD', '2026-06-01T00:00:00Z'),
      candidate('AB333CD', null),
    ]);
    expect(plates(result)).toEqual(['AB222CD', 'AB111CD', 'AB333CD']);
  });

  it('respeta el tope de resultados', () => {
    const many = Array.from({ length: 20 }, (_, index) =>
      candidate(`AB${String(index).padStart(3, '0')}CD`),
    );
    expect(matchPlates('AB', many)).toHaveLength(8);
    expect(matchPlates('AB', many, 3)).toHaveLength(3);
  });
});

describe('buildPlateCandidates', () => {
  function client(overrides: Partial<LocalClient>): LocalClient {
    return {
      id: 'client',
      tenantId: 'tenant',
      name: 'Juana Pérez',
      cuit: null,
      email: null,
      phone: null,
      plates: [],
      plateLinks: [],
      deletedAt: null,
      version: 1,
      syncSeq: 1,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      ...overrides,
    };
  }

  it('une perfiles y patentes de clientes sin perfil, y marca las que están adentro', () => {
    const result = buildPlateCandidates({
      tenantId: 'tenant',
      profiles: [
        {
          ...emptyPlateProfile('tenant', 'AB123CD'),
          vehicleBrand: 'Ford',
          vehicleModel: 'Ka',
          color: 'ROJO',
          lastEnteredAt: '2026-05-01T00:00:00Z',
        },
        { ...emptyPlateProfile('tenant', 'ZZ999ZZ'), deletedAt: '2026-05-02' },
        emptyPlateProfile('other', 'OT123ER'),
      ],
      clients: [
        client({ plates: ['ab-123-cd', 'AA 000 BB'] }),
        client({ id: 'gone', plates: ['DE111FG'], deletedAt: '2026-01-02' }),
        client({ id: 'foreign', tenantId: 'other', plates: ['XX111YY'] }),
      ],
      parkedPlates: new Set(['AA000BB']),
    });

    expect(result).toEqual([
      expect.objectContaining({
        plate: 'AB123CD',
        brand: 'Ford',
        model: 'Ka',
        color: 'ROJO',
        clientName: null,
        parked: false,
      }),
      expect.objectContaining({
        plate: 'AA000BB',
        brand: null,
        clientName: 'Juana Pérez',
        parked: true,
      }),
    ]);
  });
});
