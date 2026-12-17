import { useLiveQuery } from 'dexie-react-hooks';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useCallback,
  type ReactNode,
} from 'react';
import { createEntry } from '../../lib/api/entries';
import { translateApiError } from '../../lib/api/translate';
import { localDb } from '../../lib/db/localDb';
import { entryToLocal } from '../../lib/sync/SyncService';
import { enqueuePendingOp } from '../../lib/sync/enqueue';
import { useNetwork } from '../../lib/network/NetworkContext';
import { useToast } from '../../lib/notifications/ToastProvider';
import { COLORS } from '../../lib/data/colors';
import { Eraser, Printer, PrinterX } from 'lucide-react';
import { generateUuidV7 } from './entryUtils';
import {
  describePrintFailure,
  printEntryTicket,
} from '../../lib/print/printTicket';
import { type LocalRate } from '../../lib/db/localDb';
import { AppSelect, type AppSelectHandle } from '../../lib/ui/AppSelect';
import { SuggestionList } from '../../lib/ui/SuggestionList';
import { useSuggestionNavigation } from '../../lib/ui/useSuggestionNavigation';
import {
  buildVehicleTypeSnapshot,
  isTypeNotAccepted,
  isTypeRequired,
  sortSelectableTypes,
  typeIdForCatalogSelection,
} from './entryVehicleType';
import {
  EntryReservationBanner,
  UpcomingReservationNotice,
} from './ReservationBanner';
import { isLinkableMatch } from './reservationUtils';
import { useReservationMatch } from './useReservationMatch';
import {
  learnLocalPlateProfile,
  plateProfileKey,
  resolvePlateProfile,
} from '../clients/plateProfiles';
import { normalizeClientPlate } from '../clients/clientUtils';
import { PlateField } from './PlateField';
import { hasPlateWildcards, parsePlateQuery } from './plateSuggestions';

export type EntryFormVariant = 'manual' | 'auto';

export type ManualEntryDraft = {
  plate: string;
  brand: string;
  model: string;
  vehicleInput: string;
  vehicleSelected: boolean;
  /** Tipo de vehículo elegido o heredado del catálogo. Opcional: borradores previos. */
  vehicleTypeId?: string;
  color: string;
  colorSelected: boolean;
  rateId: string;
  rateInput: string;
  rateSelected: boolean;
  cochera: string;
  notes: string;
};

const ACTIVE_ENTRY_MESSAGE = 'El vehículo ya tiene un ingreso activo.';

/**
 * Error de formato de la patente, o `''`. Los comodines (`?`, `*`) sirven para
 * buscar sugerencias, pero no se puede registrar una patente incompleta.
 */
export function plateFormatError(plate: string): string {
  if (hasPlateWildcards(plate)) {
    return 'Completá la patente o elegí una sugerencia';
  }
  const normalized = normalizeClientPlate(plate);
  if (normalized.length < 3) return 'Mínimo 3 caracteres';
  if (normalized.length > 7) return 'Máximo 7 caracteres';
  return '';
}

interface Props {
  tenantId: string;
  accessToken: string;
  /** Pre-fill the plate field (auto-detected entries). */
  initialPlate?: string;
  /**
   * La lectura de la cámara es dudosa: `initialPlate` es parcial y puede estar
   * mal. Se precarga para buscar sugerencias, pero NO se completa sola la ficha
   * de esa patente: una lectura errada llenaría los datos de otro auto.
   */
  initialPlateNeedsReview?: boolean;
  /** 'manual' = full card with autofocus + reset-and-refocus on submit.
   *  'auto' = compact card; on submit it notifies onRegistered instead. */
  variant?: EntryFormVariant;
  /** Rendered above the fields (title for manual, plate image for auto). */
  headerSlot?: ReactNode;
  /** Extra buttons rendered next to the submit button (e.g. "Descartar"). */
  extraActions?: ReactNode;
  /** Called after a successful registration with the normalised plate. */
  onRegistered?: (result: { plate: string; entryId: string }) => void;
  /** Header of the printed ticket. Only used by the manual variant. */
  parkingName?: string | null;
  parkingAddress?: string | null;
  parkingCuit?: string | null;
  /** Temporary in-memory draft for the manual operativo form. */
  initialDraft?: ManualEntryDraft | null;
  /** Called as the manual operativo draft changes. Should not update parent state per key stroke. */
  onDraftChange?: (draft: ManualEntryDraft) => void;
  /** Called when the manual operativo draft is intentionally cleared. */
  onDraftReset?: () => void;
}

export type VehicleSuggestion =
  | { kind: 'model'; label: string; brand: string; model: string }
  | { kind: 'brand'; label: string; brand: string };

const SUGGESTION_LIMIT = 10;

/** Clase de cada sugerencia de vehículo: los modelos resaltan más que las marcas. */
export function vehicleSuggestionClass(suggestion: VehicleSuggestion): string {
  return `vehicle-suggestion--${suggestion.kind}`;
}

/** Contenido de una sugerencia de vehículo (formulario de ingreso y ficha de patente). */
export function VehicleSuggestionContent({
  suggestion,
}: {
  suggestion: VehicleSuggestion;
}) {
  return (
    <>
      {suggestion.label}
      {suggestion.kind === 'brand' && (
        <span className="vehicle-suggestion-tag">marca</span>
      )}
    </>
  );
}

export function EntryFormCore({
  tenantId,
  accessToken,
  initialPlate,
  initialPlateNeedsReview = false,
  variant = 'manual',
  headerSlot,
  extraActions,
  onRegistered,
  parkingName = null,
  parkingAddress = null,
  parkingCuit = null,
  initialDraft = null,
  onDraftChange,
  onDraftReset,
}: Props) {
  const { showToast } = useToast();
  const { isOnline } = useNetwork();

  // Field values
  const manualDraft = variant === 'manual' ? initialDraft : null;
  const [plate, setPlate] = useState(
    () => manualDraft?.plate ?? parsePlateQuery(initialPlate ?? '').slice(0, 7),
  );
  const [brand, setBrand] = useState(() => manualDraft?.brand ?? '');
  const [model, setModel] = useState(() => manualDraft?.model ?? '');
  const [vehicleInput, setVehicleInput] = useState(
    () => manualDraft?.vehicleInput ?? '',
  );
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [color, setColor] = useState(() => manualDraft?.color ?? '');
  const [colorSelected, setColorSelected] = useState(
    () => manualDraft?.colorSelected ?? false,
  );
  const [showColorSuggestions, setShowColorSuggestions] = useState(false);
  const [rateId, setRateId] = useState(() => manualDraft?.rateId ?? '');
  const [rateInput, setRateInput] = useState(
    () => manualDraft?.rateInput ?? '',
  );
  const [rateSelected, setRateSelected] = useState(
    () => manualDraft?.rateSelected ?? false,
  );
  const [showRateSuggestions, setShowRateSuggestions] = useState(false);
  const [cochera, setCochera] = useState(() => manualDraft?.cochera ?? '');
  const [notes, setNotes] = useState(() => manualDraft?.notes ?? '');
  const [saving, setSaving] = useState(false);

  // Field errors
  const [plateError, setPlateError] = useState('');
  const [vehicleError, setVehicleError] = useState('');
  const [colorError, setColorError] = useState('');
  const [rateError, setRateError] = useState('');
  const [plateHasActiveEntry, setPlateHasActiveEntry] = useState(false);

  // Banner "Tiene reserva": la reserva confirmada de esta patente dentro de su
  // ventana de llegada. Sólo con conexión; sin red el backend vincula el
  // ingreso por patente cuando sincroniza.
  //
  // Fase 6c: también si llega antes (hasta el tope) o tarde; y si es demasiado
  // temprano, el aviso de la reserva de hoy (`upcoming`), que NO se vincula.
  const { match: reservationMatch, upcoming: upcomingReservation } =
    useReservationMatch({
      tenantId,
      accessToken,
      plate,
      enabled: isOnline && !plateHasActiveEntry && !hasPlateWildcards(plate),
    });

  // Double-Enter confirmation state
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);
  const confirmTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skipNextDraftSyncRef = useRef(false);

  // Refs for Enter/Tab navigation
  const plateRef = useRef<HTMLInputElement>(null);
  const vehicleInputRef = useRef<HTMLInputElement>(null);
  const colorRef = useRef<HTMLInputElement>(null);
  const rateRef = useRef<HTMLInputElement>(null);

  const plateResolved = useRef(false);
  // True when user explicitly selected a catalog suggestion (brand+model resolved).
  const [vehicleSelected, setVehicleSelected] = useState(
    () => manualDraft?.vehicleSelected ?? false,
  );

  // Tipo de vehículo del ingreso. Lo completa solo el modelo del catálogo
  // (`typeAutofilled`) y el operador puede cambiarlo; con texto libre (motos,
  // que no están en el catálogo) lo elige a mano y es obligatorio.
  const [vehicleTypeId, setVehicleTypeId] = useState(
    () => manualDraft?.vehicleTypeId ?? '',
  );
  const [typeAutofilled, setTypeAutofilled] = useState(false);
  const [typeError, setTypeError] = useState('');
  const typeRef = useRef<AppSelectHandle>(null);

  // Tipos vivos de ESTE estacionamiento (mismo criterio que el catálogo).
  const vehicleTypes = useLiveQuery(
    () =>
      localDb.vehicleTypes
        .where('tenantId')
        .equals(tenantId)
        .filter((t) => !t.deletedAt)
        .toArray(),
    [tenantId],
  );
  const selectableTypes = useMemo(
    () => sortSelectableTypes(vehicleTypes ?? []),
    [vehicleTypes],
  );

  // Exclude soft-deleted rates: charging with a rate the owner took down is the
  // whole point of the tombstone sync. `pullRates` already removes them, this is
  // the belt-and-suspenders read.
  const activeRates = useLiveQuery(
    () =>
      localDb.rates
        .where('tenantId')
        .equals(tenantId)
        .filter((r) => r.isActive && !r.deletedAt)
        .sortBy('name'),
    [tenantId],
  );

  // Catálogo de ESTE estacionamiento, sin bajas lógicas.
  //
  // Antes esta query no filtraba por tenant y las deps estaban vacías. Eran dos
  // bugs en uno: al cambiar de estacionamiento sin limpiar IndexedDB el
  // operador veía el catálogo ajeno —y como el formulario OBLIGA a elegir del
  // catálogo, un pick errado escribía el snapshot de marca/modelo de otra playa
  // en un ingreso real— y con `deps: []` la query ni siquiera se re-ejecutaba
  // al cambiar de tenant. `VehiclesPanel` ya lo hacía bien; era asimetría pura.
  const catalogVehicles = useLiveQuery(
    () =>
      localDb.vehicles
        .where('tenantId')
        .equals(tenantId)
        .filter((v) => !v.deletedAt)
        .toArray(),
    [tenantId],
  );

  useEffect(() => {
    plateResolved.current = false;
  }, [plate]);

  useEffect(() => {
    if (variant !== 'manual' || !onDraftChange) return;
    if (skipNextDraftSyncRef.current) {
      skipNextDraftSyncRef.current = false;
      return;
    }
    onDraftChange({
      plate,
      brand,
      model,
      vehicleInput,
      vehicleSelected,
      vehicleTypeId,
      color,
      colorSelected,
      rateId,
      rateInput,
      rateSelected,
      cochera,
      notes,
    });
  }, [
    vehicleTypeId,
    brand,
    cochera,
    color,
    colorSelected,
    model,
    notes,
    onDraftChange,
    plate,
    rateId,
    rateInput,
    rateSelected,
    vehicleInput,
    vehicleSelected,
    variant,
  ]);

  // ── Confirm submit logic ──────────────────────────────────────────────────

  function resetConfirm() {
    if (awaitingConfirm) {
      setAwaitingConfirm(false);
      if (confirmTimeoutRef.current) {
        clearTimeout(confirmTimeoutRef.current);
        confirmTimeoutRef.current = null;
      }
    }
  }

  function triggerSubmitConfirm() {
    if (saving) return;
    if (awaitingConfirm) {
      setAwaitingConfirm(false);
      if (confirmTimeoutRef.current) {
        clearTimeout(confirmTimeoutRef.current);
        confirmTimeoutRef.current = null;
      }
      // El doble Enter es el mismo camino que tocar "Registrar ingreso": imprime.
      void submitEntry({ print: true });
      return;
    }
    setAwaitingConfirm(true);
    confirmTimeoutRef.current = setTimeout(() => {
      setAwaitingConfirm(false);
    }, 2500);
  }

  const prefillContext = useRef({
    plate,
    tenantId,
    color,
    rateId,
    rateInput,
    vehicleInput,
    vehicleTypeId,
  });
  prefillContext.current = {
    plate,
    tenantId,
    color,
    rateId,
    rateInput,
    vehicleInput,
    vehicleTypeId,
  };
  // Remembered data is independent of history. Resolve every option against
  // today's catalog and never overwrite input typed while Dexie was reading.
  // Lo último que escribió el prefill en cada campo. Al elegir otra patente
  // de la lista se vacía lo que vino de la anterior y la ficha nueva no trae;
  // lo que el operador tipeó a mano no coincide y se respeta.
  const autofilledRef = useRef<{
    vehicleInput?: string;
    color?: string;
    rateId?: string;
    vehicleTypeId?: string;
  }>({});

  /**
   * Completa el formulario con la ficha de la patente. Por defecto sólo llena
   * campos vacíos; con `replace` (elegir una patente sugerida) los datos de la
   * ficha pisan a los que ya había: elegir otro auto de la lista cambia el
   * vehículo entero.
   */
  const prefillFromPlate = useCallback(
    async ({ replace = false }: { replace?: boolean } = {}) => {
      const normalized = normalizeClientPlate(plate);
      // Con comodines es una búsqueda, no una patente: `AE?12` no es `AE12`.
      if (!normalized || hasPlateWildcards(plate) || plateResolved.current)
        return;
      if (
        activeRates === undefined ||
        vehicleTypes === undefined ||
        catalogVehicles === undefined
      )
        return;

      const profile = await localDb.plateProfiles.get(
        plateProfileKey(tenantId, normalized),
      );
      const latest = prefillContext.current;
      if (
        latest.tenantId !== tenantId ||
        normalizeClientPlate(latest.plate) !== normalized
      )
        return;
      const usable = profile && !profile.deletedAt;
      const resolved = resolvePlateProfile(usable ? profile : undefined, {
        vehicles: catalogVehicles ?? [],
        types: vehicleTypes ?? [],
        rates: activeRates ?? [],
      });
      const filled = autofilledRef.current;
      const next: typeof filled = replace ? {} : { ...filled };
      // Con `replace`, lo que no trae la ficha nueva se vacía sólo si lo había
      // puesto el prefill anterior y nadie lo tocó.
      const stale = (key: keyof typeof filled, current: string) =>
        replace && current !== '' && current === filled[key];

      if (resolved.color && (replace || !latest.color)) {
        setColor(resolved.color);
        setColorSelected(true);
        next.color = resolved.color;
      } else if (stale('color', latest.color)) {
        setColor('');
        setColorSelected(false);
      }

      const prevRate = resolved.rate;
      if (prevRate && (replace || (!latest.rateId && !latest.rateInput))) {
        setRateId(prevRate.id);
        setRateInput(
          prevRate.shortcutNumber != null
            ? `${prevRate.name} (${prevRate.shortcutNumber})`
            : prevRate.name,
        );
        setRateSelected(true);
        next.rateId = prevRate.id;
      } else if (stale('rateId', latest.rateId)) {
        setRateId('');
        setRateInput('');
        setRateSelected(false);
      }

      if (resolved.vehicle && (replace || !latest.vehicleInput)) {
        const b = resolved.vehicle.brand;
        const m = resolved.vehicle.model ?? '';
        const text = m ? `${b} ${m}` : b;
        setBrand(b);
        setModel(m);
        setVehicleInput(text);
        setVehicleSelected(true);
        next.vehicleInput = text;
      } else if (stale('vehicleInput', latest.vehicleInput)) {
        setBrand('');
        setModel('');
        setVehicleInput('');
        setVehicleSelected(false);
      }

      if (resolved.type && (replace || !latest.vehicleTypeId)) {
        setVehicleTypeId(resolved.type.id);
        setTypeAutofilled(true);
        next.vehicleTypeId = resolved.type.id;
      } else if (stale('vehicleTypeId', latest.vehicleTypeId)) {
        setVehicleTypeId('');
        setTypeAutofilled(false);
      }

      autofilledRef.current = next;
      if (usable) plateResolved.current = true;
    },
    [
      plate,
      tenantId,
      variant,
      initialPlate,
      color,
      rateId,
      vehicleInput,
      activeRates,
      vehicleTypes,
      catalogVehicles,
      vehicleTypeId,
    ],
  );

  // Auto-detected entries: the catalog and types resolve independently of rates.
  const didAutoPrefill = useRef(false);
  useEffect(() => {
    if (variant !== 'auto' || didAutoPrefill.current) return;
    if (
      !initialPlate ||
      initialPlateNeedsReview ||
      activeRates === undefined ||
      vehicleTypes === undefined ||
      catalogVehicles === undefined
    )
      return;
    didAutoPrefill.current = true;
    void prefillFromPlate();
  }, [
    variant,
    initialPlate,
    initialPlateNeedsReview,
    activeRates,
    vehicleTypes,
    catalogVehicles,
    prefillFromPlate,
  ]);

  const checkActivePlate = useCallback(async () => {
    const normalized = normalizeClientPlate(plate);
    if (!normalized || hasPlateWildcards(plate)) {
      setPlateHasActiveEntry(false);
      return;
    }
    const active = await localDb.entries
      .where('tenantId')
      .equals(tenantId)
      .filter((e) => e.plate === normalized && !e.leftAt && !e.deletedAt)
      .first();
    setPlateHasActiveEntry(Boolean(active));
    if (active) {
      setPlateError(ACTIVE_ENTRY_MESSAGE);
    }
  }, [plate, tenantId]);

  function handlePlateBlur() {
    void prefillFromPlate();
    void checkActivePlate();
  }

  // Elegir una patente sugerida: se escribe, y con el render ya hecho (el
  // prefill lee la patente del closure) se completa la ficha y se pasa a
  // vehículo, igual que con Enter.
  const pickedPlateRef = useRef<string | null>(null);
  function handlePickPlate(picked: string): void {
    pickedPlateRef.current = picked;
    setPlate(picked);
    setPlateError('');
    setPlateHasActiveEntry(false);
    resetConfirm();
  }
  useEffect(() => {
    if (pickedPlateRef.current === null || pickedPlateRef.current !== plate)
      return;
    pickedPlateRef.current = null;
    // Elegir de la lista cambia de auto: la ficha nueva pisa a la anterior.
    void prefillFromPlate({ replace: true });
    void checkActivePlate();
    requestAnimationFrame(() => vehicleInputRef.current?.focus());
  }, [plate, prefillFromPlate, checkActivePlate]);

  // 0 = prefix match, 1 = word-boundary match, 2 = contains match
  const scoreMatch = useCallback((name: string, q: string): number => {
    const lower = name.toLowerCase();
    if (lower.startsWith(q)) return 0;
    if (lower.split(/[\s\-_]+/).some((w) => w.startsWith(q))) return 1;
    return 2;
  }, []);

  // Build combined suggestions sorted by relevance: models first, then brands.
  const suggestions = useMemo<VehicleSuggestion[]>(() => {
    const q = vehicleInput.trim().toLowerCase();
    if (!q || vehicleSelected) return [];

    // Única fuente: el catálogo sincronizado. Antes había un fallback a una
    // lista estática de 244 modelos hardcodeada en el repo, pero era
    // todo-o-nada: apenas había UN vehículo en la base local la lista entera se
    // ignoraba, así que con el seed viejo (3 globales) el operador solo podía
    // cargar Corolla, Ranger o Kangoo. El catálogo global ahora vive en la base
    // y lo siembra una migración.
    const source: { brand: string; model: string }[] = catalogVehicles ?? [];

    const modelBrands = new Map<string, Set<string>>();
    for (const v of source) {
      const key = v.model.toLowerCase();
      if (!modelBrands.has(key)) modelBrands.set(key, new Set());
      modelBrands.get(key)!.add(v.brand.toLowerCase());
    }
    const ambiguous = new Set(
      [...modelBrands.entries()]
        .filter(([, brands]) => brands.size > 1)
        .map(([m]) => m),
    );

    type ModelSuggestion = Extract<VehicleSuggestion, { kind: 'model' }>;

    // Collect all model matches with relevance score, then sort
    const seenModels = new Set<string>();
    const modelMatches: { score: number; s: ModelSuggestion }[] = [];
    for (const v of source) {
      if (!v.model.toLowerCase().includes(q)) continue;
      const key = `${v.brand}|${v.model}`;
      if (seenModels.has(key)) continue;
      seenModels.add(key);
      const isAmbig = ambiguous.has(v.model.toLowerCase());
      modelMatches.push({
        score: scoreMatch(v.model, q),
        s: {
          kind: 'model',
          label: isAmbig ? `${v.model} — ${v.brand}` : v.model,
          brand: v.brand,
          model: v.model,
        },
      });
    }
    modelMatches.sort(
      (a, b) => a.score - b.score || a.s.model.localeCompare(b.s.model),
    );
    const result: VehicleSuggestion[] = modelMatches
      .slice(0, SUGGESTION_LIMIT)
      .map((m) => m.s);

    // Fill remaining slots with brand matches (also sorted by relevance)
    if (result.length < SUGGESTION_LIMIT) {
      const seenBrands = new Set<string>();
      const brandMatches: { score: number; brand: string }[] = [];
      for (const v of source) {
        if (!v.brand.toLowerCase().includes(q)) continue;
        if (seenBrands.has(v.brand)) continue;
        seenBrands.add(v.brand);
        brandMatches.push({ score: scoreMatch(v.brand, q), brand: v.brand });
      }
      brandMatches.sort(
        (a, b) => a.score - b.score || a.brand.localeCompare(b.brand),
      );
      for (const { brand } of brandMatches) {
        result.push({ kind: 'brand', label: brand, brand });
        if (result.length >= SUGGESTION_LIMIT) break;
      }
    }

    return result;
  }, [vehicleInput, catalogVehicles, scoreMatch, vehicleSelected]);

  /**
   * El catálogo local está vacío: o nunca se sincronizó, o el pull falló. El
   * formulario exige elegir del catálogo, así que en ese estado no se puede
   * registrar ningún ingreso y hay que decirlo en vez de rechazar en silencio.
   */
  const catalogIsEmpty =
    catalogVehicles !== undefined && catalogVehicles.length === 0;

  // True when the current vehicleInput query matches at least one catalog entry.
  // Independent of vehicleSelected — used to enforce catalog selection.
  const hasCatalogMatches = useMemo(() => {
    const q = vehicleInput.trim().toLowerCase();
    if (!q) return false;
    const source = catalogVehicles ?? [];
    return source.some(
      (v) =>
        v.model.toLowerCase().includes(q) || v.brand.toLowerCase().includes(q),
    );
  }, [vehicleInput, catalogVehicles]);

  const colorSuggestions = useMemo(() => {
    const q = color.trim().toLowerCase();
    if (!q || colorSelected) return [];
    return [...COLORS]
      .filter((c) => c.toLowerCase().includes(q))
      .sort(
        (a, b) => scoreMatch(a, q) - scoreMatch(b, q) || a.localeCompare(b),
      );
  }, [color, colorSelected, scoreMatch]);

  const rateSuggestions = useMemo<LocalRate[]>(() => {
    const q = rateInput.trim().toLowerCase();
    if (!q || rateSelected) return [];
    const rates = activeRates ?? [];
    const scored: { score: number; r: LocalRate }[] = [];
    for (const r of rates) {
      const numStr = r.shortcutNumber != null ? String(r.shortcutNumber) : '';
      const nameLower = r.name.toLowerCase();
      let score = -1;
      if (numStr && numStr === q) score = 0;
      else if (numStr && numStr.startsWith(q)) score = 1;
      else if (nameLower.startsWith(q)) score = 2;
      else if (numStr && numStr.includes(q)) score = 3;
      else if (nameLower.includes(q)) score = 4;
      if (score >= 0) scored.push({ score, r });
    }
    scored.sort(
      (a, b) => a.score - b.score || a.r.name.localeCompare(b.r.name),
    );
    return scored.map((x) => x.r);
  }, [rateInput, rateSelected, activeRates]);

  // Teclado y ARIA de los tres desplegables: un solo comportamiento
  // (`useSuggestionNavigation`). Elegir con el teclado además pasa al campo
  // siguiente; con el mouse, cada campo decide (igual que antes).
  const vehicleListId = useId();
  const colorListId = useId();
  const rateListId = useId();
  const vehicleNav = useSuggestionNavigation({
    listId: vehicleListId,
    items: suggestions,
    open: showSuggestions,
    onClose: () => setShowSuggestions(false),
    onSelect: (s) => {
      const hasResolvedType = selectSuggestion(s);
      if (hasResolvedType) {
        colorRef.current?.focus();
      } else {
        requestAnimationFrame(() => typeRef.current?.focus());
      }
    },
    resetKey: vehicleInput,
  });
  const colorNav = useSuggestionNavigation({
    listId: colorListId,
    items: colorSuggestions,
    open: showColorSuggestions,
    onClose: () => setShowColorSuggestions(false),
    onSelect: (c) => {
      selectColorSuggestion(c);
      rateRef.current?.focus();
    },
    resetKey: color,
  });
  const rateNav = useSuggestionNavigation({
    listId: rateListId,
    items: rateSuggestions,
    open: showRateSuggestions,
    onClose: () => setShowRateSuggestions(false),
    onSelect: (r) => selectRateSuggestion(r),
    resetKey: rateInput,
  });

  function rateLabel(r: LocalRate): string {
    return r.shortcutNumber != null
      ? `${r.name} (${r.shortcutNumber})`
      : r.name;
  }

  function selectRateSuggestion(r: LocalRate) {
    setRateId(r.id);
    setRateInput(rateLabel(r));
    setRateSelected(true);
    setRateError('');
    setShowRateSuggestions(false);
  }

  function handleRateInputChange(value: string) {
    setRateInput(value);
    setRateId('');
    setRateSelected(false);
    setRateError('');
    setShowRateSuggestions(true);
    resetConfirm();
  }

  function handleRateInputBlur() {
    setTimeout(() => setShowRateSuggestions(false), 150);
  }

  function selectColorSuggestion(c: string) {
    setColor(c);
    setColorSelected(true);
    setColorError('');
    setShowColorSuggestions(false);
  }

  function handleColorInputChange(value: string) {
    setColor(value);
    setColorError('');
    setColorSelected(false);
    setShowColorSuggestions(true);
    resetConfirm();
  }

  function handleColorInputBlur() {
    setTimeout(() => setShowColorSuggestions(false), 150);
  }

  function selectSuggestion(s: VehicleSuggestion): boolean {
    const b = s.brand;
    const m = s.kind === 'model' ? s.model : '';
    setBrand(b);
    setModel(m);
    setVehicleInput(m ? `${b} ${m}` : b);
    setVehicleError('');
    setVehicleSelected(true);
    setShowSuggestions(false);
    // El modelo del catálogo lleva al tipo. Si el catálogo no lo resuelve (o
    // apunta a un tipo que ya no existe) se deja vacío y se elige a mano.
    const catalogType = typeIdForCatalogSelection(catalogVehicles ?? [], b, m);
    const known = selectableTypes.some((t) => t.id === catalogType);
    setVehicleTypeId(known && catalogType ? catalogType : '');
    setTypeAutofilled(known);
    setTypeError('');
    return known;
  }

  function handleVehicleInputChange(value: string) {
    setVehicleInput(value);
    setVehicleError('');
    setVehicleSelected(false);
    setBrand('');
    setModel('');
    setShowSuggestions(true);
    // Un tipo que puso el catálogo se va con la selección; uno elegido a mano
    // se queda (la moto escrita a mano conserva el «Moto» que ya se eligió).
    if (typeAutofilled) {
      setVehicleTypeId('');
      setTypeAutofilled(false);
    }
    resetConfirm();
  }

  function handleVehicleInputBlur() {
    setTimeout(() => setShowSuggestions(false), 150);
  }

  // ── Enter / Tab navigation ────────────────────────────────────────────────

  function handlePlateKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter' && e.key !== 'Tab') return;
    e.preventDefault();
    const formatError = plateFormatError(plate);
    if (formatError) {
      setPlateError(formatError);
      return;
    }
    setPlateError('');
    vehicleInputRef.current?.focus();
  }

  function handleVehicleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Lista abierta: flechas, Escape y elegir con Enter/Tab.
    if (vehicleNav.handleKeyDown(e)) return;
    if (e.key !== 'Enter' && e.key !== 'Tab') return;
    e.preventDefault();
    if (!vehicleInput.trim()) {
      setVehicleError('Ingresá el vehículo');
      return;
    }
    if (!vehicleSelected) {
      if (hasCatalogMatches) {
        setVehicleError('Seleccioná un vehículo de la lista');
        setShowSuggestions(true);
        return;
      }
      if (catalogIsEmpty) {
        setVehicleError('Vehículo no encontrado en el catálogo');
        return;
      }
      // Texto libre (p. ej. una moto): no hay catálogo de dónde sacar el tipo,
      // así que el foco pasa al selector «Tipo» si todavía no se eligió.
      setShowSuggestions(false);
      if (!vehicleTypeId) typeRef.current?.focus();
      else colorRef.current?.focus();
      return;
    }
    setShowSuggestions(false);
    if (!vehicleTypeId) {
      requestAnimationFrame(() => typeRef.current?.focus());
      return;
    }
    colorRef.current?.focus();
  }

  function handleColorKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (colorNav.handleKeyDown(e)) return;
    if (e.key !== 'Enter' && e.key !== 'Tab') return;
    e.preventDefault();
    if (!color.trim()) {
      setColorError('Ingresá el color');
      return;
    }
    if (!colorSelected) {
      setColorError('Seleccioná un color de la lista');
      setShowColorSuggestions(true);
      return;
    }
    setShowColorSuggestions(false);
    rateRef.current?.focus();
  }

  function handleRateKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (rateNav.handleKeyDown(e)) return;
    if (e.key !== 'Enter' && e.key !== 'Tab') return;
    e.preventDefault();
    if (!rateSelected) {
      setRateError('Seleccioná una tarifa de la lista');
      if (rateSuggestions.length > 0) setShowRateSuggestions(true);
      return;
    }
    if (!validateAll()) return;
    triggerSubmitConfirm();
  }

  // Optional fields: Enter triggers submit confirm flow (skip cochera/notes)
  function handleOptionalKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (!validateAll()) return;
    triggerSubmitConfirm();
  }

  // ── Validation ────────────────────────────────────────────────────────────

  function validateAll(): boolean {
    let ok = true;
    const formatError = plateFormatError(plate);
    if (formatError) {
      setPlateError(formatError);
      ok = false;
    } else if (plateHasActiveEntry) {
      setPlateError(ACTIVE_ENTRY_MESSAGE);
      ok = false;
    }
    if (!vehicleInput.trim()) {
      setVehicleError('Ingresá el vehículo');
      ok = false;
    } else if (!vehicleSelected && (catalogIsEmpty || hasCatalogMatches)) {
      // Con el catálogo vacío el input rechaza TODO, y un mensaje de "no
      // encontrado" haría creer que el modelo no existe cuando en realidad
      // falta sincronizar. Se distinguen los dos casos.
      setVehicleError(
        catalogIsEmpty
          ? 'El catálogo no está sincronizado. Sincronizá para cargar ingresos.'
          : 'Seleccioná un vehículo de la lista',
      );
      ok = false;
    }
    // Si el catálogo no pudo inferir el tipo, se elige a mano para preservar
    // métricas/filtros por categoría sin mostrar el selector en el caso común.
    if (vehicleInput.trim() && !vehicleTypeId) {
      setTypeError('Elegí el tipo de vehículo');
      ok = false;
    }
    if (!color.trim()) {
      setColorError('Ingresá el color');
      ok = false;
    } else if (!colorSelected) {
      setColorError('Seleccioná un color de la lista');
      ok = false;
    }
    if (!rateSelected) {
      setRateError('Seleccioná una tarifa de la lista');
      ok = false;
    }
    if (!ok) {
      if (formatError || plateHasActiveEntry) plateRef.current?.focus();
      else if (!vehicleInput.trim() || (hasCatalogMatches && !vehicleSelected))
        vehicleInputRef.current?.focus();
      else if (typeError || (vehicleInput.trim() && !vehicleTypeId))
        requestAnimationFrame(() => typeRef.current?.focus());
      else if (!color.trim() || !colorSelected) colorRef.current?.focus();
      else rateRef.current?.focus();
    }
    return ok;
  }

  // aria-disabled conserva el aspecto bloqueado sin impedir que un intento
  // active validateAll. El disabled nativo queda reservado al guardado.
  const canSubmit =
    !plateFormatError(plate) &&
    !plateHasActiveEntry &&
    vehicleInput.trim().length > 0 &&
    (vehicleSelected || (!catalogIsEmpty && !hasCatalogMatches)) &&
    vehicleTypeId !== '' &&
    colorSelected &&
    rateSelected;
  const typeNotAccepted = isTypeNotAccepted(
    vehicleTypeId || undefined,
    selectableTypes,
  );
  const shouldShowVehicleType = vehicleInput.trim().length > 0;
  const hasAnyManualInput =
    variant === 'manual' &&
    [
      plate,
      brand,
      model,
      vehicleInput,
      vehicleTypeId,
      color,
      rateInput,
      cochera,
      notes,
    ].some((value) => value.trim().length > 0);

  // ── Submit ────────────────────────────────────────────────────────────────

  function resetFields() {
    setPlate('');
    setBrand('');
    setModel('');
    setVehicleInput('');
    setColor('');
    setColorSelected(false);
    setShowColorSuggestions(false);
    setRateId('');
    setRateInput('');
    setRateSelected(false);
    setShowRateSuggestions(false);
    setCochera('');
    setNotes('');
    setPlateError('');
    setVehicleError('');
    setColorError('');
    setRateError('');
    setAwaitingConfirm(false);
    if (confirmTimeoutRef.current) clearTimeout(confirmTimeoutRef.current);
    setVehicleSelected(false);
    setVehicleTypeId('');
    setTypeAutofilled(false);
    setTypeError('');
  }

  function handleClearManualEntry(): void {
    resetFields();
    onDraftReset?.();
    requestAnimationFrame(() => plateRef.current?.focus());
  }

  async function submitEntry({ print }: { print: boolean }): Promise<void> {
    const normalizedPlate = normalizeClientPlate(plate);

    const stillActive = await localDb.entries
      .where('tenantId')
      .equals(tenantId)
      .filter((e) => e.plate === normalizedPlate && !e.leftAt && !e.deletedAt)
      .first();
    if (stillActive) {
      setPlateHasActiveEntry(true);
      setPlateError(ACTIVE_ENTRY_MESSAGE);
      showToast({ message: ACTIVE_ENTRY_MESSAGE, kind: 'error' });
      return;
    }

    const finalBrand = vehicleSelected ? brand : '';
    const finalModel = vehicleSelected ? model : vehicleInput.trim();

    const selectedRate = activeRates?.find((r) => r.id === rateId);
    const typeSnapshot = buildVehicleTypeSnapshot(
      vehicleTypeId || undefined,
      selectableTypes,
    );
    const entryId = generateUuidV7();
    const now = new Date().toISOString();

    // Resolve active cash session and compute ticket number
    const activeSession = await localDb.cashSessions
      .where('tenantId')
      .equals(tenantId)
      .filter((s) => !s.closedAt)
      .first();

    const ticketNumber = activeSession
      ? (
          await localDb.entries
            .where('cashSessionId')
            .equals(activeSession.id)
            .toArray()
        ).reduce((max, entry) => Math.max(max, entry.ticketNumber ?? 0), 0) + 1
      : undefined;

    const body = {
      id: entryId,
      plate: normalizedPlate,
      color: color.trim() || undefined,
      cochera: cochera.trim() || undefined,
      notes: notes.trim() || undefined,
      enteredAt: now,
      vehicleBrand: finalBrand || undefined,
      vehicleModel: finalModel || undefined,
      vehicleTypeId: typeSnapshot.vehicleTypeId,
      vehicleCategory: typeSnapshot.vehicleCategory,
      rateId: selectedRate?.id,
      rateSnapshotName: selectedRate?.name,
      rateSnapshotHourPriceArs: selectedRate
        ? parseFloat(selectedRate.hourPriceArs)
        : undefined,
      rateSnapshotStayPriceArs: selectedRate
        ? parseFloat(selectedRate.stayPriceArs)
        : undefined,
      rateSnapshotFractionPriceArs: selectedRate
        ? parseFloat(selectedRate.fractionPriceArs)
        : undefined,
      rateSnapshotMediaEstadiaPriceArs: selectedRate
        ? parseFloat(selectedRate.mediaEstadiaPriceArs)
        : undefined,
      cashSessionId: activeSession?.id,
      ticketNumber,
      // Sólo la reserva que mostró el banner, y sólo con conexión: offline el
      // backend la busca por patente al sincronizar. Si ya no vale, el backend
      // la ignora y busca igual: nunca rechaza el ingreso por esto.
      reservationId:
        isOnline && reservationMatch && isLinkableMatch(reservationMatch)
          ? reservationMatch.id
          : undefined,
    };

    setSaving(true);
    try {
      if (isOnline) {
        const result = await createEntry({
          tenantId,
          bearer: accessToken,
          body,
        });
        // El mapper del sync: trae también la reserva vinculada y el prepago
        // que escribió el backend, que la salida necesita para cobrar sólo el
        // excedente.
        const localEntry = entryToLocal(result);
        await localDb.entries.put(localEntry);
        await learnLocalPlateProfile(localEntry).catch((error) =>
          console.error(
            '[plate-profiles] No se pudo actualizar la ficha local.',
            error,
          ),
        );
      } else {
        await localDb.transaction(
          'rw',
          localDb.entries,
          localDb.pendingOps,
          localDb.plateProfiles,
          async () => {
            await localDb.entries.put({
              id: entryId,
              tenantId,
              plate: normalizedPlate,
              color: color.trim() || undefined,
              cochera: cochera.trim() || undefined,
              notes: notes.trim() || undefined,
              enteredAt: now,
              vehicleBrand: finalBrand || undefined,
              vehicleModel: finalModel || undefined,
              vehicleTypeId: typeSnapshot.vehicleTypeId,
              vehicleCategory: typeSnapshot.vehicleCategory,
              vehicleType: typeSnapshot.vehicleType,
              rateId: selectedRate?.id,
              rateSnapshotName: selectedRate?.name,
              rateSnapshotHourPriceArs: selectedRate?.hourPriceArs,
              rateSnapshotStayPriceArs: selectedRate?.stayPriceArs,
              rateSnapshotFractionPriceArs: selectedRate?.fractionPriceArs,
              rateSnapshotMediaEstadiaPriceArs:
                selectedRate?.mediaEstadiaPriceArs,
              cashSessionId: activeSession?.id,
              ticketNumber,
              version: 1,
              syncSeq: 0,
              updatedAt: now,
            });
            await enqueuePendingOp({
              entityType: 'entry',
              operation: 'create',
              tenantId,
              entityId: entryId,
              payload: body,
              status: 'pending',
            });
            const saved = await localDb.entries.get(entryId);
            if (saved) await learnLocalPlateProfile(saved);
          },
        );
      }

      showToast({
        message: isOnline
          ? `Ingreso registrado: ${normalizedPlate}`
          : `Guardado localmente: ${normalizedPlate}`,
        kind: 'success',
      });

      if (print) {
        // Best-effort y a propósito fuera del try/catch de arriba: el ingreso ya
        // está en Dexie (y en pendingOps si estamos offline), así que una falla
        // de impresión NO puede reportarse como un ingreso fallido ni revertir
        // nada. Tampoco se espera: el operador sigue tipeando la patente que
        // viene mientras el trabajo se encola en el spooler.
        void printEntryTicket(
          {
            parkingName,
            parkingAddress,
            parkingCuit,
            plate: normalizedPlate,
            vehicleBrand: finalBrand || null,
            vehicleModel: finalModel || null,
            color: color.trim() || null,
            cochera: cochera.trim() || null,
            notes: notes.trim() || null,
            enteredAt: now,
            rateNumber: selectedRate?.shortcutNumber ?? null,
            rateName: selectedRate?.name ?? null,
            ticketNumber: ticketNumber ?? null,
          },
          tenantId,
        ).then((outcome) => {
          if (!outcome.ok) {
            showToast({
              message: describePrintFailure(outcome),
              kind: 'error',
            });
          }
        });
      }

      if (variant === 'auto') {
        onRegistered?.({ plate: normalizedPlate, entryId });
      } else {
        skipNextDraftSyncRef.current = true;
        resetFields();
        onDraftReset?.();
        setTimeout(() => plateRef.current?.focus(), 50);
      }
    } catch (error) {
      showToast({ message: translateApiError(error), kind: 'error' });
    } finally {
      setSaving(false);
    }
  }

  // Button click: direct submit (no double-confirm, click is already intentional)
  async function handleSubmit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (saving) return;
    if (!validateAll()) return;
    await submitEntry({ print: true });
  }

  // "Registrar sin imprimir": mismo registro, sin papel.
  async function handleSubmitWithoutPrinting(): Promise<void> {
    if (saving) return;
    if (!validateAll()) return;
    resetConfirm();
    await submitEntry({ print: false });
  }

  return (
    <form
      className={`entry-form${variant === 'auto' ? ' entry-form--auto' : ''}`}
      onSubmit={(e) => {
        void handleSubmit(e);
      }}
    >
      {headerSlot ??
        (variant === 'manual' ? (
          <div className="entry-form-head">
            <h3 className="entry-form-title">Registrar ingreso</h3>
            <button
              type="button"
              className="entry-form-clear-button"
              onClick={handleClearManualEntry}
              disabled={saving || !hasAnyManualInput}
              title="Borrar datos del ingreso"
              aria-label="Borrar datos del ingreso"
            >
              <Eraser size={17} aria-hidden="true" />
            </button>
          </div>
        ) : null)}

      <div className="entry-form-fields auth-form">
        <div className="form-field">
          <PlateField
            tenantId={tenantId}
            inputRef={plateRef}
            value={plate}
            onValueChange={(value) => {
              setPlate(value);
              setPlateError('');
              setPlateHasActiveEntry(false);
              resetConfirm();
            }}
            onPick={handlePickPlate}
            onBlur={handlePlateBlur}
            onKeyDown={handlePlateKeyDown}
            invalid={!!plateError}
            autoFocus={variant === 'manual'}
          />
          {plateError && <p className="field-error">{plateError}</p>}
          {reservationMatch ? (
            <EntryReservationBanner match={reservationMatch} />
          ) : upcomingReservation ? (
            <UpcomingReservationNotice upcoming={upcomingReservation} />
          ) : null}
        </div>

        <div className="form-field">
          <div className="entry-form-vehicle-input-container">
            <input
              ref={vehicleInputRef}
              type="text"
              placeholder={
                catalogIsEmpty
                  ? 'Catálogo sin sincronizar — sincronizá para cargar'
                  : 'Vehículo (ej. Bora, BMW, Toyota Hilux)'
              }
              disabled={catalogIsEmpty}
              value={vehicleInput}
              onChange={(e) => {
                handleVehicleInputChange(e.target.value);
              }}
              onFocus={() => {
                if (!vehicleSelected && vehicleInput) {
                  setShowSuggestions(true);
                }
              }}
              onBlur={handleVehicleInputBlur}
              onKeyDown={handleVehicleKeyDown}
              maxLength={120}
              autoComplete="off"
              className={vehicleError ? 'input-error' : undefined}
              aria-invalid={!!vehicleError}
              {...vehicleNav.comboboxProps}
            />
            <SuggestionList
              id={vehicleListId}
              ariaLabel="Vehículos sugeridos"
              anchorRef={vehicleInputRef}
              items={suggestions}
              open={showSuggestions}
              highlightedIndex={vehicleNav.highlightedIndex}
              onHighlight={vehicleNav.setHighlightedIndex}
              getKey={(s) =>
                s.kind === 'model'
                  ? `model:${s.brand}|${s.model}`
                  : `brand:${s.brand}`
              }
              itemClassName={vehicleSuggestionClass}
              renderItem={(s) => <VehicleSuggestionContent suggestion={s} />}
              onSelect={selectSuggestion}
            />
          </div>
          {vehicleError && <p className="field-error">{vehicleError}</p>}
        </div>

        {shouldShowVehicleType ? (
          <div className="form-field">
            <AppSelect
              ref={typeRef}
              value={vehicleTypeId}
              onChange={(value) => {
                setVehicleTypeId(value);
                setTypeAutofilled(false);
                setTypeError('');
                resetConfirm();
              }}
              placeholder={
                isTypeRequired(vehicleSelected) && vehicleInput.trim()
                  ? 'Tipo de vehículo (obligatorio)'
                  : 'Tipo de vehículo'
              }
              options={selectableTypes.map((t) => ({
                value: t.id,
                label: t.accepted ? t.name : `${t.name} (no se acepta)`,
              }))}
              error={typeError !== ''}
              disabled={saving}
            />
            {typeError && <p className="field-error">{typeError}</p>}
            {typeNotAccepted && (
              <p className="field-hint field-warning" role="status">
                Este tipo no se acepta en caja, ¿registrar igual?
              </p>
            )}
          </div>
        ) : null}

        <div className="form-field">
          <div className="entry-form-vehicle-input-container">
            <input
              ref={colorRef}
              type="text"
              placeholder="Color (ej. NEGRO, GRIS, ROJO)"
              value={color}
              onChange={(e) => handleColorInputChange(e.target.value)}
              onFocus={() => {
                if (!colorSelected && color) setShowColorSuggestions(true);
              }}
              onBlur={handleColorInputBlur}
              onKeyDown={handleColorKeyDown}
              maxLength={50}
              autoComplete="off"
              className={colorError ? 'input-error' : undefined}
              aria-invalid={!!colorError}
              {...colorNav.comboboxProps}
            />
            <SuggestionList
              id={colorListId}
              ariaLabel="Colores sugeridos"
              anchorRef={colorRef}
              items={colorSuggestions}
              open={showColorSuggestions}
              highlightedIndex={colorNav.highlightedIndex}
              onHighlight={colorNav.setHighlightedIndex}
              getKey={(c) => c}
              renderItem={(c) => c}
              onSelect={(c) => {
                selectColorSuggestion(c);
                rateRef.current?.focus();
              }}
            />
          </div>
          {colorError && <p className="field-error">{colorError}</p>}
        </div>

        <div className="form-field">
          <div className="entry-form-vehicle-input-container">
            <input
              ref={rateRef}
              type="text"
              placeholder="Tarifa (ej. 1, dia auto)"
              value={rateInput}
              onChange={(e) => handleRateInputChange(e.target.value)}
              onFocus={() => {
                if (!rateSelected && rateInput) setShowRateSuggestions(true);
              }}
              onBlur={handleRateInputBlur}
              onKeyDown={handleRateKeyDown}
              autoComplete="off"
              className={rateError ? 'input-error' : undefined}
              aria-invalid={!!rateError}
              {...rateNav.comboboxProps}
            />
            <SuggestionList
              id={rateListId}
              ariaLabel="Tarifas sugeridas"
              anchorRef={rateRef}
              items={rateSuggestions}
              open={showRateSuggestions}
              highlightedIndex={rateNav.highlightedIndex}
              onHighlight={rateNav.setHighlightedIndex}
              getKey={(r) => r.id}
              renderItem={(r) => (
                <>
                  {r.name}
                  {r.shortcutNumber != null && (
                    <span className="vehicle-suggestion-tag">
                      {r.shortcutNumber}
                    </span>
                  )}
                </>
              )}
              onSelect={selectRateSuggestion}
            />
          </div>
          {rateError && <p className="field-error">{rateError}</p>}
        </div>

        <div className="form-field">
          <input
            type="text"
            placeholder="Cochera (opcional)"
            value={cochera}
            onChange={(e) => {
              setCochera(e.target.value);
            }}
            onKeyDown={handleOptionalKeyDown}
            maxLength={100}
          />
        </div>

        <div className="form-field">
          <input
            type="text"
            placeholder="Notas (opcional)"
            value={notes}
            onChange={(e) => {
              setNotes(e.target.value);
            }}
            onKeyDown={handleOptionalKeyDown}
            maxLength={500}
          />
        </div>

        <div className="entry-form-actions">
          {extraActions}
          <button
            // type="button" es obligatorio: sin eso sería el submit implícito
            // del form y terminaría imprimiendo.
            type="button"
            className="entry-action-square"
            onClick={() => void handleSubmitWithoutPrinting()}
            disabled={saving}
            aria-disabled={saving || !canSubmit}
            title="Registrar sin imprimir ticket"
            aria-label="Registrar sin imprimir ticket"
          >
            <PrinterX size={24} aria-hidden="true" />
          </button>
          <button
            type="submit"
            className={`primary-button${awaitingConfirm ? ' primary-button--confirm' : ''}`}
            disabled={saving}
            aria-disabled={saving || !canSubmit}
            title="Registrar ingreso e imprimir ticket"
            aria-label="Registrar ingreso e imprimir ticket"
          >
            {variant === 'auto' || (!saving && !awaitingConfirm) ? (
              <Printer size={18} aria-hidden="true" />
            ) : null}
            <span>
              {saving
                ? 'Registrando...'
                : awaitingConfirm
                  ? '¿Confirmar? (Enter)'
                  : 'Registrar ingreso'}
            </span>
          </button>
        </div>
      </div>
    </form>
  );
}
