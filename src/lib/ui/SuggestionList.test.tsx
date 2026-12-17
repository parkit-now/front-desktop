// @vitest-environment happy-dom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SuggestionList } from './SuggestionList';
import { useEscapeKey } from './useEscapeKey';
import { useSuggestionNavigation } from './useSuggestionNavigation';

type Item = { id: string; disabled?: boolean };

const ITEMS: Item[] = [
  { id: 'uno' },
  { id: 'dos', disabled: true },
  { id: 'tres' },
];

function Harness({
  items = ITEMS,
  autoHighlight,
  onSelect,
  onDialogEscape,
}: {
  items?: Item[];
  autoHighlight?: boolean;
  onSelect: (item: Item) => void;
  onDialogEscape: () => void;
}) {
  // Un diálogo abajo, como el del formulario de fichas.
  useEscapeKey(onDialogEscape);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(true);
  const nav = useSuggestionNavigation({
    listId: 'list',
    items,
    open,
    onClose: () => setOpen(false),
    onSelect,
    isDisabled: (item) => Boolean(item.disabled),
    autoHighlight,
  });
  return (
    <>
      <input
        ref={inputRef}
        onKeyDown={(event) => {
          nav.handleKeyDown(event);
        }}
        {...nav.comboboxProps}
      />
      <SuggestionList
        id="list"
        anchorRef={inputRef}
        open={open}
        items={items}
        highlightedIndex={nav.highlightedIndex}
        onHighlight={nav.setHighlightedIndex}
        getKey={(item) => item.id}
        isDisabled={(item) => Boolean(item.disabled)}
        renderItem={(item) => item.id}
        onSelect={onSelect}
      />
    </>
  );
}

let container: HTMLDivElement;
let root: Root;
const onSelect = vi.fn();
const onDialogEscape = vi.fn();

async function render(props: Partial<Parameters<typeof Harness>[0]> = {}) {
  await act(() =>
    Promise.resolve(
      root.render(
        <Harness
          onSelect={onSelect}
          onDialogEscape={onDialogEscape}
          {...props}
        />,
      ),
    ),
  );
}

function input(): HTMLInputElement {
  return container.querySelector('input')!;
}

function options(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}

async function press(key: string): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
  });
  await act(() => Promise.resolve(input().dispatchEvent(event)));
  return event;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  onSelect.mockReset();
  onDialogEscape.mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => Promise.resolve(root.unmount()));
  container.remove();
  document.body.innerHTML = '';
});

describe('SuggestionList + useSuggestionNavigation', () => {
  it('expone roles ARIA de combobox y listbox', async () => {
    await render();
    const listbox = document.querySelector('[role="listbox"]')!;
    expect(listbox.id).toBe('list');
    expect(input().getAttribute('role')).toBe('combobox');
    expect(input().getAttribute('aria-expanded')).toBe('true');
    expect(input().getAttribute('aria-controls')).toBe('list');
    expect(input().getAttribute('aria-activedescendant')).toBe(options()[0].id);
    expect(options()[1].getAttribute('aria-disabled')).toBe('true');
    expect(options()[1].classList).toContain('vehicle-suggestion--disabled');
  });

  it('las flechas saltean los deshabilitados y Enter elige el resaltado', async () => {
    await render();
    await press('ArrowDown');
    expect(options()[2].getAttribute('aria-selected')).toBe('true');
    await press('ArrowUp');
    expect(options()[0].getAttribute('aria-selected')).toBe('true');
    await press('ArrowDown');
    const enter = await press('Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(onSelect).toHaveBeenCalledWith({ id: 'tres' });
  });

  it('Tab también elige', async () => {
    await render();
    await press('Tab');
    expect(onSelect).toHaveBeenCalledWith({ id: 'uno' });
  });

  it('un deshabilitado no se elige con el mouse', async () => {
    await render();
    await act(() =>
      Promise.resolve(
        options()[1].dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true }),
        ),
      ),
    );
    expect(onSelect).not.toHaveBeenCalled();
    await act(() =>
      Promise.resolve(
        options()[2].dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true }),
        ),
      ),
    );
    expect(onSelect).toHaveBeenCalledWith({ id: 'tres' });
  });

  it('Escape cierra solo la lista, no el diálogo de abajo', async () => {
    await render();
    await press('Escape');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(input().getAttribute('aria-expanded')).toBe('false');
    expect(onDialogEscape).not.toHaveBeenCalled();

    // Con la lista cerrada, Escape vuelve a ser del diálogo.
    await press('Escape');
    expect(onDialogEscape).toHaveBeenCalledOnce();
  });

  it('sin autoHighlight, Enter no elige nada hasta moverse con las flechas', async () => {
    await render({ autoHighlight: false });
    expect(input().getAttribute('aria-activedescendant')).toBeNull();
    const enter = await press('Enter');
    expect(enter.defaultPrevented).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
    await press('ArrowDown');
    await press('Enter');
    expect(onSelect).toHaveBeenCalledWith({ id: 'uno' });
  });
});
