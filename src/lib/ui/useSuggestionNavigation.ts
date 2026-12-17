import { useEffect, useState, type KeyboardEvent } from 'react';
import { suggestionOptionId } from './SuggestionList';

/**
 * Teclado de una lista de sugerencias colgada de un input.
 *
 * Es el comportamiento que estaba copiado en cada campo del formulario de
 * ingreso, más Escape y ARIA:
 *
 * - Flechas: mueven el resaltado, salteando los ítems deshabilitados.
 * - Enter / Tab: eligen el resaltado.
 * - Escape: cierra la lista. Se marca con `preventDefault`, y así el listener
 *   global de `useEscapeKey` no cierra también el diálogo de abajo (mismo
 *   mecanismo que `AppSelect`).
 * - El resaltado vuelve al primer ítem elegible cuando cambia `resetKey`
 *   (normalmente, el texto del input). Con `autoHighlight: false` arranca sin
 *   resaltado: Enter no elige nada hasta que el operador baja con las flechas.
 *   Es para listas donde elegir sin querer es caro (la patente).
 *
 * `handleKeyDown` devuelve `true` si consumió la tecla. Si devuelve `false`, la
 * lista estaba cerrada o la tecla no le corresponde, y el campo sigue con su
 * propia lógica (validar, pasar al campo siguiente).
 */
export interface SuggestionNavigationOptions<T> {
  listId: string;
  items: readonly T[];
  open: boolean;
  onClose: () => void;
  onSelect: (item: T) => void;
  isDisabled?: (item: T) => boolean;
  resetKey?: unknown;
  /** Resaltar solo el primer ítem elegible. Default `true`. */
  autoHighlight?: boolean;
}

export interface SuggestionNavigation {
  highlightedIndex: number;
  setHighlightedIndex: (index: number) => void;
  handleKeyDown: (event: KeyboardEvent<HTMLInputElement>) => boolean;
  /** Atributos ARIA para el input (`role="combobox"` y compañía). */
  comboboxProps: {
    role: 'combobox';
    'aria-autocomplete': 'list';
    'aria-expanded': boolean;
    'aria-controls': string;
    'aria-activedescendant': string | undefined;
  };
}

function firstEnabled<T>(
  items: readonly T[],
  isDisabled?: (item: T) => boolean,
): number {
  if (!isDisabled) return items.length > 0 ? 0 : -1;
  return items.findIndex((item) => !isDisabled(item));
}

/** Siguiente índice elegible en `direction`, o `from` si no hay. */
function step<T>(
  items: readonly T[],
  from: number,
  direction: 1 | -1,
  isDisabled?: (item: T) => boolean,
): number {
  for (
    let index = from + direction;
    index >= 0 && index < items.length;
    index += direction
  ) {
    if (!isDisabled?.(items[index])) return index;
  }
  return from;
}

export function useSuggestionNavigation<T>({
  listId,
  items,
  open,
  onClose,
  onSelect,
  isDisabled,
  resetKey,
  autoHighlight = true,
}: SuggestionNavigationOptions<T>): SuggestionNavigation {
  const initialIndex = (): number =>
    autoHighlight ? firstEnabled(items, isDisabled) : -1;
  const [highlightedIndex, setHighlightedIndex] = useState(initialIndex);

  // Con otro texto (u otra lista) el resaltado vuelve arriba.
  useEffect(() => {
    setHighlightedIndex(initialIndex());
    // `items` cambia de identidad en cada render: lo que importa es el texto.
  }, [resetKey, items.length]);

  const visible = open && items.length > 0;
  const current =
    highlightedIndex >= 0 &&
    highlightedIndex < items.length &&
    !isDisabled?.(items[highlightedIndex])
      ? highlightedIndex
      : -1;

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): boolean {
    if (!visible) return false;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        const from =
          current >= 0 ? current : direction === 1 ? -1 : items.length;
        setHighlightedIndex(step(items, from, direction, isDisabled));
        return true;
      }
      case 'Escape':
        event.preventDefault();
        onClose();
        return true;
      case 'Enter':
      case 'Tab':
        if (current < 0) return false;
        event.preventDefault();
        onSelect(items[current]);
        return true;
      default:
        return false;
    }
  }

  return {
    highlightedIndex: current,
    setHighlightedIndex,
    handleKeyDown,
    comboboxProps: {
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': visible,
      'aria-controls': listId,
      'aria-activedescendant':
        visible && current >= 0
          ? suggestionOptionId(listId, current)
          : undefined,
    },
  };
}
