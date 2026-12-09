import { classifyPushFailure } from './retryPolicy';
import { SyncError, type SyncFailure } from './SyncError';
import {
  pullTemplateScope,
  pushTemplateOp,
  hasEarlierTemplateOp,
} from '../../features/table-view-template/repository';
import type { Table } from 'dexie';
import { splitTombstones } from './tombstones';
import {
  decidePrune,
  reconcileStateKey,
  shouldReconcile,
  RECONCILE_INTERVAL_MS,
} from './reconcile';
import {
  type LocalCashSession,
  type LocalEntry,
  type LocalLprDetectionEvent,
  type LocalPaymentMethod,
  type LocalPaymentTransaction,
  type LocalRate,
  type LocalVehicle,
  type LocalVehicleType,
  type LocalLprIgnoredPlate,
  type LocalClient,
  type LocalPlateProfile,
  type PendingOp,
  localDb,
} from '../db/localDb';
import {
  createEntry,
  closeEntry,
  correctEntry,
  listEntryIds,
  pullEntryChanges,
  type EntryDto,
} from '../api/entries';
import {
  createRate,
  deactivateRate,
  listRates,
  pullRateChanges,
  updateRate,
  type RateDto,
} from '../api/rates';
import {
  pullVehicleChanges,
  createTenantVehicle,
  updateTenantVehicle,
  deleteTenantVehicle,
  type VehicleDto,
} from '../api/vehicles';
import { listVehicleCategories } from '../api/vehicle-categories';
import {
  createVehicleType,
  deleteVehicleType,
  listVehicleTypes,
  pullVehicleTypeChanges,
  updateVehicleType,
  type VehicleTypeDto,
} from '../api/vehicle-types';
import {
  createPaymentMethod,
  deletePaymentMethod,
  listPaymentMethods,
  togglePaymentMethod,
  pullPaymentMethodChanges,
  type PaymentMethodDto,
} from '../api/payment-methods';
import {
  createCashSession,
  pullCashSessionChanges,
  updateCashSession,
  type CashSessionDto,
} from '../api/cash-sessions';
import {
  pullPaymentTransactionChanges,
  type PaymentTransactionDto,
} from '../api/payment-transactions';
import {
  pullLprDetectionEventChanges,
  updateLprDetectionEvent,
  upsertLprDetectionEvent,
  uploadLprDetectionEventImage,
  type LprDetectionEventDto,
} from '../api/lpr-events';
import { pullInvoiceChanges } from '../api/arca';
import {
  createLprIgnoredPlate,
  updateLprIgnoredPlate,
  deleteLprIgnoredPlate,
  listLprIgnoredPlates,
  pullLprIgnoredPlateChanges,
} from '../api/lpr-ignored-plates';
import {
  createClient,
  updateClient,
  deleteClient,
  listClients,
  pullClientChanges,
} from '../api/clients';
import { ApiError } from '../api/client';
import {
  pullPlateProfileChanges,
  writePlateProfile,
} from '../api/plate-profiles';
import { profileToLocal } from '../../features/clients/plateProfiles';
import {
  CAMERA_BASE_URL,
  LPR_CLOUD_IMAGE_MAX_WIDTH,
  LPR_CLOUD_IMAGE_QUALITY,
} from '../camera/constants';

/**
 * Ingresos por página del feed (el backend acepta hasta 500) y tope de páginas
 * por pull. Antes se pedía UNA página de 200 por pull: tras un corte largo, o
 * con el cursor reseteado por un upgrade (v14, v18), ponerse al día llevaba
 * una vuelta del pull de fondo (90 s) cada 200 ingresos.
 */
const ENTRY_PAGE_SIZE = 500;
const ENTRY_MAX_PAGES = 20;

// A new PC must catch up all financial history in one sync, not 200 payments
// per manual click. The guard fails explicitly so an incomplete pull is not a success.
const CASH_HISTORY_PAGE_SIZE = 500;
const CASH_HISTORY_MAX_PAGES = 1000;

/** Facturas por página del feed; se pagina hasta alcanzar el `maxSeq`. */
const INVOICE_PAGE_SIZE = 500;
/** Tope de páginas por sync: lo que falte entra en la próxima vuelta. */
const INVOICE_MAX_PAGES = 20;
const LPR_EVENT_PAGE_SIZE = 500;
const LPR_EVENT_MAX_PAGES = 20;

function rateToLocal(r: RateDto): LocalRate {
  return {
    id: r.id,
    tenantId: r.tenantId,
    name: r.name,
    hourPriceArs: String(r.hourPriceArs),
    stayPriceArs: String(r.stayPriceArs),
    fractionPriceArs: String(r.fractionPriceArs),
    mediaEstadiaPriceArs: String(r.mediaEstadiaPriceArs ?? 0),
    autoFractionPrice: r.autoFractionPrice ?? false,
    isActive: r.isActive,
    shortcutNumber: r.shortcutNumber ?? undefined,
    version: r.version,
    syncSeq: r.syncSeq,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    deletedAt: r.deletedAt ?? undefined,
  };
}

export function entryToLocal(e: EntryDto): LocalEntry {
  return {
    id: e.id,
    tenantId: e.tenantId,
    plate: e.plate,
    color: e.color ?? undefined,
    cochera: e.cochera ?? undefined,
    notes: e.notes ?? undefined,
    enteredAt: e.enteredAt,
    leftAt: e.leftAt ?? undefined,
    amountPaid: e.amountPaid != null ? String(e.amountPaid) : undefined,
    vehicleBrand: e.vehicleBrand ?? undefined,
    vehicleModel: e.vehicleModel ?? undefined,
    rateId: e.rateId ?? undefined,
    rateSnapshotName: e.rateSnapshotName ?? undefined,
    rateSnapshotHourPriceArs:
      e.rateSnapshotHourPriceArs !== null
        ? String(e.rateSnapshotHourPriceArs)
        : undefined,
    rateSnapshotStayPriceArs:
      e.rateSnapshotStayPriceArs !== null
        ? String(e.rateSnapshotStayPriceArs)
        : undefined,
    rateSnapshotFractionPriceArs:
      e.rateSnapshotFractionPriceArs !== null
        ? String(e.rateSnapshotFractionPriceArs)
        : undefined,
    rateSnapshotMediaEstadiaPriceArs:
      e.rateSnapshotMediaEstadiaPriceArs != null
        ? String(e.rateSnapshotMediaEstadiaPriceArs)
        : undefined,
    cashSessionId: e.cashSessionId ?? undefined,
    ticketNumber: e.ticketNumber ?? undefined,
    manuallyInvoiced: e.manuallyInvoiced,
    manualInvoiceNumber: e.manualInvoiceNumber ?? undefined,
    manualInvoiceType: e.manualInvoiceType ?? undefined,
    manualInvoicePointOfSale: e.manualInvoicePointOfSale ?? undefined,
    manualInvoiceArcaAccountId: e.manualInvoiceArcaAccountId ?? undefined,
    manualInvoiceIssuerCuit: e.manualInvoiceIssuerCuit ?? undefined,
    manualInvoiceIssuerName: e.manualInvoiceIssuerName ?? undefined,
    vehicleTypeId: e.vehicleTypeId ?? undefined,
    vehicleCategory: e.vehicleCategory ?? undefined,
    vehicleType: e.vehicleType ?? undefined,
    // Un backend anterior a la fase 6 no los manda: quedan sin reserva.
    reservationId: e.reservationId ?? undefined,
    prepaidAmountArs:
      e.prepaidAmountArs != null ? String(e.prepaidAmountArs) : undefined,
    version: e.version,
    syncSeq: e.syncSeq,
    updatedAt: e.updatedAt,
    deletedAt: e.deletedAt ?? undefined,
  };
}

export function cashSessionToLocal(s: CashSessionDto): LocalCashSession {
  return {
    id: s.id,
    tenantId: s.tenantId,
    openedAt: s.openedAt,
    closedAt: s.closedAt ?? undefined,
    openingCash: s.openingCash,
    leavingCash: s.leavingCash ?? undefined,
    notes: s.notes ?? undefined,
    version: s.version,
    syncSeq: s.syncSeq,
    updatedAt: s.updatedAt,
  };
}

export function paymentTransactionToLocal(
  t: PaymentTransactionDto,
): LocalPaymentTransaction {
  return {
    id: t.id,
    tenantId: t.tenantId,
    entryId: t.entryId,
    cashSessionId: t.cashSessionId ?? undefined,
    paymentMethodId: t.paymentMethodId ?? undefined,
    paymentMethodName: t.paymentMethodName,
    // El campo del que depende el arqueo. El servidor lo manda siempre (la
    // columna es NOT NULL), pero se deja pasar el `undefined` en vez de
    // inventar un default: una fila sin tipo cae en el fallback por nombre de
    // `isCashMethod`, que es conservador. Poner 'other' acá haría desaparecer
    // plata en silencio.
    paymentMethodType: t.paymentMethodType,
    amount: t.amount,
    version: t.version,
    syncSeq: t.syncSeq,
    updatedAt: t.updatedAt,
    deletedAt: t.deletedAt ?? undefined,
  };
}

export function vehicleToLocal(v: VehicleDto): LocalVehicle {
  return {
    id: v.id,
    brand: v.brand,
    model: v.model,
    typeId: v.typeId,
    tenantId: v.tenantId,
    deletedAt: v.deletedAt ?? undefined,
    version: v.version,
    syncSeq: v.syncSeq,
    updatedAt: v.updatedAt,
    createdAt: v.createdAt,
  };
}

export function vehicleTypeToLocal(t: VehicleTypeDto): LocalVehicleType {
  return {
    id: t.id,
    tenantId: t.tenantId,
    name: t.name,
    accepted: t.accepted,
    category: t.category,
    deletedAt: t.deletedAt ?? undefined,
    version: t.version,
    syncSeq: t.syncSeq,
    updatedAt: t.updatedAt,
    createdAt: t.createdAt,
  };
}

function paymentMethodToLocal(pm: PaymentMethodDto): LocalPaymentMethod {
  return {
    id: pm.id,
    tenantId: '', // filled in by pullPaymentMethods via the context
    // Lo que el cobro snapshotea en cada transacción para que el arqueo no
    // tenga que deducir el efectivo del nombre.
    type: pm.type,
    name: pm.name,
    enabled: pm.enabled,
    isDefault: pm.isDefault,
    isSystem: pm.isSystem,
    invoiceMode: pm.invoiceMode,
    syncSeq: pm.syncSeq,
    version: pm.version,
    updatedAt: pm.updatedAt,
    createdAt: pm.createdAt,
  };
}

/**
 * Si este fallo de subida no tiene sentido reintentar.
 *
 * Un 4xx significa que el servidor rechazó ESTE payload: el próximo ciclo de
 * sync le va a mandar exactamente lo mismo. Como la fila queda sin
 * `imageStoragePath`, volvería a elegirse como candidata para siempre.
 *
 * El 429 queda afuera a propósito: es «ahora no», no «esto nunca va a andar».
 */
function isPermanentUploadFailure(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429
  );
}

function lprDetectionEventToLocal(
  event: LprDetectionEventDto,
  existing?: LocalLprDetectionEvent,
): LocalLprDetectionEvent {
  return {
    id: event.id,
    tenantId: event.tenantId,
    cameraId: event.cameraId,
    location: event.location,
    firstSeenAt: event.firstSeenAt,
    lastSeenAt: event.lastSeenAt,
    rawText: event.rawText ?? existing?.rawText,
    normalizedText: event.normalizedText ?? existing?.normalizedText,
    displayPlate: event.displayPlate ?? existing?.displayPlate,
    confidence: event.confidence,
    formatValid: event.formatValid,
    formatType: event.formatType,
    qualityStatus: event.qualityStatus,
    status: event.status,
    entryId: event.entryId ?? undefined,
    reviewedAt: event.reviewedAt ?? undefined,
    // Server-authoritative fields: an explicit `null` (e.g. the retention job
    // purged the image) must clear the local copy, not fall back to the
    // stale cached value like the other optional fields above do.
    imageStoragePath: event.imageStoragePath ?? undefined,
    imageUrl: event.imageUrl ?? undefined,
    imageDeletedAt: event.imageDeletedAt ?? undefined,
    bestCaptureId: event.bestCaptureId ?? existing?.bestCaptureId,
    candidates:
      event.candidates.length > 0
        ? event.candidates
        : (existing?.candidates ?? []),
    // Cae al valor local, NO es server-authoritative como los campos de
    // imagen de arriba: el bbox lo conoce primero el equipo que capturó, y la
    // subida de la imagen ocurre después del upsert. Ningún job del servidor
    // lo limpia, así que un `null` acá sólo puede ser «todavía no llegó».
    plateBbox: event.plateBbox ?? existing?.plateBbox,
    version: event.version,
    syncSeq: event.syncSeq,
    createdAt: event.createdAt,
    updatedAt: event.updatedAt,
  };
}

class SyncService {
  private tenantId = '';
  private accessToken = '';
  private templateUserId = '';
  /** Ver `recoverStalledOps`: el rescate de huérfanas depende de esto. */
  private pushInFlight = false;
  private pushTask: Promise<void> | null = null;

  setCredentials(tenantId: string, accessToken: string, userId = ''): void {
    this.tenantId = tenantId;
    this.accessToken = accessToken;
    this.templateUserId = userId;
  }

  async pullTableTemplates(): Promise<void> {
    const { templateUserId: userId, tenantId, accessToken } = this;
    if (!userId || !tenantId || !accessToken) return;
    const scopes = await localDb.tableTemplateScopes
      .where('[userId+tenantId]')
      .equals([userId, tenantId])
      .toArray();
    for (const scope of scopes) await pullTemplateScope(scope, accessToken);
  }

  async pullRates(): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;

    const stateKey = `rates:${this.tenantId}`;
    const state = await localDb.syncState.get(stateKey);
    const afterSeq = state?.lastSeq ?? 0;

    const response = await pullRateChanges({
      tenantId: this.tenantId,
      bearer: this.accessToken,
      query: { afterSeq },
    });

    if (response.items.length > 0) {
      // A rate with `deletedAt` set is a tombstone: the backend soft-deleted it
      // and this is the only signal we get that it must go. Same split as
      // pullVehicles — without it a deleted rate would linger locally
      // forever, still showing up and still chargeable.
      const { active, deleted } = splitTombstones(response.items);
      // Mismo filtro que `pullEntries` (ver `dropLocallyDirty`, que documenta
      // también la contracara del cursor): una tarifa con una op encolada tiene
      // un precio que el servidor todavía no vio. Pisarla revierte el ajuste y
      // el operador sigue cobrando la tarifa vieja sin enterarse.
      //
      // El tombstone NO se filtra, y va para los tres catálogos: una baja es
      // una afirmación del servidor, no una foto vieja, y dejar viva una fila
      // que allá no existe es peor — una tarifa borrada se sigue pudiendo
      // cobrar. La op local que quede colgando muere en 404/409, que es
      // justamente lo que tiene que ver una persona.
      const incoming = await this.dropLocallyDirty(
        'rate',
        active.map(rateToLocal),
      );

      await localDb.transaction(
        'rw',
        localDb.rates,
        localDb.syncState,
        async () => {
          if (incoming.length > 0) {
            await localDb.rates.bulkPut(incoming);
          }
          if (deleted.length > 0) {
            await localDb.rates.bulkDelete(deleted.map((r) => r.id));
          }
          await localDb.syncState.put({
            key: stateKey,
            lastSeq: response.maxSeq,
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
    } else {
      await localDb.syncState.put({
        key: stateKey,
        lastSeq: afterSeq,
        lastSyncAt: new Date().toISOString(),
      });
    }
  }

  async pullEntries(): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;

    const stateKey = `entries:${this.tenantId}`;
    const state = await localDb.syncState.get(stateKey);
    let afterSeq = state?.lastSeq ?? 0;

    for (let page = 0; page < ENTRY_MAX_PAGES; page++) {
      const response = await pullEntryChanges({
        tenantId: this.tenantId,
        bearer: this.accessToken,
        query: { afterSeq, limit: ENTRY_PAGE_SIZE },
      });

      if (response.items.length === 0) {
        await localDb.syncState.put({
          key: stateKey,
          lastSeq: afterSeq,
          lastSyncAt: new Date().toISOString(),
        });
        return;
      }

      // Mismo resguardo que `pullCashSessions`, y acá es todavía más caro: una
      // entry con una op encolada tiene cambios que el servidor NO vio, así que
      // lo que llega en el feed es una foto vieja. Pisarla le borra al operador
      // el cierre de estadía que ya cobró, y el auto vuelve a figurar adentro.
      const mapped = response.items.map(entryToLocal);
      const incoming = [
        ...(await this.dropLocallyDirty(
          'entry',
          mapped.filter((entry) => !entry.deletedAt),
        )),
        ...mapped.filter((entry) => entry.deletedAt),
      ];

      await localDb.transaction(
        'rw',
        localDb.entries,
        localDb.syncState,
        async () => {
          // El cursor avanza igual: lo que salteamos tiene un cambio local
          // pendiente, y cuando ese push salga `drainPendingOps` escribe la
          // fila que devuelve el servidor.
          const existing = await localDb.entries.bulkGet(
            incoming.map((entry) => entry.id),
          );
          await localDb.entries.bulkPut(
            incoming.filter(
              (entry, index) =>
                !existing[index] || entry.syncSeq > existing[index].syncSeq,
            ),
          );
          const currentState = await localDb.syncState.get(stateKey);
          await localDb.syncState.put({
            key: stateKey,
            lastSeq: Math.max(currentState?.lastSeq ?? 0, response.maxSeq),
            lastSyncAt: new Date().toISOString(),
          });
        },
      );

      // Página incompleta (o un cursor que no avanza): no hay más.
      if (
        response.items.length < ENTRY_PAGE_SIZE ||
        response.maxSeq <= afterSeq
      ) {
        return;
      }
      afterSeq = response.maxSeq;
    }
  }

  /**
   * Feed de tipos de vehículo. Molde idéntico al del catálogo: split de
   * tombstones, `bulkPut` de lo activo y `bulkDelete` de las bajas.
   */
  async pullVehicleTypes(): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;

    const tenantId = this.tenantId;
    const stateKey = `vehicleTypes:${tenantId}`;
    const state = await localDb.syncState.get(stateKey);
    const afterSeq = state?.lastSeq ?? 0;

    const response = await pullVehicleTypeChanges({
      tenantId,
      bearer: this.accessToken,
      query: { afterSeq },
    });

    if (response.items.length > 0) {
      const { active, deleted } = splitTombstones(response.items);
      // Ver `pullRates`: mismo filtro por op encolada, mismo trato para los
      // tombstones. Acá el trabajo que se perdía era el alta o el renombre de
      // un tipo hecho sin red.
      const incoming = await this.dropLocallyDirty(
        'vehicleType',
        active.map(vehicleTypeToLocal),
      );

      await localDb.transaction(
        'rw',
        localDb.vehicleTypes,
        localDb.syncState,
        async () => {
          if (incoming.length > 0) {
            await localDb.vehicleTypes.bulkPut(incoming);
          }
          if (deleted.length > 0) {
            await localDb.vehicleTypes.bulkDelete(deleted.map((t) => t.id));
          }
          await localDb.syncState.put({
            key: stateKey,
            lastSeq: response.maxSeq,
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
    } else {
      await localDb.syncState.put({
        key: stateKey,
        lastSeq: afterSeq,
        lastSyncAt: new Date().toISOString(),
      });
    }
  }

  async pullLprIgnoredPlates(): Promise<void> {
    const tenantId = this.tenantId;
    const bearer = this.accessToken;
    if (!tenantId || !bearer) return;
    const key = `lprIgnoredPlates:${tenantId}`;
    let afterSeq = (await localDb.syncState.get(key))?.lastSeq ?? 0;
    for (let page = 0; page < 20; page += 1) {
      const response = await pullLprIgnoredPlateChanges({
        tenantId,
        bearer,
        afterSeq,
      });
      await localDb.transaction(
        'rw',
        localDb.lprIgnoredPlates,
        localDb.pendingOps,
        localDb.syncState,
        async () => {
          const incoming = await this.dropLocallyDirty(
            'lprIgnoredPlate',
            response.items,
          );
          const { active, deleted } = splitTombstones(incoming);
          await localDb.lprIgnoredPlates.bulkPut(active);
          await localDb.lprIgnoredPlates.bulkDelete(
            deleted.map((row) => row.id),
          );
          await localDb.syncState.put({
            key,
            lastSeq: response.maxSeq,
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
      if (response.items.length < 1000 || response.maxSeq <= afterSeq) return;
      afterSeq = response.maxSeq;
    }
  }

  private async dirtyPlateProfilePlates(
    tenantId: string,
  ): Promise<Set<string>> {
    const ops = await localDb.pendingOps
      .filter((op) => op.tenantId === tenantId)
      .toArray();
    const dirty = new Set(
      ops
        .filter((op) => op.entityType === 'plateProfile')
        .map((op) => op.entityId),
    );
    for (const op of ops.filter((op) => op.entityType === 'entry')) {
      const payload = op.payload as {
        kind?: string;
        body?: Record<string, unknown>;
      };
      const relevant =
        op.operation === 'create' ||
        (payload.kind === 'correction' &&
          [
            'plate',
            'vehicleBrand',
            'vehicleModel',
            'vehicleTypeId',
            'color',
            'rateId',
          ].some((field) => field in (payload.body ?? {})));
      if (relevant) {
        const entry = await localDb.entries.get(op.entityId);
        if (entry) dirty.add(entry.plate);
      }
    }
    return dirty;
  }

  async pullPlateProfiles(): Promise<void> {
    const tenantId = this.tenantId;
    const bearer = this.accessToken;
    if (!tenantId || !bearer) return;
    const key = `plateProfiles:${tenantId}`;
    let afterSeq = (await localDb.syncState.get(key))?.lastSeq ?? 0;
    const startingSeq = afterSeq;
    let heldCursor = Number.POSITIVE_INFINITY;
    for (let page = 0; page < 20; page += 1) {
      const response = await pullPlateProfileChanges({
        tenantId,
        bearer,
        afterSeq,
      });
      await localDb.transaction(
        'rw',
        localDb.plateProfiles,
        localDb.pendingOps,
        localDb.entries,
        localDb.syncState,
        async () => {
          const dirty = await this.dirtyPlateProfilePlates(tenantId);
          for (const row of response.items) {
            if (dirty.has(row.plate)) {
              heldCursor = Math.min(heldCursor, row.syncSeq - 1);
              continue;
            }
            const local = profileToLocal(row);
            const current = await localDb.plateProfiles.get(local.key);
            if (!current || current.syncSeq <= row.syncSeq)
              await localDb.plateProfiles.put(local);
          }
          // Do not acknowledge skipped rows: entry acknowledgements don't contain
          // a profile, so they must be fetched again after its pending edit clears.
          await localDb.syncState.put({
            key,
            lastSeq: Math.max(
              startingSeq,
              Math.min(heldCursor, response.maxSeq),
            ),
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
      if (response.items.length < 1000 || response.maxSeq <= afterSeq) return;
      afterSeq = response.maxSeq;
    }
  }

  async pullClients(): Promise<void> {
    const tenantId = this.tenantId;
    const bearer = this.accessToken;
    if (!tenantId || !bearer) return;
    const key = `clients:${tenantId}`;
    let afterSeq = (await localDb.syncState.get(key))?.lastSeq ?? 0;
    for (let page = 0; page < 20; page += 1) {
      const response = await pullClientChanges({ tenantId, bearer, afterSeq });
      await localDb.transaction(
        'rw',
        localDb.clients,
        localDb.pendingOps,
        localDb.syncState,
        async () => {
          const incoming = await this.dropLocallyDirty(
            'client',
            response.items,
          );
          const { active, deleted } = splitTombstones(incoming);
          await localDb.clients.bulkPut(active);
          await localDb.clients.bulkDelete(deleted.map((row) => row.id));
          await localDb.syncState.put({
            key,
            lastSeq: response.maxSeq,
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
      if (response.items.length < 1000 || response.maxSeq <= afterSeq) return;
      afterSeq = response.maxSeq;
    }
  }

  /**
   * Las categorías de la plataforma: 8 filas globales, sin feed de cambios. Se
   * reemplazan enteras en una sola transacción, así que una categoría que
   * desaparezca de la lista (hoy sólo por migración) desaparece también acá.
   * Una respuesta vacía no pisa lo local: sería un backend roto, no una lista
   * cerrada que quedó en cero.
   */
  async pullVehicleCategories(): Promise<void> {
    if (!this.accessToken) return;

    const rows = await listVehicleCategories({ bearer: this.accessToken });
    if (rows.length === 0) return;

    await localDb.transaction('rw', localDb.vehicleCategories, async () => {
      await localDb.vehicleCategories.clear();
      await localDb.vehicleCategories.bulkPut(
        rows.map((c) => ({
          code: c.code,
          label: c.label,
          sortOrder: c.sortOrder,
          reservable: c.reservable,
        })),
      );
    });
  }

  async pullVehicles(): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;

    const tenantId = this.tenantId;
    const stateKey = `vehicles:${tenantId}`;
    const state = await localDb.syncState.get(stateKey);
    const afterSeq = state?.lastSeq ?? 0;

    const response = await pullVehicleChanges({
      tenantId,
      bearer: this.accessToken,
      query: { afterSeq },
    });

    if (response.items.length > 0) {
      const { active, deleted } = splitTombstones(response.items);
      // Ver `pullRates`: mismo filtro por op encolada, mismo trato para los
      // tombstones. Un vehículo que el operador acaba de dar de alta o corregir
      // offline vuelve a su versión previa si lo pisamos.
      const incoming = await this.dropLocallyDirty(
        'vehicle',
        active.map(vehicleToLocal),
      );

      await localDb.transaction(
        'rw',
        localDb.vehicles,
        localDb.syncState,
        async () => {
          if (incoming.length > 0) {
            await localDb.vehicles.bulkPut(incoming);
          }
          if (deleted.length > 0) {
            await localDb.vehicles.bulkDelete(deleted.map((v) => v.id));
          }
          await localDb.syncState.put({
            key: stateKey,
            lastSeq: response.maxSeq,
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
    } else {
      await localDb.syncState.put({
        key: stateKey,
        lastSeq: afterSeq,
        lastSyncAt: new Date().toISOString(),
      });
    }
  }

  async pullPaymentMethods(): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;

    const tenantId = this.tenantId;
    const stateKey = `paymentMethods:${tenantId}`;
    const state = await localDb.syncState.get(stateKey);
    const afterSeq = state?.lastSeq ?? 0;

    const response = await pullPaymentMethodChanges({
      tenantId,
      bearer: this.accessToken,
      query: { afterSeq },
    });

    if (response.items.length > 0) {
      // Un medio con `deletedAt` es un tombstone: el backend lo dio de baja y
      // esta es la única señal que vamos a tener de que hay que sacarlo.
      //
      // Antes este feed no traía bajas —el borrado era físico— y por eso un
      // medio borrado desde otro equipo se quedaba acá para siempre,
      // seleccionable en la pantalla de cobro y escribiendo cobros contra un
      // id que el servidor no conoce.
      const { active, deleted } = splitTombstones(response.items);

      // Ver `dropLocallyDirty`: prender/apagar un medio o marcarlo como default
      // se encola, y hasta que el push salga el servidor manda el estado
      // anterior. Pisarlo vuelve a habilitar en pantalla algo que el operador
      // acaba de sacar del cobro.
      //
      // El tombstone NO pasa por ese filtro, igual que en tarifas: una baja es
      // una afirmación del servidor, no una foto vieja, y dejar vivo un medio
      // que allá no existe es peor — se le puede seguir cobrando.
      const incoming = await this.dropLocallyDirty(
        'paymentMethod',
        active.map((pm) => ({ ...paymentMethodToLocal(pm), tenantId })),
      );

      await localDb.transaction(
        'rw',
        localDb.paymentMethods,
        localDb.syncState,
        async () => {
          if (incoming.length > 0) {
            await localDb.paymentMethods.bulkPut(incoming);
          }
          if (deleted.length > 0) {
            await localDb.paymentMethods.bulkDelete(deleted.map((pm) => pm.id));
          }
          await localDb.syncState.put({
            key: stateKey,
            lastSeq: response.maxSeq,
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
    } else {
      await localDb.syncState.put({
        key: stateKey,
        lastSeq: afterSeq,
        lastSyncAt: new Date().toISOString(),
      });
    }
  }

  /**
   * Saca de una página del feed las filas que tienen cambios locales todavía
   * sin pushear.
   *
   * El pull hace `bulkPut` de lo que manda el servidor, que para estas filas
   * es una foto VIEJA: el cambio local aún no llegó. Pisarlas revierte en
   * pantalla algo que el operador ya hizo.
   *
   * Con las cajas es concreto: abrir caja y editar las notas del turno se
   * encolan cuando no hay red, y hasta que el push salga el servidor sigue
   * mandando la versión previa (o ni siquiera conoce la fila).
   *
   * Con los ingresos es peor: el cierre de estadía (`ExitModal`) escribe
   * `leftAt` y `amountPaid` en local y encola la op. Un pull en el medio
   * revertía el cobro y el auto volvía a figurar adentro.
   *
   * OJO con el cursor: el pull saltea estas filas pero igual avanza
   * `lastSeq`, apostando a que el push va a traer la versión buena. Esa
   * apuesta NO cubre una op que termine en 'conflict' o 'failed' — son
   * terminales, `drainPendingOps` no las vuelve a mirar y hoy no hay pantalla
   * que las resuelva, así que esa fila queda salteada para siempre con el
   * cursor ya pasado. Vale para todos los `pullX` que usan este filtro.
   *
   * Lo usan los siete pulls de entidades encolables. El único que queda afuera
   * es `pullPaymentTransactions`, y no por olvido: no hay `entityType`
   * 'paymentTransaction' en `PendingOpEntity` porque las transacciones viajan
   * dentro del payload de la op de `entry`. No existe fila local sucia que
   * pisar; si algún día se encolan solas, este filtro va también ahí.
   *
   * Los tombstones NO pasan por acá a propósito: el rationale está en
   * `pullRates`, que es el primero de los tres catálogos que los procesan.
   *
   * Devuelve las filas que sobreviven EN EL MISMO ORDEN en que llegaron.
   * `pullLprDetectionEvents` depende de eso: aparea por posición contra un
   * `bulkGet` hecho sobre esta lista ya filtrada.
   */
  /**
   * Los ids que tienen una operación local sin resolver.
   *
   * Se extrajo de `dropLocallyDirty` porque la reconciliación necesita el
   * conjunto, no las filas filtradas. Misma query y mismos cinco estados.
   */
  private async dirtyIds(
    entityType: PendingOp['entityType'],
  ): Promise<Set<string>> {
    const ops = await localDb.pendingOps
      .where('[tenantId+status]')
      .anyOf([
        [this.tenantId, 'pending'],
        [this.tenantId, 'unreviewed'],
        [this.tenantId, 'in-flight'],
        [this.tenantId, 'conflict'],
        [this.tenantId, 'failed'],
      ])
      .toArray();

    return new Set(
      ops.filter((op) => op.entityType === entityType).map((op) => op.entityId),
    );
  }

  private async dropLocallyDirty<T extends { id: string }>(
    entityType: PendingOp['entityType'],
    rows: T[],
  ): Promise<T[]> {
    const dirty = await this.dirtyIds(entityType);
    return rows.filter((row) => !dirty.has(row.id));
  }

  async pullCashSessions(): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;
    const tenantId = this.tenantId;
    const bearer = this.accessToken;
    const stateKey = `cashSessions:${tenantId}`;
    const state = await localDb.syncState.get(stateKey);
    let afterSeq = state?.lastSeq ?? 0;
    for (let page = 0; page < CASH_HISTORY_MAX_PAGES; page++) {
      if (this.tenantId !== tenantId) return;
      const response = await pullCashSessionChanges({
        tenantId,
        bearer,
        query: { afterSeq, limit: CASH_HISTORY_PAGE_SIZE },
      });
      if (this.tenantId !== tenantId) return;
      if (response.items.length === 0) {
        await localDb.syncState.put({
          key: stateKey,
          lastSeq: afterSeq,
          lastSyncAt: new Date().toISOString(),
        });
        return;
      }
      if (
        !Number.isSafeInteger(response.maxSeq) ||
        response.maxSeq <= afterSeq
      ) {
        throw new Error('Cash session sync cursor did not advance.');
      }
      const incoming = await this.dropLocallyDirty(
        'cashSession',
        response.items.map(cashSessionToLocal),
      );

      await localDb.transaction(
        'rw',
        localDb.cashSessions,
        localDb.syncState,
        async () => {
          // El cursor avanza igual: lo que salteamos tiene un cambio local
          // pendiente, y cuando ese push salga el servidor devuelve la fila
          // buena y la escribimos ahí mismo.
          const existing = await localDb.cashSessions.bulkGet(
            incoming.map((row) => row.id),
          );
          await localDb.cashSessions.bulkPut(
            incoming.filter(
              (row, index) =>
                !existing[index] || row.syncSeq > existing[index].syncSeq,
            ),
          );
          const currentState = await localDb.syncState.get(stateKey);
          await localDb.syncState.put({
            key: stateKey,
            lastSeq: Math.max(currentState?.lastSeq ?? 0, response.maxSeq),
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
      if (response.items.length < CASH_HISTORY_PAGE_SIZE) return;
      afterSeq = response.maxSeq;
    }
    throw new Error('Cash session history is incomplete; sync must continue.');
  }

  async pullPaymentTransactions(): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;
    const tenantId = this.tenantId;
    const bearer = this.accessToken;
    const stateKey = `paymentTransactions:${tenantId}`;
    const state = await localDb.syncState.get(stateKey);
    let afterSeq = state?.lastSeq ?? 0;
    for (let page = 0; page < CASH_HISTORY_MAX_PAGES; page++) {
      if (this.tenantId !== tenantId) return;
      const response = await pullPaymentTransactionChanges({
        tenantId,
        bearer,
        query: { afterSeq, limit: CASH_HISTORY_PAGE_SIZE },
      });
      if (this.tenantId !== tenantId) return;
      if (response.items.length === 0) {
        await localDb.syncState.put({
          key: stateKey,
          lastSeq: afterSeq,
          lastSyncAt: new Date().toISOString(),
        });
        return;
      }
      if (
        !Number.isSafeInteger(response.maxSeq) ||
        response.maxSeq <= afterSeq
      ) {
        throw new Error('Payment transaction sync cursor did not advance.');
      }
      // Payment changes are queued through their entry, not as separate ops.
      const dirtyEntries = await this.dirtyIds('entry');
      await localDb.transaction(
        'rw',
        localDb.paymentTransactions,
        localDb.syncState,
        async () => {
          const incoming = response.items
            .filter((row) => !dirtyEntries.has(row.entryId))
            .map(paymentTransactionToLocal);
          const existing = await localDb.paymentTransactions.bulkGet(
            incoming.map((tx) => tx.id),
          );
          await localDb.paymentTransactions.bulkPut(
            incoming.filter(
              (tx, index) =>
                !existing[index] || tx.syncSeq > existing[index].syncSeq,
            ),
          );
          const currentState = await localDb.syncState.get(stateKey);
          await localDb.syncState.put({
            key: stateKey,
            lastSeq: Math.max(currentState?.lastSeq ?? 0, response.maxSeq),
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
      if (response.items.length < CASH_HISTORY_PAGE_SIZE) return;
      afterSeq = response.maxSeq;
    }
    throw new Error('Payment history is incomplete; sync must continue.');
  }

  /**
   * Facturas de ARCA para el historial. Sólo lectura: las crea y emite el
   * backend (al cerrar la estadía o a pedido), así que no hay ops locales que
   * proteger y la fila del servidor siempre gana.
   */
  async pullInvoices(input?: {
    tenantId: string;
    bearer: string;
  }): Promise<void> {
    const tenantId = input?.tenantId ?? this.tenantId;
    const bearer = input?.bearer ?? this.accessToken;
    if (!tenantId || !bearer) return;

    const stateKey = `invoices:${tenantId}`;
    const state = await localDb.syncState.get(stateKey);
    let afterSeq = state?.lastSeq ?? 0;

    for (let page = 0; page < INVOICE_MAX_PAGES; page++) {
      const response = await pullInvoiceChanges({
        tenantId,
        bearer,
        afterSeq,
        limit: INVOICE_PAGE_SIZE,
      });
      const nextSeq = Math.max(afterSeq, response.maxSeq);
      await localDb.transaction(
        'rw',
        localDb.invoices,
        localDb.syncState,
        async () => {
          if (response.items.length > 0) {
            const existing = await localDb.invoices.bulkGet(
              response.items.map((invoice) => invoice.id),
            );
            // Un pull de fondo anterior puede terminar despues de la emision.
            const incoming = response.items.filter((invoice, index) => {
              const current = existing[index];
              return (
                !current ||
                (invoice.syncSeq >= current.syncSeq &&
                  invoice.version >= current.version)
              );
            });
            await localDb.invoices.bulkPut(incoming);
          }
          const currentState = await localDb.syncState.get(stateKey);
          await localDb.syncState.put({
            key: stateKey,
            lastSeq: Math.max(currentState?.lastSeq ?? 0, nextSeq),
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
      if (response.items.length < INVOICE_PAGE_SIZE || nextSeq === afterSeq) {
        return;
      }
      afterSeq = nextSeq;
    }
  }

  async pullLprDetectionEvents(): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;

    const stateKey = `lprDetectionEvents:${this.tenantId}`;
    const state = await localDb.syncState.get(stateKey);
    let afterSeq = state?.lastSeq ?? 0;

    for (let page = 0; page < LPR_EVENT_MAX_PAGES; page++) {
      const response = await pullLprDetectionEventChanges({
        tenantId: this.tenantId,
        bearer: this.accessToken,
        query: { afterSeq, limit: LPR_EVENT_PAGE_SIZE },
      });
      const nextSeq = Math.max(afterSeq, response.maxSeq);

      // Acá el filtro NO reemplaza a la preservación de campos del `bulkGet`:
      // cubren filas distintas y protegen cosas distintas.
      //
      // - El filtro (ver `dropLocallyDirty`) salva lo que decidió el OPERADOR
      //   —`status`, `entryId`, `reviewedAt`— mientras la op sigue encolada.
      //   Es justo lo que el `bulkGet` no cubría: registrar o descartar una
      //   detección sin red y comerse un pull en el medio devolvía el evento a
      //   'pending' y la patente reaparecía en la cola de revisión.
      // - El `bulkGet` salva lo que calculó el OCR en ESTA máquina —`rawText`,
      //   `normalizedText`, `displayPlate`, `bestCaptureId`, `candidates`— en
      //   filas que ya no están sucias. Sigue siendo necesario: apenas el push
      //   drena, la op se borra y la fila queda expuesta a los pulls
      //   siguientes, que traen esos campos vacíos (`bestCaptureId` apunta a
      //   una captura en disco local, el backend ni la conoce).
      //
      // Lo que a propósito NO se hace es preservar `status`/`entryId`/
      // `reviewedAt` como los otros: una vez pusheada la decisión el servidor
      // es la autoridad, y congelarlos en local taparía la revisión que hizo
      // otro operador desde otra máquina.
      const incoming = await this.dropLocallyDirty(
        'lprDetectionEvent',
        response.items,
      );

      await localDb.transaction(
        'rw',
        localDb.lprDetectionEvents,
        localDb.syncState,
        async () => {
          // `bulkGet` va sobre la lista YA filtrada: `existingRows` se indexa
          // por posición, así que filtrar después de este punto aparearía cada
          // evento con la fila local de otro.
          const existingRows = await localDb.lprDetectionEvents.bulkGet(
            incoming.map((item) => item.id),
          );
          await localDb.lprDetectionEvents.bulkPut(
            incoming.map((item, index) =>
              lprDetectionEventToLocal(item, existingRows[index]),
            ),
          );
          const currentState = await localDb.syncState.get(stateKey);
          await localDb.syncState.put({
            key: stateKey,
            lastSeq: Math.max(currentState?.lastSeq ?? 0, nextSeq),
            lastSyncAt: new Date().toISOString(),
          });
        },
      );
      if (response.items.length < LPR_EVENT_PAGE_SIZE || nextSeq === afterSeq)
        return;
      afterSeq = nextSeq;
    }
  }

  /**
   * Uploads the photo of every locally-known LPR event that doesn't have one
   * in Storage yet. Photos live only on the capturing machine's disk, served
   * by the local camera service — this pulls the bytes from there and hands
   * them to the backend, which is the only thing with Storage credentials.
   *
   * Scans (not a `pendingOps` entry) so it also catches events pulled from
   * other operators' sessions or left over from a crashed upload — those
   * simply 404 against this machine's camera service and get skipped.
   *
   * Excludes events with `imageDeletedAt` set: the backend's retention job
   * purges old photos on purpose, and a purged event still has no
   * `imageStoragePath` — without this check every sync would re-upload it.
   */
  async pushLprDetectionEventImages(): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;
    const tenantId = this.tenantId;
    const bearer = this.accessToken;

    const candidates = await localDb.lprDetectionEvents
      .where('tenantId')
      .equals(tenantId)
      .filter(
        (event) =>
          event.syncSeq > 0 && // El evento debe existir en el servidor antes de subir su foto.
          !event.imageStoragePath &&
          !event.imageDeletedAt &&
          !!event.bestCaptureId &&
          event.status !== 'suppressed_pending_event',
      )
      .toArray();

    for (const event of candidates) {
      try {
        const captureResponse = await fetch(
          `${CAMERA_BASE_URL}/capture/${encodeURIComponent(event.bestCaptureId!)}` +
            `/image.jpg?maxWidth=${LPR_CLOUD_IMAGE_MAX_WIDTH}` +
            `&quality=${LPR_CLOUD_IMAGE_QUALITY}`,
        );
        if (!captureResponse.ok) continue;
        const image = await captureResponse.blob();

        const updated = await uploadLprDetectionEventImage({
          tenantId,
          bearer,
          eventId: event.id,
          image,
        });
        await localDb.lprDetectionEvents.put(
          lprDetectionEventToLocal(updated, event),
        );

        // Avisarle al servicio de cámara que este archivo ya está respaldado.
        // Es lo único que lo habilita a borrarlo cuando pase la retención
        // local: no habla con el backend, así que por su cuenta no puede
        // distinguir una captura sincronizada de una que se perdería.
        //
        // Best-effort a propósito: si falla, la única consecuencia es que el
        // archivo se queda en disco de más. Nunca al revés.
        if (updated.imageStoragePath) {
          void fetch(
            `${CAMERA_BASE_URL}/detections/${encodeURIComponent(event.id)}/uploaded`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ storagePath: updated.imageStoragePath }),
            },
          ).catch(() => undefined);
        }
      } catch (error) {
        // Un 4xx del servidor no se arregla solo: el payload va a ser el mismo
        // la próxima vez. Como la fila queda sin `imageStoragePath`, seguiría
        // eligiéndose como candidata en cada ciclo de sync, para siempre, y el
        // catch pelado que había antes no dejaba ni rastro de por qué.
        //
        // El resto —sin red, servicio de cámara apagado, 5xx— sí se reintenta:
        // es transitorio y la fila vuelve sola en el próximo ciclo.
        if (isPermanentUploadFailure(error)) {
          console.warn(
            `[sync] el backend rechazó la imagen de la detección ${event.id}; no se reintenta`,
            error,
          );
          continue;
        }
      }
    }
  }

  /**
   * Devuelve a la cola las operaciones que quedaron marcadas 'in-flight'.
   *
   * `pushPendingOps` es single-flight (ver `pushInFlight`), así que toda op en
   * 'in-flight' al ARRANCAR un push es huérfana: la app murió entre el marcado
   * y el resultado. Quedaban invisibles para el push Y para el badge de
   * pendientes, o sea pérdida silenciosa de trabajo del operador.
   *
   * Re-enviarlas es seguro: los `create` llevan un UUIDv7 generado en el
   * cliente y los `update`/`delete` viajan con `expectedVersion`, así que un
   * doble envío termina en 409, no en una fila duplicada.
   */
  private async recoverStalledOps(): Promise<void> {
    const rescued = await localDb.pendingOps
      .where('[tenantId+status]')
      .equals([this.tenantId, 'in-flight'])
      .modify((op) => {
        op.status = 'pending';
        delete op.nextAttemptAt;
      });

    if (rescued > 0) {
      console.warn(
        `[sync] Se recuperaron ${rescued} operaciones que quedaron a mitad de camino.`,
      );
    }
  }

  /**
   * @param ignoreBackoff saltea la espera de `nextAttemptAt`. Para el botón
   * "Sincronizar": si el operador lo aprieta, espera que salga algo ahora, no
   * que se respete un backoff que él no ve.
   */
  async pushPendingOps(
    ignoreBackoff = false,
    onlyEntity?: PendingOp['entityType'],
  ): Promise<void> {
    if (!this.tenantId || !this.accessToken) return;
    // El rescate de huérfanas de abajo asume que no hay otro push corriendo.
    if (this.pushInFlight) {
      if (onlyEntity) {
        await this.pushTask;
        return this.pushPendingOps(ignoreBackoff, onlyEntity);
      }
      return;
    }
    this.pushInFlight = true;

    this.pushTask = (async () => {
      try {
        await this.recoverStalledOps();
        await this.drainPendingOps(ignoreBackoff, onlyEntity);
      } finally {
        this.pushInFlight = false;
      }
    })();
    await this.pushTask;
  }

  private async drainPendingOps(
    ignoreBackoff: boolean,
    onlyEntity?: PendingOp['entityType'],
  ): Promise<void> {
    // 'unreviewed' ops (audit-only LPR detections not yet acted on by the
    // operator) still need to reach the backend — they're just excluded from
    // the user-facing pending-changes count in SyncContext.
    const queued = await localDb.pendingOps
      .where('[tenantId+status]')
      .anyOf([
        [this.tenantId, 'pending'],
        [this.tenantId, 'unreviewed'],
      ])
      .sortBy('localId');

    // `nextAttemptAt` es el backoff de un fallo previo. El techo es de 5 min,
    // así que una op reintentable nunca se queda mucho fuera de la ventana.
    const now = Date.now();
    const pending = ignoreBackoff
      ? queued
      : queued.filter(
          (op) => op.nextAttemptAt === undefined || op.nextAttemptAt <= now,
        );

    // La detección nace antes que su ingreso, pero puede terminar referenciándolo.
    // Conservamos el orden de las operaciones de negocio y procesamos LPR después.
    const ordered = [
      ...pending.filter((op) => op.entityType !== 'lprDetectionEvent'),
      ...pending.filter((op) => op.entityType === 'lprDetectionEvent'),
    ];

    for (let op of ordered) {
      if (op.localId === undefined) continue;
      if (onlyEntity && op.entityType !== onlyEntity) continue;
      if (
        (op.entityType === 'tableTemplate' ||
          op.entityType === 'plateProfile') &&
        (!this.templateUserId || op.userId !== this.templateUserId)
      )
        continue;
      // Keep one device's edits in order even when the oldest write is in backoff.
      if (op.entityType === 'tableTemplate' && (await hasEarlierTemplateOp(op)))
        continue;
      if (
        op.entityType === 'plateProfile' &&
        (await localDb.pendingOps
          .where('entityType')
          .equals('plateProfile')
          .filter(
            (earlier) =>
              earlier.tenantId === op.tenantId &&
              earlier.entityId === op.entityId &&
              earlier.localId! < op.localId!,
          )
          .first())
      )
        continue;
      if (op.entityType === 'lprDetectionEvent') {
        const claimed = await this.claimLprOp(op.localId, ignoreBackoff);
        if (!claimed) continue;
        op = claimed;
      } else {
        await localDb.pendingOps.update(op.localId, { status: 'in-flight' });
      }

      try {
        if (op.entityType === 'tableTemplate') {
          await pushTemplateOp(op, this.templateUserId, this.accessToken);
          continue;
        }
        let serverEntity:
          | LocalRate
          | LocalEntry
          | LocalPaymentMethod
          | LocalVehicle
          | LocalVehicleType
          | LocalLprIgnoredPlate
          | LocalClient
          | LocalPlateProfile
          | LocalCashSession
          | LocalLprDetectionEvent
          | undefined;

        if (op.entityType === 'rate') {
          serverEntity = await this.applyRateOp(op);
        } else if (op.entityType === 'entry') {
          serverEntity = await this.applyEntryOp(op);
        } else if (op.entityType === 'vehicle') {
          serverEntity = await this.applyVehicleOp(op);
        } else if (op.entityType === 'vehicleType') {
          serverEntity = await this.applyVehicleTypeOp(op);
        } else if (op.entityType === 'lprIgnoredPlate') {
          serverEntity = await this.applyLprIgnoredPlateOp(op);
        } else if (op.entityType === 'client') {
          serverEntity = await this.applyClientOp(op);
        } else if (op.entityType === 'plateProfile') {
          serverEntity = profileToLocal(
            await writePlateProfile({
              tenantId: this.tenantId,
              bearer: this.accessToken,
              plate: op.entityId,
              operation: op.operation,
              body: op.payload as Parameters<
                typeof writePlateProfile
              >[0]['body'],
            }),
          );
        } else if (op.entityType === 'paymentMethod') {
          serverEntity = await this.applyPaymentMethodOp(op);
        } else if (op.entityType === 'cashSession') {
          serverEntity = await this.applyCashSessionOp(op);
        } else if (op.entityType === 'lprDetectionEvent') {
          serverEntity = await this.applyLprDetectionEventOp(op);
        }

        await localDb.transaction(
          'rw',
          [
            localDb.pendingOps,
            localDb.rates,
            localDb.entries,
            localDb.vehicles,
            localDb.vehicleTypes,
            localDb.lprIgnoredPlates,
            localDb.clients,
            localDb.plateProfiles,
            localDb.paymentMethods,
            localDb.cashSessions,
            localDb.lprDetectionEvents,
          ],
          async () => {
            await localDb.pendingOps.delete(op.localId!);

            if (serverEntity) {
              if (op.entityType === 'rate') {
                await localDb.rates.put(serverEntity as LocalRate);
              } else if (op.entityType === 'entry') {
                await localDb.entries.put(serverEntity as LocalEntry);
              } else if (op.entityType === 'vehicle') {
                await localDb.vehicles.put(serverEntity as LocalVehicle);
              } else if (op.entityType === 'vehicleType') {
                await localDb.vehicleTypes.put(
                  serverEntity as LocalVehicleType,
                );
              } else if (op.entityType === 'paymentMethod') {
                await localDb.paymentMethods.put(
                  serverEntity as LocalPaymentMethod,
                );
              } else if (op.entityType === 'lprIgnoredPlate') {
                const row = serverEntity as LocalLprIgnoredPlate;
                const stillDirty = await this.dirtyIds('lprIgnoredPlate');
                if (!stillDirty.has(row.id)) {
                  if (row.deletedAt)
                    await localDb.lprIgnoredPlates.delete(row.id);
                  else await localDb.lprIgnoredPlates.put(row);
                }
              } else if (op.entityType === 'client') {
                const row = serverEntity as LocalClient;
                const stillDirty = await this.dirtyIds('client');
                if (!stillDirty.has(row.id)) {
                  if (row.deletedAt) await localDb.clients.delete(row.id);
                  else await localDb.clients.put(row);
                }
              } else if (op.entityType === 'plateProfile') {
                const row = serverEntity as LocalPlateProfile;
                const stillDirty = await this.dirtyPlateProfilePlates(
                  op.tenantId,
                );
                if (!stillDirty.has(row.plate))
                  await localDb.plateProfiles.put(row);
              } else if (op.entityType === 'cashSession') {
                await localDb.cashSessions.put(
                  serverEntity as LocalCashSession,
                );
              } else if (op.entityType === 'lprDetectionEvent') {
                const row = serverEntity as LocalLprDetectionEvent;
                const stillDirty = await this.dirtyIds('lprDetectionEvent');
                if (!stillDirty.has(row.id)) {
                  await localDb.lprDetectionEvents.put(row);
                }
              }
            }
          },
        );
      } catch (error) {
        // Antes TODO caía en 'failed', que `drainPendingOps` no vuelve a mirar:
        // un 401 al reconectar enterraba la cola entera del corte. Ahora el
        // error decide el destino de la op.
        const retryCount = op.retryCount ?? 0;
        const outcome = classifyPushFailure(error, retryCount);

        await localDb.pendingOps.update(op.localId!, {
          status: outcome.status,
          error: error instanceof Error ? error.message : String(error),
          retryCount: retryCount + (outcome.consumesAttempt ? 1 : 0),
          nextAttemptAt: outcome.nextAttemptAt,
        });
      }
    }
  }

  private async claimLprOp(
    localId: number,
    ignoreBackoff: boolean,
  ): Promise<PendingOp | undefined> {
    // La revisión del operador puede cambiar el payload desde que leímos la cola.
    // Leer, comprobar dependencias y reservar el envío debe ser una sola transacción.
    return localDb.transaction('rw', localDb.pendingOps, async () => {
      const op = await localDb.pendingOps.get(localId);
      if (
        !op ||
        op.tenantId !== this.tenantId ||
        op.entityType !== 'lprDetectionEvent' ||
        (op.status !== 'pending' && op.status !== 'unreviewed') ||
        (!ignoreBackoff && (op.nextAttemptAt ?? 0) > Date.now())
      )
        return;

      const earlier = await localDb.pendingOps
        .where('entityType')
        .equals('lprDetectionEvent')
        .filter(
          (other) =>
            other.tenantId === op.tenantId &&
            other.entityId === op.entityId &&
            other.localId! < localId,
        )
        .first();
      if (earlier) return;

      const payload = op.payload as Parameters<
        typeof upsertLprDetectionEvent
      >[0]['body'];
      if (payload.entryId) {
        const entryCreate = await localDb.pendingOps
          .where('entityType')
          .equals('entry')
          .filter(
            (other) =>
              other.tenantId === op.tenantId &&
              other.entityId === payload.entryId &&
              other.operation === 'create',
          )
          .first();
        // Incluye backoff, fallos y conflictos: esperar al padre no es un intento.
        if (entryCreate) return;
      }

      await localDb.pendingOps.update(localId, { status: 'in-flight' });
      return op;
    });
  }

  private async applyVehicleOp(
    op: PendingOp,
  ): Promise<LocalVehicle | undefined> {
    const tenantId = this.tenantId;
    const bearer = this.accessToken;

    if (op.operation === 'create') {
      const payload = op.payload as Parameters<
        typeof createTenantVehicle
      >[0]['body'];
      const result = await createTenantVehicle({
        tenantId,
        bearer,
        body: payload,
      });
      return vehicleToLocal(result);
    }

    // El backend exige `expectedVersion` en PATCH y DELETE, así que el panel lo
    // encola junto al body al guardar offline. Sin él, la op saldría con
    // `expectedVersion=undefined` y volvería con 400.
    if (op.operation === 'update') {
      const payload = op.payload as {
        expectedVersion: number;
        body: Parameters<typeof updateTenantVehicle>[0]['body'];
      };
      const result = await updateTenantVehicle({
        tenantId,
        bearer,
        vehicleId: op.entityId,
        expectedVersion: payload.expectedVersion,
        body: payload.body,
      });
      return vehicleToLocal(result);
    }

    if (op.operation === 'delete') {
      const payload = op.payload as { expectedVersion: number };
      await deleteTenantVehicle({
        tenantId,
        bearer,
        vehicleId: op.entityId,
        expectedVersion: payload.expectedVersion,
      });
      return undefined;
    }

    throw new Error(`Unknown vehicle operation: ${String(op.operation)}`);
  }

  /**
   * Calcado de `applyVehicleOp`.
   *
   * OJO: el borrado NO acepta `reassignToTypeId` acá. Borrar un tipo en uso son
   * dos llamadas dependientes con un bulk update del lado del servidor, y su
   * modo de falla offline es una divergencia silenciosa entre los `typeId`
   * locales y los del backend. El panel gatea esa acción con `isOnline`; altas,
   * renombres y borrados simples (0 vehículos) sí funcionan offline.
   */
  private async applyVehicleTypeOp(
    op: PendingOp,
  ): Promise<LocalVehicleType | undefined> {
    const tenantId = this.tenantId;
    const bearer = this.accessToken;

    if (op.operation === 'create') {
      const payload = op.payload as Parameters<
        typeof createVehicleType
      >[0]['body'];
      const result = await createVehicleType({
        tenantId,
        bearer,
        body: payload,
      });
      return vehicleTypeToLocal(result);
    }

    if (op.operation === 'update') {
      const payload = op.payload as {
        expectedVersion: number;
        body: Parameters<typeof updateVehicleType>[0]['body'];
      };
      const result = await updateVehicleType({
        tenantId,
        bearer,
        typeId: op.entityId,
        expectedVersion: payload.expectedVersion,
        body: payload.body,
      });
      return vehicleTypeToLocal(result);
    }

    if (op.operation === 'delete') {
      const payload = op.payload as { expectedVersion: number };
      await deleteVehicleType({
        tenantId,
        bearer,
        typeId: op.entityId,
        expectedVersion: payload.expectedVersion,
      });
      return undefined;
    }

    throw new Error(`Unknown vehicleType operation: ${String(op.operation)}`);
  }

  private async applyLprIgnoredPlateOp(
    op: PendingOp,
  ): Promise<LocalLprIgnoredPlate> {
    const credentials = { tenantId: this.tenantId, bearer: this.accessToken };
    if (op.operation === 'create') {
      return createLprIgnoredPlate({
        ...credentials,
        body: op.payload as Parameters<typeof createLprIgnoredPlate>[0]['body'],
      });
    }
    const payload = op.payload as {
      expectedVersion: number;
      body: Parameters<typeof updateLprIgnoredPlate>[0]['body'];
    };
    if (op.operation === 'update') {
      return updateLprIgnoredPlate({
        ...credentials,
        id: op.entityId,
        ...payload,
      });
    }
    if (op.operation === 'delete') {
      return deleteLprIgnoredPlate({
        ...credentials,
        id: op.entityId,
        expectedVersion: payload.expectedVersion,
      });
    }
    throw new Error('Unknown ignored plate operation');
  }

  private async applyClientOp(op: PendingOp): Promise<LocalClient> {
    const credentials = { tenantId: this.tenantId, bearer: this.accessToken };
    if (op.operation === 'create')
      return createClient({
        ...credentials,
        body: op.payload as Parameters<typeof createClient>[0]['body'],
      });
    const payload = op.payload as {
      expectedVersion: number;
      body: Parameters<typeof updateClient>[0]['body'];
    };
    if (op.operation === 'update')
      return updateClient({ ...credentials, id: op.entityId, ...payload });
    if (op.operation === 'delete')
      return deleteClient({
        ...credentials,
        id: op.entityId,
        expectedVersion: payload.expectedVersion,
      });
    throw new Error('Unknown client operation');
  }

  private async applyRateOp(op: PendingOp): Promise<LocalRate | undefined> {
    const bearer = this.accessToken;
    const tenantId = this.tenantId;

    if (op.operation === 'create') {
      const payload = op.payload as Parameters<typeof createRate>[0]['body'];
      const result = await createRate({ tenantId, bearer, body: payload });
      return rateToLocal(result);
    }

    if (op.operation === 'update') {
      const payload = op.payload as {
        expectedVersion: number;
        body: Parameters<typeof updateRate>[0]['body'];
      };
      const result = await updateRate({
        tenantId,
        rateId: op.entityId,
        expectedVersion: payload.expectedVersion,
        bearer,
        body: payload.body,
      });
      return rateToLocal(result);
    }

    if (op.operation === 'delete') {
      const payload = op.payload as { expectedVersion: number };
      await deactivateRate({
        tenantId,
        rateId: op.entityId,
        expectedVersion: payload.expectedVersion,
        bearer,
      });
      await localDb.rates.delete(op.entityId);
      return undefined;
    }

    throw new Error(`Unknown rate operation: ${String(op.operation)}`);
  }

  private async applyEntryOp(op: PendingOp): Promise<LocalEntry> {
    const bearer = this.accessToken;
    const tenantId = this.tenantId;

    if (op.operation === 'create') {
      const payload = op.payload as Parameters<typeof createEntry>[0]['body'];
      const result = await createEntry({ tenantId, bearer, body: payload });
      return entryToLocal(result);
    }

    if (op.operation === 'update') {
      const payload = op.payload as {
        kind?: 'close' | 'correction';
        expectedVersion: number;
        body: Parameters<typeof closeEntry>[0]['body'];
      };
      if (payload.kind === 'correction') {
        const result = await correctEntry({
          tenantId,
          entryId: op.entityId,
          expectedVersion: payload.expectedVersion,
          bearer,
          body: payload.body,
        });
        return entryToLocal(result);
      }
      const result = await closeEntry({
        tenantId,
        entryId: op.entityId,
        expectedVersion: payload.expectedVersion,
        bearer,
        body: payload.body,
      });
      return entryToLocal(result);
    }

    throw new Error(`Unknown entry operation: ${op.operation}`);
  }

  private async applyCashSessionOp(
    op: PendingOp,
  ): Promise<LocalCashSession | undefined> {
    const tenantId = this.tenantId;
    const bearer = this.accessToken;

    if (op.operation === 'create') {
      const payload = op.payload as Parameters<
        typeof createCashSession
      >[0]['body'];
      const result = await createCashSession({
        tenantId,
        bearer,
        body: payload,
      });
      return cashSessionToLocal(result);
    }

    if (op.operation === 'update') {
      const payload = op.payload as {
        expectedVersion: number;
        body: Parameters<typeof updateCashSession>[0]['body'];
      };
      const result = await updateCashSession({
        tenantId,
        bearer,
        sessionId: op.entityId,
        expectedVersion: payload.expectedVersion,
        body: payload.body,
      });
      return cashSessionToLocal(result);
    }

    throw new Error(`Unknown cashSession operation: ${String(op.operation)}`);
  }

  private async applyLprDetectionEventOp(
    op: PendingOp,
  ): Promise<LocalLprDetectionEvent | undefined> {
    const tenantId = this.tenantId;
    const bearer = this.accessToken;

    if (op.operation === 'create') {
      const payload = op.payload as Parameters<
        typeof upsertLprDetectionEvent
      >[0]['body'];
      const result = await upsertLprDetectionEvent({
        tenantId,
        bearer,
        body: payload,
      });
      const existing = await localDb.lprDetectionEvents.get(op.entityId);
      return lprDetectionEventToLocal(result, existing);
    }

    if (op.operation === 'update') {
      const payload = op.payload as Parameters<
        typeof updateLprDetectionEvent
      >[0]['body'];
      const result = await updateLprDetectionEvent({
        tenantId,
        bearer,
        eventId: op.entityId,
        body: payload,
      });
      const existing = await localDb.lprDetectionEvents.get(op.entityId);
      return lprDetectionEventToLocal(result, existing);
    }

    throw new Error(`Unknown lprDetectionEvent operation: ${op.operation}`);
  }

  private async applyPaymentMethodOp(
    op: PendingOp,
  ): Promise<LocalPaymentMethod | undefined> {
    const bearer = this.accessToken;
    const tenantId = this.tenantId;

    if (op.operation === 'create') {
      const payload = op.payload as { name: string; type?: string };
      const result = await createPaymentMethod({
        tenantId,
        bearer,
        body: payload,
      });
      return { ...paymentMethodToLocal(result), tenantId };
    }

    if (op.operation === 'update') {
      const payload = op.payload as { enabled?: boolean; isDefault?: boolean };
      const result = await togglePaymentMethod({
        tenantId,
        bearer,
        id: op.entityId,
        body: payload,
      });
      return { ...paymentMethodToLocal(result), tenantId };
    }

    if (op.operation === 'delete') {
      await deletePaymentMethod({ tenantId, bearer, id: op.entityId });
      await localDb.paymentMethods.delete(op.entityId);
      return undefined;
    }

    throw new Error(`Unknown paymentMethod operation: ${String(op.operation)}`);
  }

  /**
   * Sincronización completa.
   *
   * Cada etapa corre AISLADA. Antes eran nueve `await` en secuencia y sin
   * try/catch: la primera que fallaba abortaba todas las siguientes. Con
   * `pullVehicles` en la octava posición, un 500 en `pullEntries` dejaba
   * el catálogo de vehículos sin bajar — y como el formulario de ingreso exige
   * elegir un vehículo del catálogo, el operador no podía registrar NINGÚN
   * ingreso hasta el próximo sync exitoso. Una falla en un dato accesorio
   * volteaba la operación entera.
   *
   * El orden también cambió: primero se sube lo pendiente, y enseguida van los
   * dos catálogos que el ingreso necesita sí o sí (vehículos y tarifas). Lo
   * accesorio queda para el final.
   *
   * Si alguna etapa falla se sigue con las demás y recién al terminar se lanza
   * un error con todas las que fallaron, para que el SyncButton lo muestre.
   */
  /**
   * Pull chico y seguido de lo único que cambia lo que el POS cobra.
   *
   * POR QUÉ EXISTE
   *
   * Hasta acá el desktop sincronizaba sólo al abrir la app, al cambiar de
   * sucursal, al reconectar y con el botón. No había ningún intervalo. O sea
   * que el dueño podía cambiar un precio desde la web y la playa seguir
   * cobrando el viejo durante horas, sin que nada lo delatara.
   *
   * Y no era sólo plata mal cobrada: el backend SÍ tenía el precio nuevo, así
   * que cada egreso cobrado al viejo entraba por `closeEntry`, que calcula el
   * sugerido contra su propio snapshot, y quedaba registrado como un SUBCOBRO
   * en Auditoría. El dueño se llenaba la pantalla de subcobros falsos causados
   * por su propio cambio de precio.
   *
   * POR QUÉ NO ES UN `fullSync`
   *
   * `fullSync` son once etapas, incluida la subida de imágenes de detecciones.
   * Correr eso cada minuto y medio en la PC de un estacionamiento es gasto puro.
   * Acá van las dos que importan, las dos incrementales por cursor: si no hay
   * novedades, son dos requests que vuelven vacíos.
   *
   * No acumula fallos ni los traduce: el que llama decide qué hacer. Un pull de
   * fondo que falla no tiene que gritar — el próximo lo reintenta.
   */
  async pullOperationalChanges(): Promise<void> {
    await this.pullRates();
    await this.pullEntries();
    await this.pullCashSessions();
    await this.pullPaymentTransactions();
    await this.pullLprIgnoredPlates();
    await this.pullClients();
    await this.pullPlateProfiles();
  }

  /**
   * Poda de una entidad contra la lista autoritativa del servidor.
   *
   * EL ORDEN DE LAS LECTURAS NO ES CASUAL
   *
   * Primero el servidor, después lo local, y las ops sucias AL FINAL, lo más
   * cerca posible del borrado. Así se achica la ventana en la que una fila se
   * ensucia después de haber sido medida.
   *
   * Y la poda se calcula sobre el snapshot de `localIds` leído acá: una fila
   * que el operador cree durante la corrida no está en esa lista, así que es
   * imposible que entre en el borrado. La carrera queda cerrada por
   * construcción y no por suerte.
   */
  private async reconcileEntity<T extends { id: string }>(input: {
    entity: string;
    entityType: PendingOp['entityType'];
    table: Table<T>;
    intervalMs: number;
    force: boolean;
    fetchServerIds: () => Promise<{ ids: string[]; complete: boolean }>;
  }): Promise<void> {
    const key = reconcileStateKey(input.entity, this.tenantId);
    const state = await localDb.syncState.get(key);

    if (
      !shouldReconcile({
        lastRunAt: state?.lastSyncAt,
        intervalMs: input.intervalMs,
        now: Date.now(),
        force: input.force,
      })
    ) {
      return;
    }

    const server = await input.fetchServerIds();
    const localIds = (
      await input.table.where('tenantId').equals(this.tenantId).toArray()
    ).map((row) => row.id);
    const dirty = await this.dirtyIds(input.entityType);

    const decision = decidePrune({
      localIds,
      serverIds: server.ids,
      dirtyIds: dirty,
      serverComplete: server.complete,
    });

    if ('skip' in decision && decision.skip !== 'nothing-to-prune') {
      console.warn(
        `[sync] reconciliación de ${input.entity}: no se podó nada (${decision.skip})`,
        { local: localIds.length, servidor: server.ids.length },
      );
    }

    if (decision.prune.length > 0) {
      await input.table.bulkDelete(decision.prune);
      console.info(
        `[sync] reconciliación de ${input.entity}: se podaron ${decision.prune.length} filas que el servidor no reconoce`,
      );
    }

    // El sello se pone SÓLO si la corrida fue concluyente. Un fallo transitorio
    // no sella, así que el próximo ciclo reintenta en vez de esperar 6 horas.
    if (decision.seal) {
      await localDb.syncState.put({
        key,
        lastSeq: 0,
        lastSyncAt: new Date().toISOString(),
      });
    }
  }

  /**
   * La red de seguridad contra filas locales que el servidor ya no conoce.
   *
   * El pull incremental sólo agrega y actualiza: sobre una fila que el feed no
   * menciona no tiene opinión. Si una fila desaparece de verdad del servidor
   * —un borrado físico, un restore, una migración— la copia local queda para
   * siempre, y la única salida era borrar la base local entera.
   *
   * Cada entidad se aísla: que falle el listado de una no puede impedir que las
   * otras se curen.
   */
  async reconcileCatalogs(force: boolean): Promise<void> {
    const bearer = this.accessToken;
    const tenantId = this.tenantId;
    if (!bearer || !tenantId) return;

    const entities: [string, () => Promise<void>][] = [
      [
        'estadías',
        () =>
          this.reconcileEntity({
            entity: 'entry',
            entityType: 'entry',
            table: localDb.entries,
            // 24 h y no 6: es la lista más larga de todas y no cambia de
            // golpe. El botón Sincronizar la fuerza igual cuando el operador
            // ve algo que no debería estar.
            intervalMs: RECONCILE_INTERVAL_MS.large,
            force,
            fetchServerIds: async () => {
              // Podar estadías es más delicado que podar un catálogo: son
              // cobros. Lo que lo hace seguro NO es este llamado, son las
              // reglas de `decidePrune`: una fila con operación encolada
              // nunca se toca (un alta local sin pushear se protege sola), un
              // servidor que responde vacío no borra nada, y una poda que se
              // pasa de la mitad del total se bloquea.
              //
              // El endpoint devuelve SÓLO las vivas, y eso es deliberado: así
              // una estadía borrada en el servidor desaparece también acá. Si
              // alguien le agrega un filtro del lado del backend —por fecha,
              // por caja— todo lo que quede afuera se lee como fantasma y se
              // borra del equipo. Es el mismo cuidado que `listRates` con
              // `includeInactive`.
              const ids = await listEntryIds({ tenantId, bearer });
              return { ids, complete: true };
            },
          }),
      ],
      [
        'clientes',
        () =>
          this.reconcileEntity({
            entity: 'client',
            entityType: 'client',
            table: localDb.clients,
            intervalMs: RECONCILE_INTERVAL_MS.small,
            force,
            fetchServerIds: async () => ({
              ids: (await listClients({ tenantId, bearer })).map(
                (row) => row.id,
              ),
              complete: true,
            }),
          }),
      ],
      [
        'lista blanca',
        () =>
          this.reconcileEntity({
            entity: 'lprIgnoredPlate',
            entityType: 'lprIgnoredPlate',
            table: localDb.lprIgnoredPlates,
            intervalMs: RECONCILE_INTERVAL_MS.small,
            force,
            fetchServerIds: async () => ({
              ids: (await listLprIgnoredPlates({ tenantId, bearer })).map(
                (row) => row.id,
              ),
              complete: true,
            }),
          }),
      ],
      [
        'medios de pago',
        () =>
          this.reconcileEntity({
            entity: 'paymentMethod',
            entityType: 'paymentMethod',
            table: localDb.paymentMethods,
            intervalMs: RECONCILE_INTERVAL_MS.small,
            force,
            fetchServerIds: async () => {
              const rows = await listPaymentMethods({ tenantId, bearer });
              return { ids: rows.map((r) => r.id), complete: true };
            },
          }),
      ],
      [
        'tarifas',
        () =>
          this.reconcileEntity({
            entity: 'rate',
            entityType: 'rate',
            table: localDb.rates,
            intervalMs: RECONCILE_INTERVAL_MS.small,
            force,
            fetchServerIds: async () => {
              // `includeInactive: true` NO ES OPCIONAL. Sin ese flag el backend
              // filtra `isActive: true`, y una tarifa desactivada —que sigue
              // viva y el dueño puede reactivar cuando quiera— no aparecería en
              // la lista. La reconciliación la leería como fantasma y se la
              // borraría. Es el error más caro que puede cometer este archivo.
              const rows = await listRates({
                tenantId,
                bearer,
                query: { includeInactive: true },
              });
              return { ids: rows.map((r) => r.id), complete: true };
            },
          }),
      ],
      [
        'tipos de vehículo',
        () =>
          this.reconcileEntity({
            entity: 'vehicleType',
            entityType: 'vehicleType',
            table: localDb.vehicleTypes,
            intervalMs: RECONCILE_INTERVAL_MS.small,
            force,
            fetchServerIds: async () => {
              const rows = await listVehicleTypes({ tenantId, bearer });
              return { ids: rows.map((r) => r.id), complete: true };
            },
          }),
      ],
    ];

    const failures: SyncFailure[] = [];
    for (const [label, run] of entities) {
      try {
        await run();
      } catch (error) {
        failures.push({ stage: label, error });
        console.error(`[sync] falló la reconciliación de ${label}`, error);
      }
    }

    if (failures.length > 0) {
      throw new SyncError(failures);
    }
  }

  /**
   * `forceReconcile` va aparte de `ignoreBackoff` a propósito: hoy los dos son
   * true cuando el operador aprieta Sincronizar, pero son cosas distintas
   * —saltearse la espera entre reintentos y forzar la poda de catálogos— y
   * atarlas obliga a desatarlas la primera vez que diverjan.
   */
  async fullSync(
    options: { ignoreBackoff?: boolean; forceReconcile?: boolean } = {},
  ): Promise<void> {
    const ignoreBackoff = options.ignoreBackoff ?? false;
    const stages: [string, () => Promise<void>][] = [
      ['cambios pendientes', () => this.pushPendingOps(ignoreBackoff)],
      ['plantillas de tabla', () => this.pullTableTemplates()],
      ['lista blanca', () => this.pullLprIgnoredPlates()],
      ['clientes', () => this.pullClients()],
      ['vehículos de clientes', () => this.pullPlateProfiles()],
      // Los dos catálogos que bloquean el alta de ingresos van primero.
      //
      // Los TIPOS van antes que el catálogo: los vehículos cargan `typeId`, así
      // que si los tipos fallan pero los vehículos entran, cada fila aterriza
      // con una FK que no resuelve y la columna Tipo se va a "—" en bloque —
      // que se lee como "me borraron las categorías". Las etapas son
      // independientes a propósito, así que esto achica la ventana, no la
      // elimina: el panel igual tiene que renderizar con gracia un typeId
      // irresoluble.
      ['categorías de vehículo', () => this.pullVehicleCategories()],
      ['tipos de vehículo', () => this.pullVehicleTypes()],
      ['catálogo de vehículos', () => this.pullVehicles()],
      ['tarifas', () => this.pullRates()],
      ['métodos de pago', () => this.pullPaymentMethods()],
      ['cajas', () => this.pullCashSessions()],
      ['ingresos', () => this.pullEntries()],
      ['detecciones', () => this.pullLprDetectionEvents()],
      ['imágenes de detecciones', () => this.pushLprDetectionEventImages()],
      ['pagos', () => this.pullPaymentTransactions()],
      ['facturas', () => this.pullInvoices()],
      // VA ÚLTIMA, y en particular DESPUÉS del push: si corriera antes, las
      // altas creadas offline que salen en este mismo ciclo todavía no serían
      // conocidas por el servidor y las leería como fantasmas.
      [
        'reconciliación de catálogos',
        () => this.reconcileCatalogs(options.forceReconcile ?? false),
      ],
    ];

    const failures: SyncFailure[] = [];

    for (const [label, run] of stages) {
      try {
        await run();
      } catch (error) {
        failures.push({ stage: label, error });
        console.error(`[sync] Falló la etapa "${label}"`, error);
      }
    }

    if (failures.length > 0) {
      throw new SyncError(failures);
    }
  }
}

export const syncService = new SyncService();
