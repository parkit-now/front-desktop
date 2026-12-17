import { useId, useMemo, useRef, useState } from 'react';
import type { ArcaTaxCondition, InvoiceReceiverDto } from '../../lib/api/arca';
import type { LocalClient } from '../../lib/db/localDb';
import { SuggestionList } from '../../lib/ui/SuggestionList';
import { useSuggestionNavigation } from '../../lib/ui/useSuggestionNavigation';
import {
  describeTaxpayerLookup,
  formatCuit,
  consumerFinalLetter,
  isValidCuit,
  normalizeCuit,
  type ReceiverChoice,
} from './invoiceUtils';
import type { InvoiceReceiverState } from './useInvoiceReceiver';

export const PLATE_CUITS_GROUP = 'Clientes de esta patente';
export const OTHER_CUITS_GROUP = 'Otros CUIT facturados';
const OTHER_CUITS_LIMIT = 8;

export type CuitOption = {
  cuit: string;
  label: string | null;
  group: typeof PLATE_CUITS_GROUP | typeof OTHER_CUITS_GROUP;
};

/**
 * Las opciones de CUIT: primero los clientes de la patente (el último
 * facturado arriba) y, debajo, los demás CUIT ya facturados del
 * estacionamiento. Con texto, solo las que contienen esos dígitos.
 */
export function cuitOptions(
  plateClients: readonly LocalClient[],
  receivers: readonly InvoiceReceiverDto[],
  query: string,
): CuitOption[] {
  const digits = normalizeCuit(query);
  const matches = (cuit: string) => !digits || cuit.includes(digits);
  const seen = new Set<string>();
  const own: CuitOption[] = [];
  for (const client of plateClients) {
    if (!client.cuit || !isValidCuit(client.cuit) || seen.has(client.cuit))
      continue;
    seen.add(client.cuit);
    if (matches(client.cuit))
      own.push({
        cuit: client.cuit,
        label: client.name,
        group: PLATE_CUITS_GROUP,
      });
  }
  const others: CuitOption[] = [];
  for (const receiver of receivers) {
    if (seen.has(receiver.cuit) || !matches(receiver.cuit)) continue;
    seen.add(receiver.cuit);
    others.push({
      cuit: receiver.cuit,
      label: receiver.razonSocial ?? null,
      group: OTHER_CUITS_GROUP,
    });
    if (others.length >= OTHER_CUITS_LIMIT) break;
  }
  return [...own, ...others];
}

interface Props {
  receiver: InvoiceReceiverState;
  /** Condición IVA de la playa: decide la letra a consumidor final. */
  emitter: ArcaTaxCondition | null | undefined;
  isOnline: boolean;
  disabled?: boolean;
  /** `false` cuando ya hay un título arriba (el panel «Emitir factura»). */
  showLabel?: boolean;
}

const OPTIONS: readonly { value: ReceiverChoice; label: string }[] = [
  { value: 'final', label: 'Consumidor Final' },
  { value: 'cuit', label: 'Con CUIT' },
];

/**
 * A quién se factura: consumidor final (la de siempre) o el CUIT que da el
 * cliente. La letra no se elige: con CUIT la decide el padrón de ARCA (A si
 * la playa es RI y el cliente RI o monotributista) y se muestra abajo antes
 * de confirmar. Sin conexión no se puede consultar el padrón: sólo consumidor
 * final.
 */
export function InvoiceReceiverChooser({
  receiver,
  emitter,
  isOnline,
  disabled,
  showLabel = true,
}: Props) {
  const labelId = useId();
  const listId = useId();
  const errorId = useId();
  const cuitRef = useRef<HTMLInputElement>(null);
  // Al abrir se muestran todas las opciones, aunque ya haya un CUIT
  // propuesto: lo que filtra es lo que el operador tipea después.
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const options = useMemo(
    () =>
      open
        ? cuitOptions(receiver.plateClients, receiver.suggestions, query)
        : [],
    [open, receiver.plateClients, receiver.suggestions, query],
  );
  const pick = (option: CuitOption) => {
    receiver.setCuit(option.cuit);
    setOpen(false);
  };
  const nav = useSuggestionNavigation({
    listId,
    items: options,
    open,
    onClose: () => setOpen(false),
    onSelect: pick,
    resetKey: query,
    // Enter sigue confirmando lo tipeado: elegir es con flechas o clic.
    autoHighlight: false,
  });
  const consumerLetter = consumerFinalLetter(emitter);
  const notice =
    receiver.choice === 'cuit' && !receiver.visibleCuitError
      ? describeTaxpayerLookup(receiver.lookup)
      : null;

  return (
    // El selector a todo el ancho y, sólo con CUIT, el campo abajo: a
    // consumidor final no queda ningún hueco.
    <div className="form-field exit-invoice-choice">
      {showLabel ? (
        <span className="form-label" id={labelId}>
          Factura
        </span>
      ) : null}
      <div
        className="exit-invoice-segments"
        role="radiogroup"
        aria-labelledby={showLabel ? labelId : undefined}
        aria-label={showLabel ? undefined : 'Receptor de la factura'}
      >
        {OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={receiver.choice === option.value}
            className={receiver.choice === option.value ? 'active' : undefined}
            onClick={() => receiver.setChoice(option.value)}
            disabled={disabled || (option.value === 'cuit' && !isOnline)}
          >
            {option.value === 'final' && emitter
              ? `${option.label} (Factura ${consumerLetter})`
              : option.label}
          </button>
        ))}
      </div>
      {!isOnline ? (
        <p className="exit-field-hint">
          Sin conexión no se consulta ARCA: se factura a consumidor final.
        </p>
      ) : null}
      {receiver.resolvingSuggestion ? (
        <p className="exit-field-hint" role="status">
          Consultando datos del pagador...
        </p>
      ) : null}
      {receiver.suggestionUnavailable ? (
        <p className="exit-field-hint is-warning" role="status">
          No se pudo obtener un CUIT verificado de Mercado Pago. Revisá el
          receptor antes de confirmar.
        </p>
      ) : null}
      {receiver.source === 'mercadopago' && receiver.choice === 'cuit' ? (
        <p className="exit-field-hint">Mercado Pago</p>
      ) : null}
      {receiver.choice === 'cuit' &&
      receiver.ready &&
      receiver.cuitToSend === undefined ? (
        <p className="exit-field-hint is-warning" role="status">
          Para continuar, corregí el CUIT o elegí Consumidor Final.
        </p>
      ) : null}
      {receiver.choice === 'cuit' ? (
        <>
          <input
            ref={cuitRef}
            type="text"
            inputMode="numeric"
            placeholder="CUIT del cliente (con o sin guiones)"
            aria-label="CUIT del cliente"
            value={receiver.cuit}
            maxLength={13}
            onChange={(e) => {
              receiver.setCuit(e.target.value);
              setQuery(e.target.value);
              setOpen(true);
            }}
            onFocus={() => {
              setQuery('');
              setOpen(true);
            }}
            onClick={() => setOpen(true)}
            onBlur={() => {
              setOpen(false);
              receiver.markTouched();
            }}
            onKeyDown={(event) => {
              if (nav.handleKeyDown(event)) return;
              if (
                !open &&
                (event.key === 'ArrowDown' || event.key === 'ArrowUp')
              ) {
                event.preventDefault();
                setQuery('');
                setOpen(true);
              }
            }}
            disabled={disabled}
            autoFocus
            autoComplete="off"
            {...nav.comboboxProps}
            aria-invalid={receiver.visibleCuitError ? true : undefined}
            aria-describedby={receiver.visibleCuitError ? errorId : undefined}
            className={
              receiver.visibleCuitError
                ? 'exit-invoice-cuit input-error'
                : 'exit-invoice-cuit'
            }
          />
          <SuggestionList
            id={listId}
            ariaLabel="CUIT sugeridos"
            anchorRef={cuitRef}
            items={options}
            open={open && !disabled}
            highlightedIndex={nav.highlightedIndex}
            getKey={(option) => option.cuit}
            getGroup={(option) => option.group}
            renderItem={(option) => (
              <span className="cuit-suggestion">
                <span className="cuit-suggestion__name">
                  {option.label || 'Sin nombre'}
                </span>
                <span className="cuit-suggestion__cuit">
                  {formatCuit(option.cuit)}
                </span>
              </span>
            )}
            onSelect={pick}
          />
          {receiver.visibleCuitError ? (
            <p id={errorId} className="exit-field-hint is-error">
              {receiver.visibleCuitError}
            </p>
          ) : null}
          {notice ? (
            <p
              className={`exit-invoice-lookup exit-invoice-notice--${notice.tone}`}
              role="status"
            >
              {notice.text}
              {notice.detail ? (
                <span className="exit-invoice-detail">{notice.detail}</span>
              ) : null}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
