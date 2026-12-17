import { useId, useLayoutEffect, useRef, useState } from 'react';
import './clients.css';
import { PlateClientsPanel } from './PlateClientsPanel';
import { PlateProfilesPanel } from './PlateProfilesPanel';

type Props = { tenantId: string; accessToken: string; userId: string };

export function ClientsPanel({ tenantId, accessToken, userId }: Props) {
  const [tab, setTab] = useState<'billing' | 'vehicles'>('billing');
  const id = useId();
  const restoreTabFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreTabFocus.current) return;
    restoreTabFocus.current = false;
    document.getElementById(`${id}-${tab}`)?.focus();
  }, [id, tab]);
  const selectTab = (next: typeof tab) => {
    if (next === tab) {
      document.getElementById(`${id}-${next}`)?.focus();
      return;
    }
    restoreTabFocus.current = true;
    setTab(next);
  };
  const tabs = (
    <div
      className="segmented-control report-tabs clients-table-tabs"
      role="tablist"
      aria-label="Clientes"
    >
      {(
        [
          { value: 'billing', label: 'Facturación' },
          { value: 'vehicles', label: 'Vehículos' },
        ] as const
      ).map((item, index) => (
        <button
          key={item.value}
          type="button"
          role="tab"
          id={`${id}-${item.value}`}
          aria-controls={`${id}-panel`}
          aria-selected={tab === item.value}
          tabIndex={tab === item.value ? 0 : -1}
          className={tab === item.value ? 'active' : ''}
          onClick={() => selectTab(item.value)}
          onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key))
              return;
            event.preventDefault();
            const next =
              event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index;
            selectTab(next === 0 ? 'billing' : 'vehicles');
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
  return (
    <div className="clients-panel">
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`}>
        {tab === 'billing' ? (
          <PlateClientsPanel
            tenantId={tenantId}
            accessToken={accessToken}
            userId={userId}
            headerTabs={tabs}
          />
        ) : (
          <PlateProfilesPanel
            tenantId={tenantId}
            accessToken={accessToken}
            userId={userId}
            headerTabs={tabs}
          />
        )}
      </div>
    </div>
  );
}
