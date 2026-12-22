// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CameraPanel } from './CameraPanel';

vi.mock('./CameraSettingsPanel', () => ({
  CameraSettingsPanel: () => <div data-testid="camera-settings" />,
}));
vi.mock('./useCameraStatus', () => ({
  useCameraStatus: () => ({ camera: 'ok' }),
}));
vi.mock('./MjpegImage', () => ({
  MjpegImage: () => <img data-testid="camera-stream" alt="" />,
}));

const container = document.createElement('div');
document.body.append(container);
const root = createRoot(container);
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function render(settingsOpen: boolean): Promise<void> {
  await act(() =>
    Promise.resolve(
      root.render(
        <CameraPanel
          tenantId="centro"
          accessToken="token"
          settingsOpen={settingsOpen}
        />,
      ),
    ),
  );
}

afterEach(async () => {
  await act(() => Promise.resolve(root.render(null)));
});

describe('CameraPanel', () => {
  // Los ajustes son de cualquier miembro, operador incluido: si la cámara
  // falla con el dueño ausente, el operador la tiene que poder reconfigurar.
  // El panel no recibe el rol: abrir los ajustes alcanza para verlos.
  it('con los ajustes abiertos muestra la configuración, sin pedir rol', async () => {
    await render(true);

    expect(
      container.querySelector('[data-testid="camera-settings"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="camera-stream"]')).toBeNull();
  });

  it('con los ajustes cerrados muestra el video', async () => {
    await render(false);

    expect(
      container.querySelector('[data-testid="camera-stream"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="camera-settings"]'),
    ).toBeNull();
  });
});
