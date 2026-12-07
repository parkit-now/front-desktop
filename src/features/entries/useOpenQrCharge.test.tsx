// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PaymentIntentDto } from '../../lib/api/payment-intents';
import { useOpenQrCharge } from './useOpenQrCharge';

const mock = vi.hoisted(() => ({
  listOpen: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('../../lib/api/payment-intents', () => ({
  listOpenPaymentIntents: mock.listOpen,
  cancelPaymentIntent: mock.cancel,
}));

const waiting: PaymentIntentDto = {
  id: 'intent-id',
  tenantId: 'tenant-id',
  entryId: 'entry-id',
  status: 'pending',
  amount: 4000,
  createdAt: '2026-12-04T18:30:00.000Z',
  updatedAt: '2026-12-04T18:30:00.000Z',
  expiresAt: '2026-12-04T18:35:00.000Z',
};

let root: Root;
let container: HTMLDivElement;
let state: ReturnType<typeof useOpenQrCharge>;

function Harness({ isOnline = true, enabled = true }) {
  state = useOpenQrCharge({
    tenantId: 'tenant-id',
    accessToken: 'token',
    isOnline,
    enabled,
  });
  return null;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks();
  mock.listOpen.mockResolvedValue([]);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => Promise.resolve(root.unmount()));
  container.remove();
});

it('trae el cobro que esta esperando', async () => {
  mock.listOpen.mockResolvedValue([waiting]);
  await act(() => Promise.resolve(root.render(<Harness />)));

  expect(state.charge).toEqual(waiting);
});

it('sin conexion no consulta ni muestra nada', async () => {
  mock.listOpen.mockResolvedValue([waiting]);
  await act(() => Promise.resolve(root.render(<Harness isOnline={false} />)));

  expect(state.charge).toBeNull();
  expect(mock.listOpen).not.toHaveBeenCalled();
});

it('cancelar lo saca de la vista', async () => {
  mock.listOpen.mockResolvedValue([waiting]);
  mock.cancel.mockResolvedValue({ ...waiting, status: 'canceled' });
  await act(() => Promise.resolve(root.render(<Harness />)));

  let ok = false;
  await act(async () => {
    ok = await state.cancel();
  });

  expect(ok).toBe(true);
  expect(state.charge).toBeNull();
  expect(mock.cancel).toHaveBeenCalledWith({
    tenantId: 'tenant-id',
    id: 'intent-id',
    bearer: 'token',
  });
});

it('si el cancel falla relee en vez de asumir que se cancelo', async () => {
  // El cliente puede haber pagado justo antes del click. Dar por cancelado un
  // cobro que se aprobo seria perder plata que entro de verdad.
  mock.listOpen.mockResolvedValue([waiting]);
  mock.cancel.mockRejectedValue(new Error('conflict'));
  await act(() => Promise.resolve(root.render(<Harness />)));

  let ok = true;
  await act(async () => {
    ok = await state.cancel();
  });

  expect(ok).toBe(false);
  // Se volvio a consultar: lo que se muestra sale del servidor, no del click.
  expect(mock.listOpen.mock.calls.length).toBeGreaterThan(1);
});
