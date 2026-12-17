import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

/**
 * Lista de sugerencias que cuelga de un input de texto (autocompletado).
 *
 * Antes había tres copias casi idénticas de este portal en el formulario de
 * ingreso (vehículo, color, tarifa) y una cuarta reutilizada en la ficha de
 * patente. Ninguna tenía roles ARIA, siempre abrían hacia abajo aunque no
 * hubiera lugar y quedaban flotando en su lugar al scrollear. Esta es la única
 * versión: el aspecto es el mismo (`.vehicle-suggestions`, compartido con
 * `AppSelect`) y el posicionamiento es el de `AppSelect`.
 *
 * Va en un portal a `document.body` para que ningún `overflow` de la tarjeta
 * la recorte. Se elige con `onMouseDown` + `preventDefault` para que el input
 * no pierda el foco antes de que llegue el click.
 *
 * El teclado vive en `useSuggestionNavigation`; este componente sólo dibuja.
 */
export interface SuggestionListProps<T> {
  /** id del listbox: el input lo referencia con `aria-controls`. */
  id: string;
  /** El input del que cuelga la lista. */
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  items: readonly T[];
  highlightedIndex: number;
  getKey: (item: T, index: number) => string;
  renderItem: (item: T, state: { highlighted: boolean }) => ReactNode;
  /** Clases extra por ítem (por ejemplo `vehicle-suggestion--brand`). */
  itemClassName?: (item: T) => string;
  /** Un ítem deshabilitado se ve pero no se puede elegir. */
  isDisabled?: (item: T) => boolean;
  onSelect: (item: T) => void;
  onHighlight?: (index: number) => void;
  ariaLabel?: string;
  /**
   * Agrupa los ítems: cuando cambia el grupo entre un ítem y el siguiente se
   * dibuja su título (y, desde el segundo, una división). Los ítems tienen que
   * venir ya ordenados por grupo.
   */
  getGroup?: (item: T) => string;
}

const GUTTER = 12;
const GAP = 4;
const MAX_HEIGHT = 260;
const ESTIMATED_ITEM_HEIGHT = 40;

/** id de la opción `index`, para `aria-activedescendant`. */
export function suggestionOptionId(listId: string, index: number): string {
  return `${listId}-option-${index}`;
}

export function SuggestionList<T>({
  id,
  anchorRef,
  open,
  items,
  highlightedIndex,
  getKey,
  renderItem,
  itemClassName,
  isDisabled,
  onSelect,
  onHighlight,
  ariaLabel,
  getGroup,
}: SuggestionListProps<T>) {
  const [style, setStyle] = useState<CSSProperties | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const visible = open && items.length > 0;

  function calcPosition(): void {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    // Si el campo se fue de la pantalla, una lista flotando sería un huérfano.
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setStyle(null);
      return;
    }
    const preferredHeight = Math.min(
      MAX_HEIGHT,
      items.length * ESTIMATED_ITEM_HEIGHT + 8,
    );
    const availableBelow = window.innerHeight - rect.bottom - GUTTER;
    const availableAbove = rect.top - GUTTER;
    const openUp =
      availableBelow < preferredHeight && availableAbove > availableBelow;
    const maxHeight = Math.max(
      80,
      Math.min(preferredHeight, openUp ? availableAbove : availableBelow),
    );
    setStyle({
      position: 'fixed',
      top: openUp ? rect.top - maxHeight - GAP : rect.bottom + GAP,
      left: rect.left,
      width: rect.width,
      maxHeight,
      zIndex: 200,
    });
  }

  useLayoutEffect(() => {
    if (visible) calcPosition();
    // calcPosition lee refs y el largo de la lista: basta con recalcular
    // cuando se abre o cambia la cantidad de ítems.
  }, [visible, items.length]);

  // Reacomodar con scroll o resize de la ventana. El scroll de la propia lista
  // se ignora: si no, scrollear las opciones la movería.
  useEffect(() => {
    if (!visible) return;
    function handleReposition(event: Event): void {
      if (
        event.target instanceof Node &&
        listRef.current?.contains(event.target)
      ) {
        return;
      }
      calcPosition();
    }
    window.addEventListener('scroll', handleReposition, true);
    window.addEventListener('resize', handleReposition);
    return () => {
      window.removeEventListener('scroll', handleReposition, true);
      window.removeEventListener('resize', handleReposition);
    };
  }, [visible, items.length]);

  useEffect(() => {
    if (!visible || highlightedIndex < 0) return;
    // Por id y no por posición: los títulos de grupo también son hijos.
    const item = document.getElementById(
      suggestionOptionId(id, highlightedIndex),
    );
    item?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIndex, visible, id]);

  if (!visible || !style) return null;

  return createPortal(
    <ul
      ref={listRef}
      id={id}
      role="listbox"
      aria-label={ariaLabel}
      className="vehicle-suggestions"
      style={style}
      data-popover-panel=""
    >
      {items.map((item, index) => {
        const highlighted = index === highlightedIndex;
        const disabled = isDisabled?.(item) ?? false;
        const group = getGroup?.(item);
        const startsGroup =
          group !== undefined &&
          (index === 0 || getGroup?.(items[index - 1]) !== group);
        return (
          <Fragment key={getKey(item, index)}>
            {startsGroup ? (
              <li
                role="presentation"
                className={`suggestion-group${index > 0 ? ' suggestion-group--divided' : ''}`}
              >
                {group}
              </li>
            ) : null}
            <li
              id={suggestionOptionId(id, index)}
              role="option"
              aria-selected={highlighted}
              aria-disabled={disabled || undefined}
              className={[
                'vehicle-suggestion',
                itemClassName?.(item) ?? 'vehicle-suggestion--model',
                highlighted ? 'vehicle-suggestion--highlighted' : '',
                disabled ? 'vehicle-suggestion--disabled' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onMouseEnter={() => {
                if (!disabled) onHighlight?.(index);
              }}
              onMouseDown={(event) => {
                // Que el input no pierda el foco antes del click.
                event.preventDefault();
                if (!disabled) onSelect(item);
              }}
            >
              {renderItem(item, { highlighted })}
            </li>
          </Fragment>
        );
      })}
    </ul>,
    document.body,
  );
}
