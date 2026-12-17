import type { LocalClient, LocalPlateProfile } from '../../lib/db/localDb';
import { normalizeClientPlate } from '../clients/clientUtils';

/**
 * Búsqueda de patentes conocidas para el campo de patente del ingreso.
 *
 * Sirve cuando la cámara o el operador no leen la patente completa: con lo que
 * se ve, sugiere las patentes que ya entraron (perfiles) o que tiene algún
 * cliente. Funciones puras: el campo (`PlateField`) les pasa lo que lee de
 * Dexie.
 *
 * Comodines: `?` es exactamente un carácter que no se lee y `*` es cualquier
 * cantidad (incluso ninguno). Sin comodines, la búsqueda es por comienzo y por
 * contenido.
 */

export type PlateCandidate = {
  plate: string;
  brand: string | null;
  model: string | null;
  color: string | null;
  /** Último ingreso conocido (ISO). Ordena a igual coincidencia. */
  lastEnteredAt: string | null;
  /** Nombre del cliente, cuando la patente solo la conoce por un cliente. */
  clientName: string | null;
  /** Tiene un ingreso activo: no se puede volver a ingresar. */
  parked: boolean;
};

/** Caracteres reales mínimos para sugerir: con uno solo sale casi todo. */
export const PLATE_QUERY_MIN_CHARS = 2;
export const PLATE_SUGGESTION_LIMIT = 8;

/** Mayúsculas, solo `A-Z`, `0-9`, `?` y `*`; varios `*` seguidos valen uno. */
export function parsePlateQuery(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9?*]/g, '')
    .replace(/\*+/g, '*');
}

export function hasPlateWildcards(query: string): boolean {
  return /[?*]/.test(query);
}

/**
 * Patrón de la consulta. Se arma carácter por carácter desde la consulta ya
 * limpia (`parsePlateQuery`): solo puede tener letras, números y los dos
 * comodines, así que nunca entra al `RegExp` texto que no controlamos.
 */
function wildcardPattern(query: string): string {
  let pattern = '';
  for (const char of query) {
    if (char === '?') pattern += '[A-Z0-9]';
    else if (char === '*') pattern += '[A-Z0-9]*';
    else if (/^[A-Z0-9]$/.test(char)) pattern += char;
  }
  return pattern;
}

/** 0 = igual, 1 = empieza con la consulta, 2 = la contiene, -1 = no coincide. */
function rankPlate(
  plate: string,
  query: string,
  anchored: RegExp | null,
  anywhere: RegExp | null,
): number {
  if (anchored && anywhere) {
    if (anchored.test(plate)) {
      // Coincidir de punta a punta cuenta como igual.
      return new RegExp(`${anchored.source}$`).test(plate) ? 0 : 1;
    }
    return anywhere.test(plate) ? 2 : -1;
  }
  if (plate === query) return 0;
  if (plate.startsWith(query)) return 1;
  return plate.includes(query) ? 2 : -1;
}

function enteredAtMs(value: string | null): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Patentes que coinciden con la consulta, mejores primero: igual, después las
 * que empiezan con la consulta y después las que la contienen. A igual nivel,
 * la que vino más recientemente.
 */
export function matchPlates(
  rawQuery: string,
  candidates: readonly PlateCandidate[],
  limit = PLATE_SUGGESTION_LIMIT,
): PlateCandidate[] {
  const query = parsePlateQuery(rawQuery);
  const realChars = query.replace(/[?*]/g, '').length;
  if (realChars < PLATE_QUERY_MIN_CHARS || limit <= 0) return [];

  let anchored: RegExp | null = null;
  let anywhere: RegExp | null = null;
  if (hasPlateWildcards(query)) {
    const pattern = wildcardPattern(query);
    anchored = new RegExp(`^${pattern}`);
    anywhere = new RegExp(pattern);
  }

  const ranked: { rank: number; candidate: PlateCandidate }[] = [];
  for (const candidate of candidates) {
    const rank = rankPlate(candidate.plate, query, anchored, anywhere);
    if (rank >= 0) ranked.push({ rank, candidate });
  }
  ranked.sort(
    (a, b) =>
      a.rank - b.rank ||
      enteredAtMs(b.candidate.lastEnteredAt) -
        enteredAtMs(a.candidate.lastEnteredAt) ||
      a.candidate.plate.localeCompare(b.candidate.plate),
  );
  return ranked.slice(0, limit).map((entry) => entry.candidate);
}

/**
 * Une lo que sabe la PC de cada patente: el perfil (marca, modelo, color,
 * último ingreso) y, si no hay perfil, el cliente que la tiene. Una fila por
 * patente; descarta bajas lógicas y otros estacionamientos.
 */
export function buildPlateCandidates({
  tenantId,
  profiles,
  clients,
  parkedPlates,
}: {
  tenantId: string;
  profiles: readonly LocalPlateProfile[];
  clients: readonly LocalClient[];
  parkedPlates: ReadonlySet<string>;
}): PlateCandidate[] {
  const byPlate = new Map<string, PlateCandidate>();
  for (const profile of profiles) {
    if (profile.tenantId !== tenantId || profile.deletedAt) continue;
    const plate = normalizeClientPlate(profile.plate);
    if (!plate) continue;
    const previous = byPlate.get(plate);
    if (
      previous &&
      enteredAtMs(previous.lastEnteredAt) >= enteredAtMs(profile.lastEnteredAt)
    ) {
      continue;
    }
    byPlate.set(plate, {
      plate,
      brand: profile.vehicleBrand,
      model: profile.vehicleModel,
      color: profile.color,
      lastEnteredAt: profile.lastEnteredAt,
      clientName: null,
      parked: parkedPlates.has(plate),
    });
  }
  for (const client of clients) {
    if (client.tenantId !== tenantId || client.deletedAt) continue;
    for (const raw of client.plates) {
      const plate = normalizeClientPlate(raw);
      if (!plate || byPlate.has(plate)) continue;
      byPlate.set(plate, {
        plate,
        brand: null,
        model: null,
        color: null,
        lastEnteredAt: null,
        clientName: client.name?.trim() || null,
        parked: parkedPlates.has(plate),
      });
    }
  }
  return [...byPlate.values()];
}
