import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, FolderOpen, X } from 'lucide-react';
import QRCode from 'qrcode';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  closeEntry,
  type InvoiceSummaryDto,
  type PaymentLineDto,
} from '../../lib/api/entries';
import { translateApiError } from '../../lib/api/translate';
import { getInvoiceDocument } from '../../lib/api/arca';
import {
  localDb,
  type LocalEntry,
  type LocalPaymentTransaction,
} from '../../lib/db/localDb';
import { enqueuePendingOp } from '../../lib/sync/enqueue';
import { syncService } from '../../lib/sync/SyncService';
import { useNetwork } from '../../lib/network/NetworkContext';
import { useToast } from '../../lib/notifications/ToastProvider';
import { formatArs, formatArgentinaDateTime } from '../../lib/format/argentina';
import {
  describeReceiptPrintFailure,
  printReceipt,
  type ReceiptData,
} from '../../lib/print/receipt';
import { ConfirmDialog } from '../../lib/ui/ConfirmDialog';
import { useEscapeKey } from '../../lib/ui/useEscapeKey';
import { PaymentMethodSelect } from './PaymentMethodSelect';
import { MercadoPagoQrPanel } from './MercadoPagoQrPanel';
import { useMercadoPagoIntent } from './useMercadoPagoIntent';
import {
  canIssueAfterCharge,
  describeInvoiceResult,
  describeIssueConfirmation,
  expectedLetter,
  invoicePdfFileName,
  type InvoiceNotice,
} from './invoiceUtils';
import { InvoiceReceiverChooser } from './InvoiceReceiverChooser';
import {
  eligibleInvoicePaymentIds,
  InvoicePaymentSelector,
} from './InvoicePaymentSelector';
import { toArcaEmitter, useArcaEmitterState } from './useArcaEmitter';
import {
  InvoiceAccountSelector,
  invoiceAccountLabel,
} from './InvoiceAccountSelector';
import { useInvoiceReceiver } from './useInvoiceReceiver';
import { useInvoiceConfirmation } from './useInvoiceConfirmation';
import { ClientContact } from '../clients/ClientContact';
import { renderInvoiceHtml } from './invoiceDocument';
import { saveInvoicePdf } from './saveInvoicePdf';
import {
  INVOICE_HISTORY_REFRESH_WARNING,
  refreshInvoiceHistory,
} from './invoiceHistory';
import {
  computeChange,
  exitPaymentAmount,
  formatDuration,
  isCashCovered,
  generateUuidV7,
  isCashMethod,
  isMercadoPagoMethod,
  qrChargeBlockReason,
  QR_BLOCK_MESSAGES,
  type StayPrices,
} from './entryUtils';
import { sortByName } from '../payment-methods/paymentMethodUtils';
import {
  arrivalChipText,
  exitBreakdown,
  exitCharge,
  formatMinutes,
  formatOutsideTime,
  formatTime,
  prepaidOf,
  reservationCode,
} from './reservationUtils';

/** Cada cuánto se recalcula el sugerido con el modal abierto. */
const TICK_MS = 15_000;

interface Props {
  actorRole?: 'admin' | 'owner' | 'operator' | null;
  entry: LocalEntry;
  tenantId: string;
  accessToken: string;
  parkingName?: string | null;
  parkingAddress?: string | null;
  parkingCuit?: string | null;
  onClose: () => void;
}

export function ExitModal({
  actorRole = null,
  entry,
  tenantId,
  accessToken,
  parkingName = null,
  parkingAddress = null,
  parkingCuit = null,
  onClose,
}: Props) {
  const { showToast } = useToast();
  const { isOnline } = useNetwork();

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const prices: StayPrices = useMemo(
    () => ({
      hour: parseFloat(entry.rateSnapshotHourPriceArs ?? '') || 0,
      fraction: parseFloat(entry.rateSnapshotFractionPriceArs ?? '') || 0,
      mediaEstadia:
        parseFloat(entry.rateSnapshotMediaEstadiaPriceArs ?? '') || 0,
      stay: parseFloat(entry.rateSnapshotStayPriceArs ?? '') || 0,
    }),
    [
      entry.rateSnapshotFractionPriceArs,
      entry.rateSnapshotHourPriceArs,
      entry.rateSnapshotMediaEstadiaPriceArs,
      entry.rateSnapshotStayPriceArs,
    ],
  );

  // Entró con reserva: ya pagó por Mercado Pago y se cobra sólo el excedente,
  // `max(estadía − prepago, 0)` (fase 6). Sin reserva, `prepaid` es null y el
  // cobro es la estadía entera, como siempre.
  const prepaid = prepaidOf(entry);
  const charge = useMemo(
    () =>
      exitCharge({
        enteredAt: entry.enteredAt,
        leftAt: new Date(nowMs).toISOString(),
        prices,
        prepaid,
      }),
    [entry.enteredAt, nowMs, prices, prepaid],
  );
  const suggested = charge.due;
  // La franja sale de la foto de reservas de la caja, si la tenemos.
  const reservation = useLiveQuery(
    () =>
      entry.reservationId
        ? localDb.reservations.get(entry.reservationId)
        : undefined,
    [entry.reservationId],
  );
  // Fase 6c: desglose de la franja reservada y del tiempo fuera de ella (llegó
  // antes, se pasó). Sólo con la foto de la reserva; sin ella queda el resumen.
  const breakdown = useMemo(
    () =>
      reservation
        ? exitBreakdown({
            enteredAt: entry.enteredAt,
            leftAt: new Date(nowMs).toISOString(),
            reservationEntryAt: reservation.entryAt,
            reservationExitAt: reservation.exitAt,
          })
        : null,
    [reservation, entry.enteredAt, nowMs],
  );

  const [amount, setAmount] = useState(
    suggested > 0 ? suggested.toFixed(2) : '',
  );
  const [amountEdited, setAmountEdited] = useState(false);

  useEffect(() => {
    if (amountEdited) return;
    setAmount(suggested > 0 ? suggested.toFixed(2) : '');
  }, [amountEdited, suggested]);
  const [received, setReceived] = useState('');
  const [receivedEdited, setReceivedEdited] = useState(false);
  const [splitEnabled, setSplitEnabled] = useState(false);
  const [selectedPmId, setSelectedPmId] = useState('');
  const [splitAmounts, setSplitAmounts] = useState<Record<string, string>>({});
  const [selectedInvoicePmIds, setSelectedInvoicePmIds] = useState<
    string[] | null
  >(null);
  const [closedPayments, setClosedPayments] = useState<PaymentLineDto[]>([]);
  const [selectedClosedPaymentIds, setSelectedClosedPaymentIds] = useState<
    string[] | null
  >(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [cancelingOnClose, setCancelingOnClose] = useState(false);
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  const [printingReceipt, setPrintingReceipt] = useState(false);
  const [invoiceNotice, setInvoiceNotice] = useState<InvoiceNotice | null>(
    null,
  );
  // El receptor: consumidor final o el CUIT que dicta el cliente (la letra la
  // decide el padrón). Lo mismo sirve para el cobro y para «Emitir factura».
  const {
    emitter: primaryEmitter,
    status: emitterStatus,
    accounts: configuredAccounts,
  } = useArcaEmitterState(tenantId, accessToken, isOnline);
  const [lastInvoice, setLastInvoice] = useState<InvoiceSummaryDto | null>(
    null,
  );
  const accounts = configuredAccounts ?? [];
  const [accountChoice, setAccountChoice] = useState<string>();
  const accountId =
    accountChoice ??
    lastInvoice?.arcaAccountId ??
    accounts.find(
      (item) =>
        item.role === 'primary' &&
        ['linked', 'cert_expired'].includes(item.status),
    )?.id;
  const account = accounts.find((item) => item.id === accountId);
  const emitter = account
    ? toArcaEmitter(account)
    : accountId
      ? null
      : primaryEmitter;
  const emitterLocked = Boolean(
    lastInvoice &&
    (lastInvoice.status === 'issued' ||
      lastInvoice.status === 'issuing' ||
      lastInvoice.cbteNro != null),
  );
  const canSelectAccount = actorRole === 'owner' || actorRole === 'admin';
  const invoicingPaused = emitter?.certExpired ?? false;
  const offersReceiver = emitter !== null && !invoicingPaused;
  const [pdfBusy, setPdfBusy] = useState<'save' | 'folder' | null>(null);
  const [savedPdf, setSavedPdf] = useState<{
    invoiceId: string;
    path: string;
  } | null>(null);
  const [issuePanelOpen, setIssuePanelOpen] = useState(false);
  const confirmation = useInvoiceConfirmation({
    tenantId,
    entryId: entry.id,
    bearer: accessToken,
  });
  const issuing = confirmation.busy;

  const enabledPms = useLiveQuery(
    () =>
      localDb.paymentMethods
        .where('tenantId')
        .equals(tenantId)
        .filter((pm) => pm.enabled)
        .toArray()
        .then(sortByName),
    [tenantId],
  );

  const activeSession = useLiveQuery(
    () =>
      localDb.cashSessions
        .where('tenantId')
        .equals(tenantId)
        .filter((s) => !s.closedAt)
        .first(),
    [tenantId],
  );

  // Pre-select default PM if none is selected yet
  const pms = enabledPms ?? [];
  const defaultPm = pms.find((pm) => pm.isDefault) ?? pms[0];
  const effectivePmId = selectedPmId || defaultPm?.id || '';
  const effectivePm = pms.find((pm) => pm.id === effectivePmId);

  /**
   * Los medios que SÍ se pueden partir en un cobro dividido.
   *
   * El QR queda afuera: Mercado Pago crea UNA orden por estadía, así que no
   * hay a qué atar su línea dentro de un split. Ver `qrChargeBlockReason`.
   *
   * Todo lo que calcula el cobro dividido tiene que salir de acá y no de
   * `pms`, o un importe cargado en la fila del QR se cuela igual: en el total,
   * en las opciones de factura y en las líneas que se envían.
   */
  const splittablePms = pms.filter((pm) => !isMercadoPagoMethod(pm));

  const splitTotal = splittablePms.reduce((sum, pm) => {
    const v = parseFloat(splitAmounts[pm.id]?.replace(',', '.') || '0');
    return sum + (Number.isFinite(v) ? v : 0);
  }, 0);

  const parsedAmount = parseFloat(amount.replace(',', '.'));
  const amountToCharge =
    Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : 0;
  // La reserva cubre toda la estadía: se cierra sin cobro (sin medio de pago,
  // sin efectivo y sin QR). Si el operador carga un monto, vuelve el cobro
  // normal.
  const closesWithoutCharge =
    prepaid !== null && !splitEnabled && amountToCharge <= 0;
  const parsedReceived = parseFloat(received.replace(',', '.'));
  const receivedAmount =
    Number.isFinite(parsedReceived) && parsedReceived > 0 ? parsedReceived : 0;

  // Cash collection shows received + change only for the cash method on a
  // single-method payment; split or non-cash methods are charged exactly.
  const isCash =
    !splitEnabled &&
    !closesWithoutCharge &&
    !!effectivePm &&
    isCashMethod(effectivePm.type, effectivePm.name);

  useEffect(() => {
    if (!isCash || receivedEdited) return;
    setReceived(amountToCharge > 0 ? amountToCharge.toFixed(2) : '');
  }, [amountToCharge, isCash, receivedEdited]);

  const change = computeChange(amountToCharge, receivedAmount);
  const shortfall = Math.max(0, amountToCharge - receivedAmount);
  const receivedEntered = received.trim() !== '';

  // Result-block state for the cash flow (traffic-light UX):
  //   short  → received below the charge (alert, blocks confirm)
  //   over   → change to give back (success)
  //   exact  → exact amount or not entered yet (neutral)
  // EPSILON guards against float noise on 2-decimal amounts.
  const EPSILON = 0.005;
  const cashState =
    receivedEntered && shortfall > EPSILON
      ? 'short'
      : change > EPSILON
        ? 'over'
        : 'exact';

  const mpIntent = useMercadoPagoIntent({
    tenantId,
    accessToken,
    entryId: entry.id,
    amount: amountToCharge,
    isOnline,
  });
  const qrApproved = mpIntent.intent?.status === 'approved';
  const qrPaymentMethod = pms.find((pm) => isMercadoPagoMethod(pm));

  /**
   * Hay un cobro esperando a que el cliente escanee.
   *
   * Mientras viva, el cartel del mostrador está comprometido con ESE importe:
   * el próximo que escanee paga el monto de este auto, y ningún otro vehículo
   * puede cobrarse por QR. Por eso cerrar la ventana no puede ser un gesto
   * descuidado ni dejarlo colgado en silencio, que es lo que pasaba antes.
   *
   * El acreditado NO cuenta acá: ese es plata que ya entró y el operario
   * tiene que poder aplicarla al cerrar, no cancelarla.
   */
  const qrWaiting =
    mpIntent.intent !== null &&
    (mpIntent.intent.status === 'created' ||
      mpIntent.intent.status === 'pending');

  /**
   * Cerrar con un cobro esperando: se cancela, pero se pregunta antes.
   *
   * Las dos mitades son inseparables. Cancelar sin preguntar convertiría un
   * Escape de más en perder el QR con el cliente escaneando; preguntar sin
   * cancelar deja el cartel armado con el importe de un auto que ya se fue.
   */
  const requestClose = useCallback(() => {
    if (saving) return;
    if (qrWaiting) {
      setConfirmingClose(true);
      return;
    }
    onClose();
  }, [onClose, qrWaiting, saving]);

  // Escape cierra, pero no mientras hay un cobro esperando: ahí el cierre pasa
  // por el botón, que pregunta. Un roce de teclado no puede cancelar un QR que
  // el cliente está por escanear.
  useEscapeKey(requestClose, !saving && !qrWaiting);

  const closeAndCancelQr = useCallback(async () => {
    setCancelingOnClose(true);
    try {
      // `cancel()` relee el intento antes de dar nada por hecho: si el cliente
      // pagó justo en este segundo, el cobro no se pierde.
      await mpIntent.cancel();
    } finally {
      setCancelingOnClose(false);
      setConfirmingClose(false);
      onClose();
    }
  }, [mpIntent, onClose]);

  const splitInvoiceOptions = splitEnabled
    ? splittablePms
        .map((pm) => ({
          id: pm.id,
          name: pm.name,
          amount: parseFloat(splitAmounts[pm.id]?.replace(',', '.') || '0'),
          disabled: pm.invoiceMode === 'none',
        }))
        .filter((option) => Number.isFinite(option.amount) && option.amount > 0)
    : [];
  const eligibleSplitIds = eligibleInvoicePaymentIds(splitInvoiceOptions);
  const validInvoicePmIds = (selectedInvoicePmIds ?? eligibleSplitIds).filter(
    (id) => eligibleSplitIds.includes(id),
  );
  const activeInvoicePmIds =
    validInvoicePmIds.length > 0 ? validInvoicePmIds : eligibleSplitIds;
  const closedInvoiceOptions = closedPayments.map((payment) => ({
    id: payment.id,
    name: payment.paymentMethodName,
    amount: payment.amount,
    disabled:
      pms.find((pm) => pm.id === payment.paymentMethodId)?.invoiceMode ===
      'none',
  }));
  const eligibleClosedIds = eligibleInvoicePaymentIds(closedInvoiceOptions);
  const validClosedIds = (
    selectedClosedPaymentIds ??
    (lastInvoice?.selectedPaymentIds?.length
      ? lastInvoice.selectedPaymentIds
      : eligibleClosedIds)
  ).filter((id) => eligibleClosedIds.includes(id));
  const activeClosedIds =
    validClosedIds.length > 0 ? validClosedIds : eligibleClosedIds;

  // El receptor se elige sólo si el cobro factura solo (todos los medios en
  // Automática): con un medio Manual se elige al emitir después.
  const selectedModes = splitEnabled
    ? pms
        .filter((pm) => activeInvoicePmIds.includes(pm.id))
        .map((pm) => pm.invoiceMode)
    : qrApproved
      ? qrPaymentMethod
        ? [qrPaymentMethod.invoiceMode]
        : []
      : effectivePm
        ? [effectivePm.invoiceMode]
        : [];
  const invoicesOnCharge =
    selectedModes.length > 0 && selectedModes.every((mode) => mode === 'auto');
  const showInvoiceChooser =
    (offersReceiver || (qrApproved && emitterStatus === 'error')) &&
    invoicesOnCharge &&
    (qrApproved || !closesWithoutCharge);
  const qrConfigurationPending =
    qrApproved && (enabledPms === undefined || emitterStatus === 'loading');
  const showPausedNotice =
    invoicingPaused && selectedModes.some((mode) => mode !== 'none');

  // En efectivo hay que cargar lo que entregó el cliente, y tiene que cubrir
  // el total (justo o con vuelto). Con CUIT, hay que esperar al padrón.
  const cashCovered = isCashCovered(amountToCharge, receivedAmount);

  // ── Cobro con QR de Mercado Pago ──────────────────────────────────────────
  // Sólo en cobro de un solo medio: repartir una estadía entre QR y efectivo
  // exigiría atar una línea del split a un intento, y hoy el backend crea UN
  // intento por estadía. Ver el reporte de la feature.
  const isMpQr =
    !splitEnabled && !closesWithoutCharge && isMercadoPagoMethod(effectivePm);

  // Las dos precondiciones (hay red, y la estadía existe del lado del
  // servidor) viven en `entryUtils` para poder testearlas sin React.
  const qrBlockReason = qrChargeBlockReason({
    isOnline,
    entrySyncSeq: entry.syncSeq,
  });

  const receiver = useInvoiceReceiver({
    tenantId,
    accessToken,
    isOnline,
    plate: entry.plate,
    entryId: entry.id,
    paymentIntentId: qrApproved && !receipt ? mpIntent.intent?.id : undefined,
    suggestionEnabled:
      issuePanelOpen || (showInvoiceChooser && qrApproved && !receipt),
    frozen: saving || confirmation.busy || confirmation.snapshot !== null,
    arcaAccountId: accountId,
  });
  const letter = expectedLetter({
    emitter: emitter?.condicionIva,
    choice: receiver.choice,
    lookup: receiver.lookup,
  });
  const canConfirm =
    (!isCash || cashCovered) && !(showInvoiceChooser && !receiver.ready);
  const qrReceiverReady =
    receiver.ready &&
    (receiver.choice !== 'cuit' || receiver.cuitToSend !== undefined);
  const invoiceReceiverCuit = showInvoiceChooser
    ? receiver.cuitToSend
    : undefined;

  // El error del POST sale por el mismo canal que el resto de la app: un toast
  // con el texto de `translateApiError`. Ahí es donde el 409 de caja ocupada
  // se convierte en "hay un cobro con QR en curso, esperá a que termine".
  const { errorMessage: mpErrorMessage } = mpIntent;
  useEffect(() => {
    if (!mpErrorMessage) return;
    showToast({ message: mpErrorMessage, kind: 'error' });
  }, [mpErrorMessage, showToast]);

  /**
   * Cortar en el CLICK y no en el submit, igual que el botón de cerrar caja.
   *
   * El medio se sigue viendo y se sigue pudiendo tocar: un ítem gris no
   * explica por qué no anda, y encima no es focusable ni lo anuncian los
   * lectores de pantalla (ver AGENTS.md). Lo que hacemos es no mover la
   * selección — el operario queda parado sobre un medio con el que SÍ puede
   * cobrar — y decirle en el toast qué pasó y qué hacer.
   */
  function handlePaymentMethodChange(id: string): void {
    const picked = pms.find((pm) => pm.id === id);
    if (isMercadoPagoMethod(picked) && qrBlockReason) {
      showToast({ message: QR_BLOCK_MESSAGES[qrBlockReason], kind: 'error' });
      return;
    }
    setSelectedPmId(id);
  }

  /**
   * El gate se vuelve a chequear ACÁ y no sólo al elegir el medio.
   *
   * El QR puede llegar preseleccionado sin que nadie lo haya tocado: si es el
   * medio predeterminado, o si es el único habilitado, `effectivePm` lo agarra
   * solo. Sin este chequeo, un equipo sin red entra al modal ya parado sobre
   * "Cobrar con QR" y el click sale igual, para morir en un error de red que
   * no explica nada.
   */
  function handleStartQr(): void {
    if (qrBlockReason) {
      showToast({ message: QR_BLOCK_MESSAGES[qrBlockReason], kind: 'error' });
      return;
    }
    void mpIntent.start();
  }

  // Split mode: compare the entered total against the amount to charge so the
  // operator sees what's left to cover (advisory, does not block confirm).
  const splitRemaining = amountToCharge - splitTotal;
  const splitState =
    !splitEnabled || amountToCharge <= 0
      ? 'exact'
      : splitRemaining > EPSILON
        ? 'short'
        : splitRemaining < -EPSILON
          ? 'over'
          : 'exact';

  /**
   * @param paymentIntentId Cobro con QR ya acreditado que hay que aplicar.
   *   Viaja DENTRO de la línea de pago (`payments[].paymentIntentId`), no al
   *   nivel raíz: es el contrato acordado con el cierre de estadía, porque lo
   *   que el intento respalda es UNA línea del cobro y no el egreso entero.
   */
  async function handleConfirm(paymentIntentId?: string): Promise<void> {
    if (
      savingRef.current ||
      (paymentIntentId && qrConfigurationPending) ||
      (showInvoiceChooser &&
        !(paymentIntentId ? qrReceiverReady : receiver.ready))
    )
      return;
    const qrIntent =
      paymentIntentId &&
      mpIntent.intent?.id === paymentIntentId &&
      mpIntent.intent.status === 'approved'
        ? mpIntent.intent
        : null;
    if (
      paymentIntentId &&
      (!qrIntent || !isOnline || !qrPaymentMethod || splitEnabled)
    ) {
      showToast({
        message:
          'No se pudo verificar el cobro QR acreditado. Volvé a abrir el egreso con conexión.',
        kind: 'error',
      });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    const leftAt = new Date().toISOString();
    const cashSessionId = entry.cashSessionId ?? activeSession?.id;
    const paymentMethod = qrIntent ? qrPaymentMethod : effectivePm;

    let amountPaid: number | undefined;
    // El SNAPSHOT del medio de pago: id, nombre Y tipo. Los tres se copian
    // acá, al cobrar, y no se vuelven a tocar: el método puede renombrarse o
    // borrarse después, y ni el comprobante ni el arqueo pueden cambiar por
    // eso. El `type` es el que el cierre de caja usa para saber qué plata
    // quedó en el cajón.
    //
    // `paymentIntentId` viaja acá adentro y lo TIPA el DTO generado: hasta que
    // corrió `sync-types` esto era una declaración local, y como `payments` es
    // una variable (no un object literal pasado inline) el excess-property
    // checking de TS no aplicaba — el campo se mandaba sin que nada lo
    // verificara. Ahora sí lo verifica el contrato.
    let payments: PaymentLineDto[] | undefined;
    let issuedOnCharge = false;

    if (splitEnabled) {
      const lines = splittablePms
        .map((pm) => {
          const v = parseFloat(splitAmounts[pm.id]?.replace(',', '.') || '0');
          return { pm, v: Number.isFinite(v) ? v : 0 };
        })
        .filter(({ v }) => v > 0)
        .map(({ pm, v }) => ({
          id: generateUuidV7(),
          paymentMethodId: pm.id,
          paymentMethodName: pm.name,
          paymentMethodType: pm.type,
          amount: v,
        }));

      if (lines.length > 0) {
        payments = lines;
        amountPaid = lines.reduce((s, l) => s + l.amount, 0);
      }
    } else {
      const paidAmount = exitPaymentAmount(amount, qrIntent?.amount);
      // Cubierto por la reserva: se cierra con $0 cobrado y sin líneas de
      // pago (una línea de $0 ensuciaría el arqueo).
      amountPaid = paidAmount ?? (closesWithoutCharge ? 0 : undefined);
      if (paymentMethod && amountPaid !== undefined && amountPaid > 0) {
        payments = [
          {
            id: generateUuidV7(),
            paymentMethodId: paymentMethod.id,
            paymentMethodName: paymentMethod.name,
            paymentMethodType: paymentMethod.type,
            amount: amountPaid,
            paymentIntentId,
          },
        ];
      }
    }

    const lineModes = (payments ?? []).map(
      (p) => pms.find((pm) => pm.id === p.paymentMethodId)?.invoiceMode,
    );
    const invoicePaymentIds =
      splitEnabled && (payments?.length ?? 0) > 1
        ? payments
            ?.filter((payment) =>
              activeInvoicePmIds.includes(payment.paymentMethodId ?? ''),
            )
            .map((payment) => payment.id)
        : undefined;

    try {
      if (isOnline) {
        const result = await closeEntry({
          tenantId,
          entryId: entry.id,
          expectedVersion: entry.version,
          bearer: accessToken,
          body: {
            leftAt,
            amountPaid,
            cashSessionId,
            payments,
            ...(invoicePaymentIds?.length ? { invoicePaymentIds } : {}),
            ...(accountId ? { arcaAccountId: accountId } : {}),
            invoiceReceiverCuit,
          },
        });
        setLastInvoice(result.invoice ?? null);
        setClosedPayments(payments ?? []);
        setSelectedClosedPaymentIds(invoicePaymentIds ?? null);
        issuedOnCharge = result.invoice?.status === 'issued';
        const txs: LocalPaymentTransaction[] = (payments ?? []).map((p) => ({
          id: p.id,
          tenantId,
          entryId: entry.id,
          cashSessionId,
          paymentMethodId: p.paymentMethodId,
          paymentMethodName: p.paymentMethodName,
          paymentMethodType: p.paymentMethodType,
          amount: p.amount,
          version: 1,
          syncSeq: 0,
          updatedAt: leftAt,
        }));
        await localDb.transaction(
          'rw',
          localDb.entries,
          localDb.paymentTransactions,
          async () => {
            await localDb.entries.update(entry.id, {
              leftAt: result.leftAt ?? undefined,
              amountPaid:
                result.amountPaid !== null
                  ? String(result.amountPaid)
                  : undefined,
              version: result.version,
              syncSeq: result.syncSeq,
              updatedAt: result.updatedAt,
            });
            if (txs.length > 0) {
              await localDb.paymentTransactions.bulkPut(txs);
            }
          },
        );
        // La factura se emite en el mismo request del cierre; si ARCA falló,
        // el egreso igual quedó registrado y acá sólo se avisa.
        setInvoiceNotice(
          describeInvoiceResult({
            invoice: result.invoice,
            offline: false,
            lineModes,
          }),
        );
      } else {
        const txs: LocalPaymentTransaction[] = (payments ?? []).map((p) => ({
          id: p.id,
          tenantId,
          entryId: entry.id,
          cashSessionId,
          paymentMethodId: p.paymentMethodId,
          paymentMethodName: p.paymentMethodName,
          paymentMethodType: p.paymentMethodType,
          amount: p.amount,
          version: 1,
          syncSeq: 0,
          updatedAt: leftAt,
        }));

        await localDb.transaction(
          'rw',
          localDb.entries,
          localDb.paymentTransactions,
          localDb.pendingOps,
          async () => {
            await localDb.entries.update(entry.id, {
              leftAt,
              amountPaid:
                amountPaid !== undefined ? String(amountPaid) : undefined,
              version: entry.version + 1,
              updatedAt: leftAt,
            });
            if (txs.length > 0) {
              await localDb.paymentTransactions.bulkPut(txs);
            }
            await enqueuePendingOp({
              entityType: 'entry',
              operation: 'update',
              tenantId,
              entityId: entry.id,
              payload: {
                expectedVersion: entry.version,
                body: {
                  leftAt,
                  amountPaid,
                  cashSessionId,
                  payments,
                  ...(invoicePaymentIds?.length ? { invoicePaymentIds } : {}),
                  ...(accountId ? { arcaAccountId: accountId } : {}),
                  invoiceReceiverCuit,
                },
              },
              status: 'pending',
            });
          },
        );
        setInvoiceNotice(
          describeInvoiceResult({
            invoice: undefined,
            offline: true,
            lineModes,
          }),
        );
        setClosedPayments(payments ?? []);
        setSelectedClosedPaymentIds(invoicePaymentIds ?? null);
      }

      showToast({
        message: isOnline
          ? `Egreso registrado: ${entry.plate}`
          : `Egreso guardado localmente: ${entry.plate}`,
        kind: 'success',
      });
      setReceipt({
        tenantId,
        parkingName,
        parkingAddress,
        parkingCuit,
        plate: entry.plate,
        ticketNumber: entry.ticketNumber ?? undefined,
        amountDue: amountPaid ?? 0,
        received: isCash && !qrIntent ? receivedAmount : undefined,
        change: isCash && !qrIntent ? change : undefined,
        paymentMethodName: splitEnabled
          ? 'Varios medios'
          : (paymentMethod?.name ?? ''),
        enteredAt: entry.enteredAt,
        leftAt,
      });
      if (
        isOnline &&
        !(await refreshInvoiceHistory({ tenantId, bearer: accessToken }))
      ) {
        showToast({ message: INVOICE_HISTORY_REFRESH_WARNING, kind: 'info' });
      }
      if (isOnline && issuedOnCharge)
        void syncService.pullClients().catch(() => undefined);
    } catch (error) {
      showToast({ message: translateApiError(error), kind: 'error' });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function handlePrintReceipt(): Promise<void> {
    if (!receipt || printingReceipt) return;
    setPrintingReceipt(true);
    try {
      const outcome = await printReceipt(receipt);
      if (!outcome.ok) {
        showToast({
          message: describeReceiptPrintFailure(outcome),
          kind: 'error',
        });
      }
    } finally {
      setPrintingReceipt(false);
    }
  }

  /**
   * «Emitir factura» después del cobro: medio en Manual, o un intento que no
   * salió (por ejemplo, un CUIT que ARCA no tiene). La estadía tiene que
   * existir en el servidor, así que sólo con red.
   */
  async function handleIssue(): Promise<void> {
    if (!isOnline) {
      showToast({
        message: 'Necesitás conexión para emitir la factura.',
        kind: 'error',
      });
      return;
    }
    if (!receiver.ready) {
      receiver.markTouched();
      return;
    }
    await confirmation.confirm((invoice) => {
      setLastInvoice(invoice);
      setInvoiceNotice(
        describeInvoiceResult({ invoice, offline: false, lineModes: [] }),
      );
      if (invoice.status === 'issued') setIssuePanelOpen(false);
      if (invoice.status === 'issued')
        void syncService.pullClients().catch(() => undefined);
    });
  }

  async function downloadInvoicePdf(): Promise<void> {
    if (!lastInvoice || lastInvoice.status !== 'issued' || pdfBusy) return;
    setPdfBusy('save');
    try {
      const document = await getInvoiceDocument({
        tenantId,
        invoiceId: lastInvoice.id,
        bearer: accessToken,
      });
      const qr = await QRCode.toDataURL(document.qrUrl, {
        width: 200,
        margin: 0,
        errorCorrectionLevel: 'M',
      });
      const saved = await saveInvoicePdf(
        invoicePdfFileName({ plate: entry.plate, ...lastInvoice }),
        renderInvoiceHtml(document, qr),
      );
      if (saved) {
        setSavedPdf({ invoiceId: lastInvoice.id, path: saved });
        showToast({ message: 'PDF guardado.', kind: 'success' });
      }
    } catch (error) {
      showToast({ message: translateApiError(error), kind: 'error' });
    } finally {
      setPdfBusy(null);
    }
  }

  async function showPdfInFolder(): Promise<void> {
    const desktop = window.parkitDesktop;
    if (
      !savedPdf ||
      savedPdf.invoiceId !== lastInvoice?.id ||
      !desktop?.showSavedFileInFolder ||
      pdfBusy
    )
      return;
    setPdfBusy('folder');
    try {
      const result = await desktop.showSavedFileInFolder(savedPdf.path);
      if (!result.ok) throw new Error('show-file-failed');
    } catch {
      showToast({
        message: 'No se pudo encontrar o abrir el PDF guardado.',
        kind: 'error',
      });
    } finally {
      setPdfBusy(null);
    }
  }

  return (
    <div
      className="rate-dialog-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <section
        className="rate-dialog exit-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="exit-modal-title"
      >
        <header className="rate-dialog-header">
          <div>
            <p className="rate-dialog-kicker">Egreso</p>
            <h3 id="exit-modal-title">{entry.plate}</h3>
            {entry.vehicleBrand || entry.vehicleModel ? (
              <p className="exit-vehicle-name">
                {[entry.vehicleBrand, entry.vehicleModel]
                  .filter(Boolean)
                  .join(' ')}
              </p>
            ) : null}
            {entry.color ? <p className="muted">{entry.color}</p> : null}
            {entry.ticketNumber != null ? (
              <p className="muted">Ticket #{entry.ticketNumber}</p>
            ) : null}
          </div>
          <button
            type="button"
            className="rate-dialog-close"
            onClick={requestClose}
            disabled={saving}
            aria-label="Cerrar"
          >
            <X size={18} />
          </button>
        </header>

        {receipt ? (
          <div className="exit-receipt">
            <div className="exit-modal-info exit-receipt-summary">
              <div className="exit-info-row">
                <span className="muted">Cobrado</span>
                <span className="exit-receipt-total">
                  {formatArs(receipt.amountDue)}
                </span>
              </div>
              <div className="exit-info-row">
                <span className="muted">Medio</span>
                <span>{receipt.paymentMethodName}</span>
              </div>
              {receipt.received !== undefined ? (
                <>
                  <div className="exit-info-row">
                    <span className="muted">Recibido</span>
                    <span>{formatArs(receipt.received)}</span>
                  </div>
                  <div className="exit-info-row">
                    <span className="muted">Vuelto</span>
                    <span className="exit-change-amount">
                      {formatArs(receipt.change ?? 0)}
                    </span>
                  </div>
                </>
              ) : null}
              {invoiceNotice ? (
                <div className="exit-info-row exit-info-row--invoice">
                  <span className="muted">Factura</span>
                  <span
                    className={`exit-invoice-notice exit-invoice-notice--${invoiceNotice.tone}`}
                    role={invoiceNotice.tone === 'warning' ? 'alert' : 'status'}
                  >
                    {invoiceNotice.text}
                    {invoiceNotice.detail ? (
                      <span className="exit-invoice-detail">
                        {invoiceNotice.detail}
                      </span>
                    ) : null}
                  </span>
                </div>
              ) : null}
              {lastInvoice?.emisorCuit ? (
                <div className="exit-info-row">
                  <span className="muted">Emisor</span>
                  <span>
                    {lastInvoice.emisorRazonSocial ?? ''} · CUIT{' '}
                    {lastInvoice.emisorCuit}
                  </span>
                </div>
              ) : null}
            </div>

            {lastInvoice?.status === 'issued' ? (
              <>
                <ClientContact
                  tenantId={tenantId}
                  plate={entry.plate}
                  receiverCuit={
                    lastInvoice.receptorDocTipo === 80
                      ? lastInvoice.receptorDocNro
                      : null
                  }
                />
                <div className="exit-receipt-pdf-actions">
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={pdfBusy !== null}
                    onClick={() => void downloadInvoicePdf()}
                  >
                    <Download size={16} />
                    {pdfBusy === 'save' ? 'Preparando PDF...' : 'Descargar PDF'}
                  </button>
                  {savedPdf &&
                  savedPdf.invoiceId === lastInvoice.id &&
                  window.parkitDesktop?.showSavedFileInFolder ? (
                    <button
                      type="button"
                      className="ghost-button"
                      title="Mostrar PDF en carpeta"
                      aria-label="Mostrar PDF en carpeta"
                      aria-busy={pdfBusy === 'folder'}
                      disabled={pdfBusy !== null}
                      onClick={() => void showPdfInFolder()}
                    >
                      <FolderOpen size={18} />
                    </button>
                  ) : null}
                </div>
              </>
            ) : null}

            {issuePanelOpen ? (
              // El panel reemplaza a los botones del comprobante: mientras se
              // elige la factura, la única salida es emitir o volver.
              <div className="exit-issue-panel">
                <p className="exit-issue-title">Emitir factura</p>
                {canSelectAccount &&
                (accounts.length > 1 || (accountId && !account)) ? (
                  <InvoiceAccountSelector
                    accounts={accounts}
                    value={accountId}
                    disabled={
                      issuing || emitterLocked || confirmation.snapshot !== null
                    }
                    onChange={setAccountChoice}
                  />
                ) : null}
                {closedInvoiceOptions.length > 1 &&
                eligibleClosedIds.length > 0 ? (
                  <InvoicePaymentSelector
                    options={closedInvoiceOptions}
                    selectedIds={activeClosedIds}
                    onChange={setSelectedClosedPaymentIds}
                    disabled={issuing}
                  />
                ) : null}
                <InvoiceReceiverChooser
                  receiver={receiver}
                  emitter={emitter?.condicionIva}
                  isOnline={isOnline}
                  disabled={issuing}
                  showLabel={false}
                />
                <div className="rate-dialog-actions">
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => setIssuePanelOpen(false)}
                    disabled={issuing}
                  >
                    Volver
                  </button>
                  <button
                    type="button"
                    className="primary-button compact"
                    onClick={() =>
                      void confirmation.open({
                        letter,
                        cuit: receiver.cuitToSend,
                        receiverName: receiver.receiverName,
                        arcaAccountId: accountId,
                        issuerLabel: account
                          ? invoiceAccountLabel(account)
                          : undefined,
                        ...(closedInvoiceOptions.length > 1
                          ? { invoicePaymentIds: activeClosedIds }
                          : {}),
                      })
                    }
                    disabled={issuing || !receiver.ready}
                  >
                    {letter ? `Emitir Factura ${letter}` : 'Emitir factura'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="rate-dialog-actions">
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => void handlePrintReceipt()}
                  disabled={printingReceipt}
                >
                  {printingReceipt ? 'Imprimiendo...' : 'Comprobante no fiscal'}
                </button>
                {!invoicingPaused &&
                canIssueAfterCharge(lastInvoice, selectedModes) ? (
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={issuing}
                    onClick={() => setIssuePanelOpen(true)}
                  >
                    {issuing ? 'Emitiendo...' : 'Emitir factura'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="primary-button compact"
                  onClick={requestClose}
                >
                  Cerrar
                </button>
              </div>
            )}

            {confirmation.snapshot ? (
              <ConfirmDialog
                open
                {...describeIssueConfirmation({
                  ...confirmation.snapshot,
                  amount: formatArs(confirmation.snapshot.amount),
                })}
                isPending={issuing}
                onCancel={confirmation.close}
                onConfirm={handleIssue}
              />
            ) : null}
          </div>
        ) : mpIntent.intent && mpIntent.view ? (
          <MercadoPagoQrPanel
            // El monto es el CONGELADO en el intento, no el del input: si el
            // operario tocara el campo con el QR ya generado, mostrarle el
            // nuevo sería decirle que el cliente va a ver un importe que no es
            // el que Mercado Pago tiene cargado.
            amount={mpIntent.intent.amount}
            view={mpIntent.view}
            secondsLeft={mpIntent.secondsLeft}
            isCanceling={mpIntent.isCanceling}
            isConfirming={saving}
            confirmDisabled={
              !isOnline ||
              qrConfigurationPending ||
              (showInvoiceChooser && !qrReceiverReady)
            }
            confirmLabel={
              qrApproved &&
              showInvoiceChooser &&
              receiver.cuitToSend === undefined
                ? 'Confirmar como consumidor final'
                : undefined
            }
            onCancel={() => void mpIntent.cancel()}
            onRetry={handleStartQr}
            onUseAnotherMethod={mpIntent.reset}
            onConfirm={() => void handleConfirm(mpIntent.intent?.id)}
          >
            {qrApproved && showInvoiceChooser ? (
              <>
                {canSelectAccount && accounts.length > 1 ? (
                  <InvoiceAccountSelector
                    accounts={accounts}
                    value={accountId}
                    disabled={saving}
                    onChange={setAccountChoice}
                  />
                ) : null}
                <InvoiceReceiverChooser
                  receiver={receiver}
                  emitter={emitter?.condicionIva}
                  isOnline={isOnline}
                  disabled={saving}
                />
              </>
            ) : null}
          </MercadoPagoQrPanel>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              // Con QR el cobro no se confirma acá: primero hay que generar la
              // orden y esperar a que el cliente pague. Sin este corte, un
              // Enter en el campo del monto cerraría la estadía como si ya
              // estuviera cobrada.
              if (isMpQr) return;
              if (saving || !canConfirm) return;
              void handleConfirm();
            }}
          >
            <div className="exit-modal-info">
              <div className="exit-info-row">
                <span className="muted">Ingresó</span>
                <span>{formatArgentinaDateTime(entry.enteredAt)}</span>
              </div>
              <div className="exit-info-row">
                <span className="muted">Tiempo</span>
                <span className="exit-duration">
                  {formatDuration(entry.enteredAt)}
                </span>
              </div>
              {entry.rateSnapshotName ? (
                <>
                  <div className="exit-info-row">
                    <span className="muted">Tarifa</span>
                    <span>{entry.rateSnapshotName}</span>
                  </div>
                  <div className="exit-info-row exit-rate-breakdown">
                    <span className="muted">Precios</span>
                    <span className="exit-rate-breakdown-value">
                      Hora {formatArs(prices.hour)} · Fracción{' '}
                      {formatArs(prices.fraction)}
                      {/* Una tarifa vieja no tiene escalón de 12h: mostrarlo en
                          $0 haría pensar que la media estadía es gratis. */}
                      {prices.mediaEstadia > 0
                        ? ` · Media estadía ${formatArs(prices.mediaEstadia)}`
                        : ''}{' '}
                      · Estadía {formatArs(prices.stay)}
                    </span>
                  </div>
                </>
              ) : null}
              {prepaid !== null ? (
                <>
                  <div className="exit-reservation">
                    <div className="exit-reservation__head">
                      <strong>
                        Reserva{' '}
                        {entry.reservationId
                          ? reservationCode(entry.reservationId)
                          : ''}
                      </strong>
                      <span className="reservation-pill reservation-pill--brand">
                        Prepaga
                      </span>
                    </div>
                    {reservation && breakdown ? (
                      <span className="exit-reservation__slot">
                        Reservó {formatTime(reservation.entryAt)} –{' '}
                        {formatTime(reservation.exitAt)} (
                        {formatMinutes(breakdown.reservedMinutes)})
                      </span>
                    ) : null}
                    {reservation && arrivalChipText(reservation) ? (
                      <span className="reservation-pill reservation-pill--warn exit-reservation__flag">
                        {arrivalChipText(reservation)}
                      </span>
                    ) : null}
                  </div>
                  <div className="exit-charge" role="group" aria-label="Cobro">
                    <p className="exit-charge__label">Cobro</p>
                    {breakdown && formatOutsideTime(breakdown) ? (
                      <div className="exit-charge__row">
                        <span className="muted">
                          Tiempo fuera de la reserva
                        </span>
                        <span>{formatOutsideTime(breakdown)}</span>
                      </div>
                    ) : null}
                    <div className="exit-charge__row">
                      <span className="muted">Estadía total</span>
                      <span className="exit-charge__amount">
                        {formatArs(charge.stayTotal)}
                      </span>
                    </div>
                    <div className="exit-charge__row">
                      <span className="muted">Prepagado por la reserva</span>
                      <span className="exit-charge__amount">
                        − {formatArs(prepaid)}
                      </span>
                    </div>
                    <div className="exit-charge__row exit-charge__row--total">
                      <span>A cobrar</span>
                      <span className="exit-charge__amount">
                        {formatArs(charge.due)}
                      </span>
                    </div>
                  </div>
                </>
              ) : null}
            </div>

            {/* Fila 1: cuánto y con qué. El medio se oculta al dividir el
                pago, porque cada línea del split ya dice el suyo. */}
            <div className="exit-pay-grid">
              <div className="form-field">
                <label className="form-label" htmlFor="exit-amount">
                  Monto a cobrar
                </label>
                <div className="exit-money-input">
                  <span className="exit-money-prefix" aria-hidden="true">
                    $
                  </span>
                  <input
                    id="exit-amount"
                    type="text"
                    inputMode="decimal"
                    placeholder="0,00"
                    className="exit-money-control"
                    value={amount}
                    onChange={(e) => {
                      setAmountEdited(true);
                      setAmount(e.target.value);
                    }}
                    autoFocus
                  />
                </div>
                {prepaid !== null ? (
                  <p className="exit-field-hint">
                    {charge.coveredByReservation
                      ? 'La reserva cubre toda la estadía: se cierra sin cobro.'
                      : `Excedente sobre la reserva: ${formatArs(suggested)}`}
                  </p>
                ) : suggested > 0 ? (
                  <p className="exit-field-hint">
                    Sugerido: {formatArs(suggested)}
                  </p>
                ) : null}
              </div>

              {!splitEnabled && !closesWithoutCharge && pms.length > 0 ? (
                <div className="form-field">
                  <span className="form-label">Medio de pago</span>
                  <PaymentMethodSelect
                    options={pms}
                    value={effectivePmId}
                    onChange={handlePaymentMethodChange}
                    ariaLabel="Medio de pago"
                  />
                  {isMpQr ? (
                    <p className="exit-field-hint">
                      El cliente escanea el QR del mostrador: el importe le
                      aparece solo.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>

            {splittablePms.length > 1 && !closesWithoutCharge ? (
              <label className="exit-split-toggle">
                <input
                  type="checkbox"
                  checked={splitEnabled}
                  onChange={(e) => setSplitEnabled(e.target.checked)}
                />
                <span>Dividir pago entre varios medios</span>
              </label>
            ) : null}

            {splitEnabled ? (
              <div className="exit-split">
                {/* `splittablePms` y no `pms`: el QR no aparece acá. Cobra
                    el total de la estadía y Mercado Pago crea una sola orden
                    por auto, así que una fila suya sólo podría confundir. */}
                {splittablePms.map((pm) => (
                  <div key={pm.id} className="exit-split-row">
                    <span className="exit-split-name">{pm.name}</span>
                    <div className="exit-money-input exit-money-input--compact">
                      <span className="exit-money-prefix" aria-hidden="true">
                        $
                      </span>
                      <input
                        type="text"
                        inputMode="decimal"
                        placeholder="0,00"
                        className="exit-money-control"
                        aria-label={`Monto en ${pm.name}`}
                        value={splitAmounts[pm.id] ?? ''}
                        onChange={(e) =>
                          setSplitAmounts((prev) => ({
                            ...prev,
                            [pm.id]: e.target.value,
                          }))
                        }
                      />
                    </div>
                  </div>
                ))}

                <div
                  className="exit-split-summary"
                  role="status"
                  aria-live="polite"
                >
                  <div className="exit-split-summary-row">
                    <span className="muted">Total ingresado</span>
                    <span className="exit-split-total">
                      {formatArs(splitTotal)}
                    </span>
                  </div>
                  {amountToCharge > 0 ? (
                    <div
                      className={`exit-split-summary-row exit-split-status exit-split-status--${splitState}`}
                    >
                      <span>
                        {splitState === 'short'
                          ? 'Restante'
                          : splitState === 'over'
                            ? 'Excede'
                            : 'Cubre el monto'}
                      </span>
                      <span>{formatArs(Math.abs(splitRemaining))}</span>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* Fila 2: la factura, debajo del medio porque depende de él. */}
            {showInvoiceChooser && canSelectAccount && accounts.length > 1 ? (
              <InvoiceAccountSelector
                accounts={accounts}
                value={accountId}
                disabled={saving}
                onChange={setAccountChoice}
              />
            ) : null}
            {emitter &&
            splitInvoiceOptions.length > 1 &&
            eligibleSplitIds.length > 0 ? (
              <InvoicePaymentSelector
                options={splitInvoiceOptions}
                selectedIds={activeInvoicePmIds}
                onChange={setSelectedInvoicePmIds}
                disabled={saving}
              />
            ) : null}
            {showInvoiceChooser ? (
              <InvoiceReceiverChooser
                receiver={receiver}
                emitter={emitter?.condicionIva}
                isOnline={isOnline}
                disabled={saving}
              />
            ) : null}
            {showPausedNotice ? (
              <p className="exit-invoice-paused" role="status">
                Facturación pausada: el certificado de ARCA venció. Avisale al
                dueño.
              </p>
            ) : null}

            {/* Fila 3 (efectivo): lo que entregó el cliente y el vuelto, lado
                a lado y a la misma altura. */}
            {isCash ? (
              <div className="exit-pay-grid">
                <div className="form-field">
                  <label className="form-label" htmlFor="exit-received">
                    Recibido
                  </label>
                  <div className="exit-money-input">
                    <span className="exit-money-prefix" aria-hidden="true">
                      $
                    </span>
                    <input
                      id="exit-received"
                      type="text"
                      inputMode="decimal"
                      placeholder="0,00"
                      className="exit-money-control"
                      value={received}
                      onChange={(e) => {
                        setReceivedEdited(true);
                        setReceived(e.target.value);
                      }}
                      autoFocus
                    />
                  </div>
                  {!receivedEntered && amountToCharge > 0 ? (
                    <p className="exit-field-hint">
                      Ingresá lo que te entregó el cliente.
                    </p>
                  ) : null}
                </div>
                <div className="form-field">
                  <span className="form-label">
                    {cashState === 'short' ? 'Faltan' : 'Vuelto'}
                  </span>
                  <div
                    className={`exit-change exit-change--${cashState}`}
                    role="status"
                    aria-live="polite"
                  >
                    {formatArs(cashState === 'short' ? shortfall : change)}
                  </div>
                </div>
              </div>
            ) : null}

            <div className="rate-dialog-actions">
              <button
                type="button"
                className="ghost-button"
                onClick={requestClose}
                disabled={saving}
              >
                Cancelar
              </button>
              {isMpQr ? (
                <button
                  type="button"
                  className="primary-button compact"
                  onClick={handleStartQr}
                  // Sin monto no hay orden que encolar: el backend exige un
                  // importe positivo y el cliente no tendría qué pagar.
                  disabled={
                    mpIntent.isStarting ||
                    mpIntent.isRestoring ||
                    amountToCharge <= 0
                  }
                >
                  {mpIntent.isRestoring
                    ? 'Verificando cobros...'
                    : mpIntent.isStarting
                      ? 'Generando QR...'
                      : 'Cobrar con QR'}
                </button>
              ) : (
                <button
                  type="submit"
                  className="primary-button compact"
                  disabled={saving || !canConfirm}
                >
                  {saving
                    ? 'Confirmando...'
                    : closesWithoutCharge
                      ? 'Cerrar sin cobro'
                      : 'Confirmar cobro'}
                </button>
              )}
            </div>
          </form>
        )}
      </section>

      <ConfirmDialog
        open={confirmingClose}
        title="Hay un cobro con QR esperando"
        message={`Se generó un cobro por ${formatArs(amountToCharge)} y el cliente todavía no escaneó. Si lo dejás activo, el cartel del mostrador sigue armado con ese importe y lo paga el próximo que lo escanee. Al salir se cancela.`}
        confirmLabel="Cancelar el cobro y salir"
        cancelLabel="Seguir esperando"
        variant="warning"
        isPending={cancelingOnClose}
        onCancel={() => setConfirmingClose(false)}
        onConfirm={closeAndCancelQr}
      />
    </div>
  );
}
