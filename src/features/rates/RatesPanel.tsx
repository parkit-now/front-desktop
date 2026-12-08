import type { ColumnDef } from '@tanstack/react-table';
import { useLiveQuery } from 'dexie-react-hooks';
import { Pencil, Plus, Power, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { DataTable, type DataTableFilterOption } from '../data-table';
import { dateTimeSorting } from '../data-table/utils';
import {
  createRate,
  deactivateRate as deleteRateApi,
  type CreateRateDto,
  type RateDto,
  type UpdateRateDto,
  updateRate,
} from '../../lib/api/rates';
import { translateApiError } from '../../lib/api/translate';
import { localDb, type LocalRate } from '../../lib/db/localDb';
import { enqueuePendingOp } from '../../lib/sync/enqueue';
import {
  formatArgentinaDateTime,
  formatArs,
  toMoneyInputString,
  toMoneyNumber,
} from '../../lib/format/argentina';
import { useNetwork } from '../../lib/network/NetworkContext';
import { useToast } from '../../lib/notifications/ToastProvider';
import { useSync } from '../../lib/sync/SyncContext';
import { ConfirmDialog } from '../../lib/ui/ConfirmDialog';

type Props = {
  accessToken: string;
  userId: string;
  tenantId: string;
  canManage: boolean;
};

type EditorMode = 'create' | 'edit';

type FormState = {
  name: string;
  hourPriceArs: string;
  stayPriceArs: string;
  fractionPriceArs: string;
  mediaEstadiaPriceArs: string;
  autoFractionPrice: boolean;
  shortcutNumber: string;
};

type FormErrors = {
  name?: string;
  hourPriceArs?: string;
  stayPriceArs?: string;
  fractionPriceArs?: string;
  mediaEstadiaPriceArs?: string;
  shortcutNumber?: string;
};

/** Orden visual del formulario: el primero inválido recibe el foco. */
const FORM_FIELD_ORDER: (keyof FormErrors)[] = [
  'shortcutNumber',
  'name',
  'hourPriceArs',
  'fractionPriceArs',
  'mediaEstadiaPriceArs',
  'stayPriceArs',
];

const FIELD_INPUT_ID: Record<keyof FormErrors, string> = {
  shortcutNumber: 'rate-shortcut',
  name: 'rate-name',
  hourPriceArs: 'rate-hour-price',
  fractionPriceArs: 'rate-fraction-price',
  mediaEstadiaPriceArs: 'rate-media-estadia-price',
  stayPriceArs: 'rate-stay-price',
};

const FORM_ERROR_MESSAGE = 'Completá los campos marcados en rojo.';

const FRACTIONS_PER_HOUR = 12;

function derivedFractionPrice(hourPriceRaw: string): string {
  const hour = validateMoney(hourPriceRaw);
  if (hour.error || hour.value === undefined) return '';
  return toMoneyInputString(
    Math.round((hour.value / FRACTIONS_PER_HOUR) * 100) / 100,
  );
}

type RateConfirmAction = {
  kind: 'deactivate' | 'activate' | 'delete';
  rate: RateDto;
};

const STATUS_FILTER_OPTIONS: DataTableFilterOption[] = [
  { value: 'Activa', label: 'Activa' },
  { value: 'Inactiva', label: 'Inactiva' },
];

function rateStatus(rate: RateDto): 'Activa' | 'Inactiva' {
  return rate.isActive ? 'Activa' : 'Inactiva';
}

function localToDisplay(r: LocalRate): RateDto {
  return {
    id: r.id,
    tenantId: r.tenantId,
    name: r.name,
    hourPriceArs: parseFloat(r.hourPriceArs),
    stayPriceArs: parseFloat(r.stayPriceArs),
    fractionPriceArs: parseFloat(r.fractionPriceArs),
    mediaEstadiaPriceArs: parseFloat(r.mediaEstadiaPriceArs),
    autoFractionPrice: r.autoFractionPrice,
    isActive: r.isActive,
    shortcutNumber: r.shortcutNumber ?? null,
    version: r.version,
    syncSeq: r.syncSeq,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function apiToLocal(r: RateDto): LocalRate {
  return {
    id: r.id,
    tenantId: r.tenantId,
    name: r.name,
    hourPriceArs: String(r.hourPriceArs),
    stayPriceArs: String(r.stayPriceArs),
    fractionPriceArs: String(r.fractionPriceArs),
    mediaEstadiaPriceArs: String(r.mediaEstadiaPriceArs),
    autoFractionPrice: r.autoFractionPrice,
    isActive: r.isActive,
    shortcutNumber: r.shortcutNumber ?? undefined,
    version: r.version,
    syncSeq: r.syncSeq,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function validateMoney(raw: string): { value?: number; error?: string } {
  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return { error: 'Este campo es obligatorio.' };
  }

  if (!/^\d+(?:[.,]\d{1,2})?$/.test(trimmed)) {
    return { error: 'Ingresá un número válido con hasta 2 decimales.' };
  }

  const parsed = Number(trimmed.replace(',', '.'));
  if (!Number.isFinite(parsed)) {
    return { error: 'Ingresá un número válido.' };
  }

  if (parsed < 0) {
    return { error: 'No puede ser negativo.' };
  }

  return { value: parsed };
}

function emptyForm(): FormState {
  return {
    name: '',
    hourPriceArs: '',
    stayPriceArs: '',
    fractionPriceArs: '',
    mediaEstadiaPriceArs: '',
    autoFractionPrice: true,
    shortcutNumber: '',
  };
}

function fromRate(rate: RateDto): FormState {
  return {
    name: rate.name,
    hourPriceArs: toMoneyInputString(rate.hourPriceArs),
    stayPriceArs: toMoneyInputString(rate.stayPriceArs),
    fractionPriceArs: toMoneyInputString(rate.fractionPriceArs),
    mediaEstadiaPriceArs: toMoneyInputString(rate.mediaEstadiaPriceArs),
    autoFractionPrice: rate.autoFractionPrice,
    shortcutNumber:
      rate.shortcutNumber != null ? String(rate.shortcutNumber) : '',
  };
}

function generateUuidV7(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  const timestamp = BigInt(Date.now());
  bytes[0] = Number((timestamp >> 40n) & 0xffn);
  bytes[1] = Number((timestamp >> 32n) & 0xffn);
  bytes[2] = Number((timestamp >> 24n) & 0xffn);
  bytes[3] = Number((timestamp >> 16n) & 0xffn);
  bytes[4] = Number((timestamp >> 8n) & 0xffn);
  bytes[5] = Number(timestamp & 0xffn);

  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

import {
  hasPriceChange,
  nextSnapshotFromRate,
  openEntriesForRate,
  priceDiffRows,
} from './rateDiff';
import {
  RatePropagationDialog,
  type PriceDiffRow,
} from './RatePropagationDialog';

export function RatesPanel({
  accessToken,
  userId,
  tenantId,
  canManage,
}: Props) {
  const { showToast } = useToast();
  const { isOnline } = useNetwork();
  const { triggerSync, isSyncing } = useSync();
  const [saving, setSaving] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorMode, setEditorMode] = useState<EditorMode>('create');
  const [editingRate, setEditingRate] = useState<RateDto | null>(null);
  /**
   * La pregunta pendiente sobre los autos que están adentro.
   *
   * El guardado se corta acá y se retoma cuando el dueño contesta: no hay
   * forma de `await` un diálogo de React, así que se guarda lo necesario para
   * poder seguir.
   */
  const [propagation, setPropagation] = useState<{
    rate: RateDto;
    body: UpdateRateDto;
    openEntries: number;
    rows: PriceDiffRow[];
  } | null>(null);
  const [confirmAction, setConfirmAction] = useState<RateConfirmAction | null>(
    null,
  );
  const [form, setForm] = useState<FormState>(() => emptyForm());
  const [errors, setErrors] = useState<FormErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  // Local-first: rates come from IndexedDB, updated reactively via Dexie.
  // Soft-deleted rows are dropped by `pullRates`; filtering here too keeps a
  // stray tombstone from ever rendering.
  const localRates = useLiveQuery(
    () =>
      localDb.rates
        .where('tenantId')
        .equals(tenantId)
        .filter((r) => !r.deletedAt)
        .sortBy('name'),
    [tenantId],
  );

  const rates: RateDto[] = useMemo(
    () => (localRates ?? []).map(localToDisplay),
    [localRates],
  );

  const loading = localRates === undefined || isSyncing;

  useEffect(() => {
    if (!editorOpen) return;

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !saving) {
        closeEditor();
      }
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [editorOpen, saving]);

  function resetEditor(): void {
    setEditorMode('create');
    setEditingRate(null);
    setForm(emptyForm());
    setErrors({});
    setFormError(null);
  }

  function closeEditor(): void {
    if (saving) return;
    setEditorOpen(false);
    resetEditor();
  }

  function beginCreate(): void {
    if (!canManage) return;
    setEditorMode('create');
    setEditingRate(null);
    setErrors({});
    setFormError(null);
    const used = new Set(
      (localRates ?? [])
        .filter((r) => r.shortcutNumber != null)
        .map((r) => r.shortcutNumber!),
    );
    let next = 1;
    while (used.has(next)) next++;
    setForm({ ...emptyForm(), shortcutNumber: String(next) });
    setEditorOpen(true);
  }

  function beginEdit(rate: RateDto): void {
    if (!canManage) return;
    setEditorMode('edit');
    setEditingRate(rate);
    setForm(fromRate(rate));
    setErrors({});
    setFormError(null);
    setEditorOpen(true);
  }

  function computeValidation(): {
    errors: FormErrors;
    payload?: {
      name: string;
      hourPriceArs: number;
      stayPriceArs: number;
      fractionPriceArs: number;
      mediaEstadiaPriceArs: number;
      shortcutNumber: number;
    };
  } {
    const nextErrors: FormErrors = {};

    const name = form.name.trim();
    if (name.length === 0) {
      nextErrors.name = 'El nombre es obligatorio.';
    } else if (name.length > 120) {
      nextErrors.name = 'Máximo 120 caracteres.';
    }

    const hour = validateMoney(form.hourPriceArs);
    if (hour.error) nextErrors.hourPriceArs = hour.error;

    const stay = validateMoney(form.stayPriceArs);
    if (stay.error) nextErrors.stayPriceArs = stay.error;

    const fraction = validateMoney(form.fractionPriceArs);
    if (fraction.error) nextErrors.fractionPriceArs = fraction.error;

    const mediaEstadia = validateMoney(form.mediaEstadiaPriceArs);
    if (mediaEstadia.error) {
      nextErrors.mediaEstadiaPriceArs = mediaEstadia.error;
    } else if (
      !stay.error &&
      mediaEstadia.value !== undefined &&
      stay.value !== undefined &&
      mediaEstadia.value > stay.value
    ) {
      // Un tope de 12h por encima del de 24h haría que el precio BAJE al cruzar
      // las 12 horas. El motor lo acota igual (no puede confiar en snapshots
      // viejos), pero no hay razón para dejar cargar una tarifa así.
      nextErrors.mediaEstadiaPriceArs =
        'No puede superar el precio de la estadía.';
    }

    const shortcutRaw = form.shortcutNumber.trim();
    const shortcutN = parseInt(shortcutRaw, 10);
    let shortcutNumber = 0;
    if (shortcutRaw.length === 0) {
      nextErrors.shortcutNumber = 'El número de atajo es obligatorio.';
    } else if (
      !Number.isInteger(shortcutN) ||
      shortcutN < 1 ||
      String(shortcutN) !== shortcutRaw
    ) {
      nextErrors.shortcutNumber = 'Debe ser un entero positivo.';
    } else {
      const conflict = (localRates ?? []).find(
        (r) => r.shortcutNumber === shortcutN && r.id !== editingRate?.id,
      );
      if (conflict) {
        nextErrors.shortcutNumber = `El número ${shortcutN} ya está ocupado por "${conflict.name}".`;
      } else {
        shortcutNumber = shortcutN;
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      return { errors: nextErrors };
    }

    return {
      errors: nextErrors,
      payload: {
        name,
        hourPriceArs: hour.value ?? 0,
        stayPriceArs: stay.value ?? 0,
        fractionPriceArs: fraction.value ?? 0,
        mediaEstadiaPriceArs: mediaEstadia.value ?? 0,
        shortcutNumber,
      },
    };
  }

  function validateForm() {
    const result = computeValidation();
    setErrors(result.errors);
    const firstInvalid = FORM_FIELD_ORDER.find((field) => result.errors[field]);
    if (firstInvalid) {
      setFormError(FORM_ERROR_MESSAGE);
      // Después del render, para que el input ya muestre el estado inválido.
      window.setTimeout(() => {
        document.getElementById(FIELD_INPUT_ID[firstInvalid])?.focus();
      }, 0);
    } else {
      setFormError(null);
    }
    return result;
  }

  /** Valida un solo campo al salir de él, sin marcar los que todavía no tocó. */
  function validateField(field: keyof FormErrors): void {
    const { errors: all } = computeValidation();
    setErrors((prev) => ({ ...prev, [field]: all[field] }));
  }

  async function handleSubmit(
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (!canManage) return;

    const { payload } = validateForm();
    if (!payload) return;

    setSaving(true);

    try {
      if (editorMode === 'create') {
        const id = generateUuidV7();
        const now = new Date().toISOString();
        const body: CreateRateDto = {
          id,
          name: payload.name,
          hourPriceArs: payload.hourPriceArs,
          stayPriceArs: payload.stayPriceArs,
          fractionPriceArs: payload.fractionPriceArs,
          mediaEstadiaPriceArs: payload.mediaEstadiaPriceArs,
          autoFractionPrice: form.autoFractionPrice,
          shortcutNumber: payload.shortcutNumber,
        };

        if (isOnline) {
          const result = await createRate({
            tenantId,
            bearer: accessToken,
            body,
          });
          await localDb.rates.put(apiToLocal(result));
        } else {
          const localRate: LocalRate = {
            id,
            tenantId,
            name: payload.name,
            hourPriceArs: String(payload.hourPriceArs),
            stayPriceArs: String(payload.stayPriceArs),
            fractionPriceArs: String(payload.fractionPriceArs),
            mediaEstadiaPriceArs: String(payload.mediaEstadiaPriceArs),
            autoFractionPrice: form.autoFractionPrice,
            isActive: true,
            shortcutNumber: payload.shortcutNumber,
            version: 1,
            syncSeq: 0,
            createdAt: now,
            updatedAt: now,
          };
          await localDb.transaction(
            'rw',
            localDb.rates,
            localDb.pendingOps,
            async () => {
              await localDb.rates.put(localRate);
              await enqueuePendingOp({
                entityType: 'rate',
                operation: 'create',
                tenantId,
                entityId: id,
                payload: body,
                status: 'pending',
              });
            },
          );
        }

        showToast({
          message: isOnline ? 'Tarifa creada.' : 'Tarifa guardada localmente.',
          kind: 'success',
        });
      } else if (editingRate) {
        const body: UpdateRateDto = {};
        const currentHourPrice = toMoneyNumber(editingRate.hourPriceArs);
        const currentStayPrice = toMoneyNumber(editingRate.stayPriceArs);
        const currentFractionPrice = toMoneyNumber(
          editingRate.fractionPriceArs,
        );
        const currentMediaEstadiaPrice = toMoneyNumber(
          editingRate.mediaEstadiaPriceArs,
        );

        if (payload.name !== editingRate.name) body.name = payload.name;
        if (payload.hourPriceArs !== currentHourPrice)
          body.hourPriceArs = payload.hourPriceArs;
        if (payload.stayPriceArs !== currentStayPrice)
          body.stayPriceArs = payload.stayPriceArs;
        if (payload.fractionPriceArs !== currentFractionPrice)
          body.fractionPriceArs = payload.fractionPriceArs;
        if (payload.mediaEstadiaPriceArs !== currentMediaEstadiaPrice)
          body.mediaEstadiaPriceArs = payload.mediaEstadiaPriceArs;
        if (form.autoFractionPrice !== editingRate.autoFractionPrice)
          body.autoFractionPrice = form.autoFractionPrice;
        if (payload.shortcutNumber !== editingRate.shortcutNumber)
          body.shortcutNumber = payload.shortcutNumber;

        if (Object.keys(body).length === 0) {
          showToast({ message: 'No hay cambios para guardar.', kind: 'info' });
          setSaving(false);
          return;
        }

        // ¿Hay autos adentro a los que esto les cambiaría el precio?
        //
        // Se lee acá, en el submit, y no con un `useLiveQuery` en el panel:
        // `entries` no tiene índice por `leftAt`, así que una suscripción viva
        // escanearía todo el historial del estacionamiento en cada egreso.
        if (hasPriceChange(body)) {
          const abiertas = openEntriesForRate(
            await localDb.entries
              .where('tenantId')
              .equals(tenantId)
              .filter((entry) => !entry.deletedAt)
              .toArray(),
            editingRate.id,
          );

          if (abiertas.length > 0) {
            // La decisión la toma una persona. Se guarda lo necesario para
            // retomar el guardado cuando conteste, y se corta acá.
            setPropagation({
              rate: editingRate,
              body,
              openEntries: abiertas.length,
              rows: priceDiffRows(body, editingRate),
            });
            setSaving(false);
            return;
          }
        }

        await persistRateUpdate(editingRate, body, false);
      }

      setEditorOpen(false);
      resetEditor();
    } catch (error) {
      showToast({ message: translateApiError(error), kind: 'error' });
    } finally {
      setSaving(false);
    }
  }

  /**
   * Guarda la edición de una tarifa, con o sin propagación a los autos
   * adentro.
   *
   * Sale del handler de submit porque hay dos caminos que llegan acá: el
   * guardado directo (sin autos adentro, o sin cambios de precio) y la
   * respuesta del diálogo.
   */
  async function persistRateUpdate(
    rate: RateDto,
    body: UpdateRateDto,
    applyToOpenEntries: boolean,
  ): Promise<void> {
    const finalBody: UpdateRateDto = applyToOpenEntries
      ? { ...body, applyToOpenEntries: true }
      : body;

    if (isOnline) {
      const result = await updateRate({
        tenantId,
        rateId: rate.id,
        expectedVersion: rate.version,
        bearer: accessToken,
        body: finalBody,
      });
      await localDb.rates.put(apiToLocal(result));

      if (applyToOpenEntries) {
        // El servidor ya reescribió los snapshots, pero la copia local recién
        // se entera en el próximo pull. Se aplica también acá para que el
        // operador vea el precio nuevo al instante en la pantalla de cobro.
        await applySnapshotLocally(rate, finalBody);
      }
    } else {
      await localDb.transaction(
        'rw',
        localDb.rates,
        localDb.entries,
        localDb.pendingOps,
        async () => {
          if (applyToOpenEntries) {
            await applySnapshotLocally(rate, finalBody);
          }
          await localDb.rates.update(rate.id, {
            ...body,
            hourPriceArs:
              body.hourPriceArs !== undefined
                ? String(body.hourPriceArs)
                : undefined,
            stayPriceArs:
              body.stayPriceArs !== undefined
                ? String(body.stayPriceArs)
                : undefined,
            fractionPriceArs:
              body.fractionPriceArs !== undefined
                ? String(body.fractionPriceArs)
                : undefined,
            mediaEstadiaPriceArs:
              body.mediaEstadiaPriceArs !== undefined
                ? String(body.mediaEstadiaPriceArs)
                : undefined,
            shortcutNumber: finalBody.shortcutNumber,
            updatedAt: new Date().toISOString(),
          });
          await enqueuePendingOp({
            entityType: 'rate',
            operation: 'update',
            tenantId,
            entityId: rate.id,
            // La decisión viaja DENTRO del body que ya se encolaba: el
            // backend la aplica cuando la operación se pushea. No hace falta
            // una op por estadía, que multiplicaría la cola por la cantidad
            // de autos adentro y sería un 409 potencial en cada barrera.
            payload: { expectedVersion: rate.version, body: finalBody },
            status: 'pending',
          });
        },
      );
    }

    showToast({
      message: isOnline
        ? 'Tarifa actualizada.'
        : 'Cambios guardados localmente.',
      kind: 'success',
    });
  }

  /** Reescribe los cuatro precios del snapshot en las estadías abiertas. */
  async function applySnapshotLocally(
    rate: RateDto,
    body: UpdateRateDto,
  ): Promise<void> {
    const snapshot = nextSnapshotFromRate(rate, body);
    await localDb.entries
      .where('tenantId')
      .equals(tenantId)
      .filter(
        (entry) =>
          !entry.deletedAt && !entry.leftAt && entry.rateId === rate.id,
      )
      // No se tocan `version` ni `syncSeq`: son del servidor, y el próximo
      // pull trae la fila autoritativa.
      .modify({ ...snapshot, updatedAt: new Date().toISOString() });
  }

  async function handlePropagationAnswer(apply: boolean): Promise<void> {
    if (!propagation) return;
    setSaving(true);
    try {
      await persistRateUpdate(propagation.rate, propagation.body, apply);
      setPropagation(null);
      setEditorOpen(false);
      resetEditor();
    } catch (error) {
      showToast({ message: translateApiError(error), kind: 'error' });
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmRateAction(): Promise<void> {
    if (!canManage || !confirmAction) return;

    setSaving(true);
    try {
      if (confirmAction.kind === 'deactivate') {
        if (isOnline) {
          const result = await updateRate({
            tenantId,
            rateId: confirmAction.rate.id,
            expectedVersion: confirmAction.rate.version,
            bearer: accessToken,
            body: { isActive: false },
          });
          await localDb.rates.put(apiToLocal(result));
        } else {
          await localDb.transaction(
            'rw',
            localDb.rates,
            localDb.pendingOps,
            async () => {
              await localDb.rates.update(confirmAction.rate.id, {
                isActive: false,
                updatedAt: new Date().toISOString(),
              });
              await enqueuePendingOp({
                entityType: 'rate',
                operation: 'update',
                tenantId,
                entityId: confirmAction.rate.id,
                payload: {
                  expectedVersion: confirmAction.rate.version,
                  body: { isActive: false },
                },
                status: 'pending',
              });
            },
          );
        }
        showToast({
          message: isOnline ? 'Tarifa desactivada.' : 'Desactivada localmente.',
          kind: 'success',
        });
      } else if (confirmAction.kind === 'activate') {
        if (isOnline) {
          const result = await updateRate({
            tenantId,
            rateId: confirmAction.rate.id,
            expectedVersion: confirmAction.rate.version,
            bearer: accessToken,
            body: { isActive: true },
          });
          await localDb.rates.put(apiToLocal(result));
        } else {
          await localDb.transaction(
            'rw',
            localDb.rates,
            localDb.pendingOps,
            async () => {
              await localDb.rates.update(confirmAction.rate.id, {
                isActive: true,
                updatedAt: new Date().toISOString(),
              });
              await enqueuePendingOp({
                entityType: 'rate',
                operation: 'update',
                tenantId,
                entityId: confirmAction.rate.id,
                payload: {
                  expectedVersion: confirmAction.rate.version,
                  body: { isActive: true },
                },
                status: 'pending',
              });
            },
          );
        }
        showToast({
          message: isOnline ? 'Tarifa reactivada.' : 'Reactivada localmente.',
          kind: 'success',
        });
      } else {
        if (isOnline) {
          await deleteRateApi({
            tenantId,
            rateId: confirmAction.rate.id,
            expectedVersion: confirmAction.rate.version,
            bearer: accessToken,
          });
        } else {
          await enqueuePendingOp({
            entityType: 'rate',
            operation: 'delete',
            tenantId,
            entityId: confirmAction.rate.id,
            payload: { expectedVersion: confirmAction.rate.version },
            status: 'pending',
          });
        }
        await localDb.rates.delete(confirmAction.rate.id);
        showToast({
          message: isOnline ? 'Tarifa eliminada.' : 'Eliminada localmente.',
          kind: 'success',
        });
      }

      setConfirmAction(null);
    } catch (error) {
      showToast({ message: translateApiError(error), kind: 'error' });
    } finally {
      setSaving(false);
    }
  }

  const confirmDialogCopy = confirmAction
    ? confirmAction.kind === 'activate'
      ? {
          title: `Reactivar "${confirmAction.rate.name}"`,
          message: 'La tarifa volverá a estar disponible para operar.',
          confirmLabel: 'Reactivar',
          variant: 'warning' as const,
        }
      : confirmAction.kind === 'deactivate'
        ? {
            title: `Desactivar "${confirmAction.rate.name}"`,
            message:
              'La tarifa quedará oculta de la operación activa. Podés volver a activarla desde la tabla.',
            confirmLabel: 'Desactivar',
            variant: 'warning' as const,
          }
        : {
            title: `Eliminar "${confirmAction.rate.name}"`,
            message:
              'Esta acción es permanente e irreversible. La tarifa será eliminada definitivamente.',
            confirmLabel: 'Eliminar',
            variant: 'danger' as const,
          }
    : null;

  const columns = useMemo<ColumnDef<RateDto, unknown>[]>(() => {
    const baseColumns: ColumnDef<RateDto, unknown>[] = [
      {
        accessorKey: 'shortcutNumber',
        header: '#',
        size: 56,
        cell: ({ row }) =>
          row.original.shortcutNumber != null ? (
            <span className="rate-shortcut-badge">
              {row.original.shortcutNumber}
            </span>
          ) : (
            <span className="muted">—</span>
          ),
      },
      {
        accessorKey: 'name',
        header: 'Nombre',
        size: 220,
        cell: ({ row }) => <strong>{row.original.name}</strong>,
      },
      // Los precios van de menor a mayor tramo cubierto: 5 min, 1 h, 12 h, 24 h.
      // Es el orden en el que muerden los topes al cobrar.
      {
        accessorKey: 'fractionPriceArs',
        header: 'Fracción',
        size: 140,
        cell: ({ row }) => formatArs(row.original.fractionPriceArs),
      },
      {
        accessorKey: 'hourPriceArs',
        header: 'Hora',
        size: 130,
        cell: ({ row }) => formatArs(row.original.hourPriceArs),
      },
      {
        accessorKey: 'mediaEstadiaPriceArs',
        header: 'Media estadía',
        size: 150,
        cell: ({ row }) => formatArs(row.original.mediaEstadiaPriceArs),
      },
      {
        accessorKey: 'stayPriceArs',
        header: 'Estadía',
        size: 140,
        cell: ({ row }) => formatArs(row.original.stayPriceArs),
      },
      {
        id: 'status',
        header: 'Estado',
        accessorFn: (rate) => rateStatus(rate),
        size: 120,
        cell: ({ row }) => {
          const inactive = rateStatus(row.original) === 'Inactiva';
          return (
            <span
              className={`status-badge ${inactive ? 'status-muted' : 'status-ok'}`}
            >
              {inactive ? 'Inactiva' : 'Activa'}
            </span>
          );
        },
      },
      {
        accessorKey: 'updatedAt',
        header: 'Actualizada',
        size: 170,
        sortingFn: dateTimeSorting((row) => row.updatedAt),
        cell: ({ row }) => formatArgentinaDateTime(row.original.updatedAt),
      },
    ];

    if (!canManage) return baseColumns;

    return [
      ...baseColumns,
      {
        id: 'actions',
        header: 'Acciones',
        enableHiding: false,
        enableSorting: false,
        size: 220,
        cell: ({ row }) => {
          const rate = row.original;
          const inactive = rateStatus(rate) === 'Inactiva';
          return (
            <div className="dt-row-actions">
              <button
                type="button"
                className="table-icon-action"
                onClick={() => beginEdit(rate)}
                disabled={saving}
                title="Editar tarifa"
                aria-label={`Editar ${rate.name}`}
              >
                <Pencil size={16} />
              </button>
              <button
                type="button"
                className={`table-icon-action ${inactive ? 'warning' : 'active'}`}
                onClick={() =>
                  setConfirmAction({
                    kind: inactive ? 'activate' : 'deactivate',
                    rate,
                  })
                }
                disabled={saving}
                title={inactive ? 'Reactivar tarifa' : 'Desactivar tarifa'}
                aria-label={
                  inactive
                    ? `Reactivar ${rate.name}`
                    : `Desactivar ${rate.name}`
                }
              >
                <Power size={16} />
              </button>
              <button
                type="button"
                className="table-icon-action danger"
                onClick={() => setConfirmAction({ kind: 'delete', rate })}
                disabled={saving}
                title="Eliminar tarifa"
                aria-label={`Eliminar ${rate.name}`}
              >
                <Trash2 size={16} />
              </button>
            </div>
          );
        },
      },
    ];
  }, [canManage, saving]);

  return (
    <section className="rates-panel">
      <div className="rates-layout readonly">
        <div className="rates-table-card data-table-host">
          <DataTable
            data={rates}
            columns={columns}
            title="Tarifas configuradas"
            subtitle="Filtrá, ordená y guardá vistas para operar más rápido."
            isLoading={loading}
            emptyMessage={
              canManage
                ? 'Creá la primera tarifa para empezar a operar con precios desde la app.'
                : 'Todavía no hay tarifas configuradas para este estacionamiento.'
            }
            searchPlaceholder="Buscar tarifa por nombre..."
            searchableKeys={['name']}
            filterableColumns={['status']}
            filterOptionsByColumn={{ status: STATUS_FILTER_OPTIONS }}
            getRowId={(rate) => rate.id}
            initialPageSize={10}
            templateScope={{ userId, tenantId, tableKey: 'rates' }}
            onRefresh={() => {
              if (isOnline) void triggerSync();
            }}
            refreshDisabled={loading || saving || !isOnline}
            headerAction={
              !canManage ? (
                <span className="status-badge status-muted">Solo lectura</span>
              ) : (
                <button
                  type="button"
                  className="primary-button compact rates-new-button"
                  onClick={beginCreate}
                  disabled={saving}
                >
                  <Plus size={17} />
                  Nueva tarifa
                </button>
              )
            }
          />
        </div>
      </div>

      {editorOpen ? (
        <div
          className="rate-dialog-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeEditor();
          }}
        >
          <section
            className="rate-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="rate-dialog-title"
          >
            <header className="rate-dialog-header">
              <div>
                <p className="rate-dialog-kicker">Tarifas</p>
                <h3 id="rate-dialog-title">
                  {editorMode === 'create' ? 'Nueva tarifa' : 'Editar tarifa'}
                </h3>
                <p className="muted">
                  {editorMode === 'create'
                    ? 'Creá una tarifa nueva para el estacionamiento activo.'
                    : 'Esta edición usa control de versión para evitar pisar cambios concurrentes.'}
                </p>
              </div>
              <button
                type="button"
                className="rate-dialog-close"
                onClick={closeEditor}
                disabled={saving}
                aria-label="Cerrar editor de tarifa"
              >
                <X size={18} />
              </button>
            </header>

            <form
              className="auth-form rate-dialog-form"
              noValidate
              onSubmit={(event) => {
                void handleSubmit(event);
              }}
            >
              {formError ? (
                <p className="field-error" role="alert">
                  {formError}
                </p>
              ) : null}
              <div className="rate-dialog-grid">
                <div className="form-field">
                  <label className="form-label" htmlFor="rate-shortcut">
                    Nº atajo
                    <span aria-hidden="true" className="required-mark">
                      {' '}
                      *
                    </span>
                  </label>
                  <input
                    id="rate-shortcut"
                    aria-invalid={errors.shortcutNumber ? true : undefined}
                    onBlur={() => validateField('shortcutNumber')}
                    type="text"
                    inputMode="numeric"
                    placeholder="ej. 1"
                    value={form.shortcutNumber}
                    onChange={(event) => {
                      setForm((prev) => ({
                        ...prev,
                        shortcutNumber: event.target.value,
                      }));
                    }}
                    className={
                      errors.shortcutNumber ? 'input-error' : undefined
                    }
                    autoFocus
                  />
                  {errors.shortcutNumber ? (
                    <p className="field-error">{errors.shortcutNumber}</p>
                  ) : null}
                </div>

                <div className="form-field" style={{ gridColumn: 'span 2' }}>
                  <label className="form-label" htmlFor="rate-name">
                    Nombre
                    <span aria-hidden="true" className="required-mark">
                      {' '}
                      *
                    </span>
                  </label>
                  <input
                    id="rate-name"
                    aria-invalid={errors.name ? true : undefined}
                    onBlur={() => validateField('name')}
                    type="text"
                    placeholder="ej. DIA AUTO"
                    value={form.name}
                    onChange={(event) => {
                      setForm((prev) => ({
                        ...prev,
                        name: event.target.value,
                      }));
                    }}
                    className={errors.name ? 'input-error' : undefined}
                  />
                  {errors.name ? (
                    <p className="field-error">{errors.name}</p>
                  ) : null}
                </div>
              </div>

              <div className="rate-dialog-grid rate-dialog-grid--prices">
                <div className="form-field">
                  <label className="form-label" htmlFor="rate-hour-price">
                    Precio hora
                    <span aria-hidden="true" className="required-mark">
                      {' '}
                      *
                    </span>
                  </label>
                  <input
                    id="rate-hour-price"
                    aria-invalid={errors.hourPriceArs ? true : undefined}
                    onBlur={() => validateField('hourPriceArs')}
                    type="text"
                    inputMode="decimal"
                    placeholder="0,00"
                    value={form.hourPriceArs}
                    onChange={(event) => {
                      const hourPriceArs = event.target.value;
                      setForm((prev) => ({
                        ...prev,
                        hourPriceArs,
                        // Con el autocálculo tildado la fracción sigue a la hora
                        // en vivo: el operador ve el número cambiar mientras
                        // tipea, en vez de enterarse recién al guardar.
                        fractionPriceArs: prev.autoFractionPrice
                          ? derivedFractionPrice(hourPriceArs)
                          : prev.fractionPriceArs,
                      }));
                    }}
                    className={errors.hourPriceArs ? 'input-error' : undefined}
                  />
                  {errors.hourPriceArs ? (
                    <p className="field-error">{errors.hourPriceArs}</p>
                  ) : null}
                </div>

                <div className="form-field">
                  <label className="form-label" htmlFor="rate-fraction-price">
                    Precio fracción (5 min)
                    <span aria-hidden="true" className="required-mark">
                      {' '}
                      *
                    </span>
                  </label>
                  <input
                    id="rate-fraction-price"
                    aria-invalid={errors.fractionPriceArs ? true : undefined}
                    onBlur={() => validateField('fractionPriceArs')}
                    type="text"
                    inputMode="decimal"
                    placeholder="0,00"
                    value={form.fractionPriceArs}
                    disabled={form.autoFractionPrice}
                    onChange={(event) => {
                      setForm((prev) => ({
                        ...prev,
                        fractionPriceArs: event.target.value,
                      }));
                    }}
                    className={
                      errors.fractionPriceArs ? 'input-error' : undefined
                    }
                  />
                  {errors.fractionPriceArs ? (
                    <p className="field-error">{errors.fractionPriceArs}</p>
                  ) : null}
                </div>

                <div className="form-field">
                  <label
                    className="form-label"
                    htmlFor="rate-media-estadia-price"
                  >
                    Precio media estadía (12 h)
                    <span aria-hidden="true" className="required-mark">
                      {' '}
                      *
                    </span>
                  </label>
                  <input
                    id="rate-media-estadia-price"
                    aria-invalid={
                      errors.mediaEstadiaPriceArs ? true : undefined
                    }
                    onBlur={() => validateField('mediaEstadiaPriceArs')}
                    type="text"
                    inputMode="decimal"
                    placeholder="0,00"
                    value={form.mediaEstadiaPriceArs}
                    onChange={(event) => {
                      setForm((prev) => ({
                        ...prev,
                        mediaEstadiaPriceArs: event.target.value,
                      }));
                    }}
                    className={
                      errors.mediaEstadiaPriceArs ? 'input-error' : undefined
                    }
                  />
                  {errors.mediaEstadiaPriceArs ? (
                    <p className="field-error">{errors.mediaEstadiaPriceArs}</p>
                  ) : null}
                </div>

                <div className="form-field">
                  <label className="form-label" htmlFor="rate-stay-price">
                    Precio estadía (24 h)
                    <span aria-hidden="true" className="required-mark">
                      {' '}
                      *
                    </span>
                  </label>
                  <input
                    id="rate-stay-price"
                    aria-invalid={errors.stayPriceArs ? true : undefined}
                    onBlur={() => validateField('stayPriceArs')}
                    type="text"
                    inputMode="decimal"
                    placeholder="0,00"
                    value={form.stayPriceArs}
                    onChange={(event) => {
                      setForm((prev) => ({
                        ...prev,
                        stayPriceArs: event.target.value,
                      }));
                    }}
                    className={errors.stayPriceArs ? 'input-error' : undefined}
                  />
                  {errors.stayPriceArs ? (
                    <p className="field-error">{errors.stayPriceArs}</p>
                  ) : null}
                </div>
              </div>

              <label className="rate-dialog-checkbox">
                <input
                  type="checkbox"
                  checked={form.autoFractionPrice}
                  onChange={(event) => {
                    const autoFractionPrice = event.target.checked;
                    setForm((prev) => ({
                      ...prev,
                      autoFractionPrice,
                      fractionPriceArs: autoFractionPrice
                        ? derivedFractionPrice(prev.hourPriceArs)
                        : prev.fractionPriceArs,
                    }));
                  }}
                />
                <span>
                  Autocalcular la fracción legal (hora ÷ 12)
                  <span className="rate-dialog-checkbox-hint">
                    La fracción de 5 minutos no puede costar más que un doceavo
                    de la hora.
                  </span>
                </span>
              </label>

              <p className="form-helper">
                {editorMode === 'create'
                  ? 'Las tarifas nuevas se crean activas. Podés activarlas o desactivarlas desde la tabla.'
                  : 'Para cambiar el estado de la tarifa usá el botón de activar/desactivar en la tabla.'}
              </p>

              <div className="rate-dialog-actions">
                <button
                  type="button"
                  className="ghost-button"
                  onClick={closeEditor}
                  disabled={saving}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="primary-button compact"
                  disabled={saving}
                >
                  {saving
                    ? 'Guardando...'
                    : editorMode === 'create'
                      ? 'Crear tarifa'
                      : 'Guardar cambios'}
                </button>
              </div>
            </form>
          </section>
        </div>
      ) : null}

      {propagation ? (
        <RatePropagationDialog
          rateName={propagation.rate.name}
          openEntries={propagation.openEntries}
          rows={propagation.rows}
          isOffline={!isOnline}
          isPending={saving}
          // Cancelar NO guarda nada: el editor queda abierto con los cambios
          // sin aplicar, para que el dueño pueda revisarlos.
          onCancel={() => setPropagation(null)}
          onKeepSnapshot={() => void handlePropagationAnswer(false)}
          onApply={() => void handlePropagationAnswer(true)}
        />
      ) : null}

      {confirmDialogCopy ? (
        <ConfirmDialog
          open={confirmAction !== null}
          title={confirmDialogCopy.title}
          message={
            confirmDialogCopy.message +
            (confirmAction?.kind !== 'activate'
              ? ` Si esta tarifa se usa para reservas, se pausarán las categorías asociadas${isOnline ? '' : ' cuando se sincronice'}. Las reservas existentes conservarán sus precios.`
              : '')
          }
          confirmLabel={confirmDialogCopy.confirmLabel}
          variant={confirmDialogCopy.variant}
          isPending={saving}
          onCancel={() => {
            if (!saving) setConfirmAction(null);
          }}
          onConfirm={handleConfirmRateAction}
        />
      ) : null}
    </section>
  );
}
