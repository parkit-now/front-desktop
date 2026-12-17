import {
  useId,
  useMemo,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { TriangleAlert } from 'lucide-react';
import { localDb } from '../../lib/db/localDb';
import { SuggestionList } from '../../lib/ui/SuggestionList';
import { useSuggestionNavigation } from '../../lib/ui/useSuggestionNavigation';
import { classifyPlate } from '../data-table/components/PlateCell';
import { vehicleColorSwatch } from '../data-table/components/VehicleCell';
import { normalizeClientPlate } from '../clients/clientUtils';
import {
  buildPlateCandidates,
  matchPlates,
  parsePlateQuery,
  type PlateCandidate,
} from './plateSuggestions';

const EMPTY: PlateCandidate[] = [];

/**
 * Patentes conocidas de este estacionamiento, desde Dexie (sin red): perfiles,
 * patentes de clientes y cuáles tienen un ingreso activo.
 *
 * Solo lee con `enabled` (el campo tiene el foco): no tiene sentido mantener
 * viva la consulta mientras el operador está en otro lado.
 */
export function usePlateSuggestionSource(
  tenantId: string,
  enabled: boolean,
): PlateCandidate[] {
  const candidates = useLiveQuery(async () => {
    if (!enabled) return EMPTY;
    const profiles = await localDb.plateProfiles
      .where('tenantId')
      .equals(tenantId)
      .toArray();
    const clients = await localDb.clients
      .where('tenantId')
      .equals(tenantId)
      .toArray();
    const parked = await localDb.entries
      .where('tenantId')
      .equals(tenantId)
      .filter((entry) => !entry.leftAt && !entry.deletedAt)
      .toArray();
    return buildPlateCandidates({
      tenantId,
      profiles,
      clients,
      parkedPlates: new Set(
        parked.map((entry) => normalizeClientPlate(entry.plate)),
      ),
    });
  }, [tenantId, enabled]);
  return candidates ?? EMPTY;
}

/** La patente con el espaciado de la chapa (`AE 656 OJ`, `ABC 123`). */
export function formatPlateForDisplay(plate: string): string {
  const { kind, vehicle, label } = classifyPlate(plate);
  if (kind === 'mercosur') {
    return vehicle === 'moto'
      ? `${label.slice(0, 1)} ${label.slice(1, 4)} ${label.slice(4)}`
      : `${label.slice(0, 2)} ${label.slice(2, 5)} ${label.slice(5)}`;
  }
  if (kind === 'legacy') return `${label.slice(0, 3)} ${label.slice(3)}`;
  return label;
}

function vehicleLabel(candidate: PlateCandidate): string {
  const vehicle = [candidate.brand, candidate.model].filter(Boolean).join(' ');
  if (vehicle) return vehicle;
  if (candidate.clientName) return `Cliente: ${candidate.clientName}`;
  return 'Sin datos del vehículo';
}

/** Una fila compacta: patente, marca y modelo, color y si ya está adentro. */
export function PlateSuggestionRow({
  candidate,
}: {
  candidate: PlateCandidate;
}) {
  const swatch = candidate.color ? vehicleColorSwatch(candidate.color) : null;
  return (
    <span className="plate-suggestion">
      <span className="plate-suggestion__plate">
        {formatPlateForDisplay(candidate.plate)}
      </span>
      <span className="plate-suggestion__vehicle">
        {candidate.color ? (
          <span
            className="dt-vehicle-swatch"
            style={{ backgroundColor: swatch ?? 'transparent' }}
            title={candidate.color}
            aria-hidden="true"
          />
        ) : null}
        <span className="plate-suggestion__vehicle-text">
          {vehicleLabel(candidate)}
        </span>
        {candidate.color ? (
          <span className="sr-only">, color {candidate.color}</span>
        ) : null}
      </span>
      {candidate.parked ? (
        <span className="plate-suggestion__parked">
          <TriangleAlert size={12} aria-hidden="true" />
          Adentro
        </span>
      ) : null}
    </span>
  );
}

const isParked = (candidate: PlateCandidate): boolean => candidate.parked;

interface Props {
  tenantId: string;
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  /** El texto del campo ya limpio (`parsePlateQuery`): puede tener comodines. */
  onValueChange: (value: string) => void;
  /** El operador eligió una patente conocida. */
  onPick: (plate: string) => void;
  /** Teclas que la lista no consumió (Enter/Tab para pasar de campo). */
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onBlur: () => void;
  invalid: boolean;
  autoFocus?: boolean;
}

/**
 * Campo de patente del ingreso con sugerencias de patentes conocidas.
 *
 * La lista se abre al escribir y al hacer foco o clic. Nunca elige sola: arranca
 * sin resaltado, así Enter con lo tipeado pasa al campo siguiente como siempre;
 * para elegir hay que bajar con las flechas o hacer clic. Un auto que ya está
 * adentro aparece marcado y no se puede elegir.
 */
export function PlateField({
  tenantId,
  inputRef,
  value,
  onValueChange,
  onPick,
  onKeyDown,
  onBlur,
  invalid,
  autoFocus = false,
}: Props) {
  const listId = useId();
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const candidates = usePlateSuggestionSource(tenantId, focused);
  const suggestions = useMemo(
    () => (open ? matchPlates(value, candidates) : EMPTY),
    [open, value, candidates],
  );

  function pick(candidate: PlateCandidate): void {
    if (candidate.parked) return;
    setOpen(false);
    onPick(candidate.plate);
  }

  const nav = useSuggestionNavigation({
    listId,
    items: suggestions,
    open,
    onClose: () => setOpen(false),
    onSelect: pick,
    isDisabled: isParked,
    resetKey: value,
    autoHighlight: false,
  });

  return (
    <>
      <input
        ref={inputRef}
        type="text"
        placeholder="Patente (ej. ABC123)"
        value={value}
        onChange={(event) => {
          onValueChange(parsePlateQuery(event.target.value));
          setOpen(true);
        }}
        onFocus={() => {
          setFocused(true);
          setOpen(true);
        }}
        onClick={() => setOpen(true)}
        onBlur={() => {
          setFocused(false);
          setOpen(false);
          onBlur();
        }}
        onKeyDown={(event) => {
          if (nav.handleKeyDown(event)) return;
          if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setOpen(true);
            return;
          }
          onKeyDown(event);
        }}
        className={`entry-form-plate${invalid ? ' input-error' : ''}`}
        aria-invalid={invalid}
        maxLength={7}
        autoComplete="off"
        spellCheck={false}
        autoFocus={autoFocus}
        {...nav.comboboxProps}
      />
      <SuggestionList
        id={listId}
        ariaLabel="Patentes conocidas"
        anchorRef={inputRef}
        items={suggestions}
        open={open}
        highlightedIndex={nav.highlightedIndex}
        getKey={(candidate) => candidate.plate}
        isDisabled={isParked}
        renderItem={(candidate) => <PlateSuggestionRow candidate={candidate} />}
        onSelect={pick}
      />
    </>
  );
}
