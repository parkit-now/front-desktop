// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingDetection } from './useCameraDetections';

const mock = vi.hoisted(() => ({ formProps: vi.fn() }));
vi.mock('../entries/EntryFormCore', () => ({
  EntryFormCore: (props: Record<string, unknown>) => {
    mock.formProps(props);
    return null;
  },
}));

import { AutoEntryCard } from './AutoEntryCard';

let container: HTMLDivElement;
let root: Root;

function detection(overrides: Partial<PendingDetection>): PendingDetection {
  return {
    id: 'event',
    confidence: 0.9,
    firstSeenAt: '2026-11-04T10:00:00Z',
    formatValid: true,
    qualityStatus: 'ok',
    normalizedText: 'AB123CD',
    displayPlate: 'AB 123 CD',
    bestCaptureId: null,
    ...overrides,
  } as PendingDetection;
}

async function render(value: PendingDetection) {
  await act(() =>
    Promise.resolve(
      root.render(
        <AutoEntryCard
          detection={value}
          tenantId="tenant"
          accessToken="token"
          onRegistered={vi.fn()}
          onDismiss={vi.fn()}
        />,
      ),
    ),
  );
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  mock.formProps.mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => Promise.resolve(root.unmount()));
  container.remove();
});

describe('AutoEntryCard: patente leída por la cámara', () => {
  it('con lectura confiable precarga la patente y deja completar la ficha', async () => {
    await render(detection({}));
    expect(mock.formProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        initialPlate: 'AB123CD',
        initialPlateNeedsReview: false,
      }),
    );
    expect(container.textContent).not.toContain('Verificar patente');
  });

  it('con lectura dudosa precarga la lectura parcial, marcada para revisar', async () => {
    await render(
      detection({
        qualityStatus: 'low_confidence',
        normalizedText: 'AB12',
        displayPlate: 'AB 12',
      }),
    );
    expect(mock.formProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        initialPlate: 'AB 12',
        initialPlateNeedsReview: true,
      }),
    );
    expect(container.textContent).toContain('Verificar patente');
  });
});
