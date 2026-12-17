import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { ColumnDef } from '@tanstack/react-table';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { createVehicleSearchModes, DataTable } from '../data-table';
import { PlateCell } from '../data-table/components/PlateCell';
import { localDb, type LocalClient } from '../../lib/db/localDb';
import { useNetwork } from '../../lib/network/NetworkContext';
import { useSync } from '../../lib/sync/SyncContext';
import { useToast } from '../../lib/notifications/ToastProvider';
import { translateApiError } from '../../lib/api/translate';
import { lookupTaxpayer } from '../../lib/api/arca';
import { ConfirmDialog } from '../../lib/ui/ConfirmDialog';
import { useEscapeKey } from '../../lib/ui/useEscapeKey';
import { formatCuit, normalizeCuit } from '../entries/invoiceUtils';
import { normalizeClientPlate } from './clientUtils';
import { mutateClient } from './clientMutations';
import {
  clientWithCuit,
  draftFromClient,
  emptyDraft,
  planPlateSave,
  validatePlateForm,
  type PlateClientDraft,
  type PlateSaveOp,
} from './plateClientForm';
import {
  clientsForPlate,
  groupClientsByPlate,
  type PlateClientGroup,
} from './plateClients';
import './clients.css';

type Props = {
  tenantId: string;
  accessToken: string;
  userId: string;
  headerTabs: ReactNode;
};

const SEARCH_MODES = createVehicleSearchModes<PlateClientGroup>({
  plate: (row) => row.plate,
  fields: [
    { id: 'name', label: 'Nombre', searchableKeys: ['names'] },
    { id: 'cuit', label: 'CUIT', searchableKeys: ['cuits'] },
    { id: 'email', label: 'Email', searchableKeys: ['emails'] },
    { id: 'phone', label: 'Teléfono', searchableKeys: ['phones'] },
  ],
});

const dateLabel = (date: string) =>
  date
    ? new Intl.DateTimeFormat('es-AR', {
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date(date))
    : '—';

/** Una línea por cliente de la patente, alineadas entre columnas. */
function Stack({
  clients,
  value,
}: {
  clients: readonly LocalClient[];
  value: (client: LocalClient) => ReactNode;
}) {
  return (
    <div className="client-stack">
      {clients.map((client) => (
        <span key={client.id}>{value(client) || '—'}</span>
      ))}
    </div>
  );
}

async function runOps(
  ops: readonly PlateSaveOp[],
  context: { tenantId: string; bearer: string; isOnline: boolean },
): Promise<void> {
  // De a una: cada mutación lleva su propia versión y su propia cola offline.
  for (const op of ops) {
    if (op.kind === 'create') await mutateClient({ ...context, body: op.body });
    else if (op.kind === 'update')
      await mutateClient({ ...context, row: op.row, body: op.body });
    else await mutateClient({ ...context, row: op.row, remove: true });
  }
}

/**
 * Pestaña Facturación de Clientes: una fila por patente con sus clientes. Una
 * patente puede tener varios (un auto compartido), cada uno con su CUIT,
 * nombre y contacto. Facturar a un CUIT nuevo lo agrega solo; acá el dueño los
 * edita, agrega o quita.
 */
export function PlateClientsPanel({
  tenantId,
  accessToken,
  userId,
  headerTabs,
}: Props) {
  const { isOnline } = useNetwork();
  const { triggerSync } = useSync();
  const { showToast } = useToast();
  const clients = useLiveQuery(
    () =>
      localDb.clients
        .where('tenantId')
        .equals(tenantId)
        .filter((row) => !row.deletedAt)
        .toArray(),
    [tenantId],
  );
  const groups = useMemo(
    () => (clients ? groupClientsByPlate(clients) : undefined),
    [clients],
  );

  const [open, setOpen] = useState(false);
  /** La patente que se edita; `null` al agregar una. */
  const [editing, setEditing] = useState<string | null>(null);
  const [plate, setPlate] = useState('');
  const [drafts, setDrafts] = useState<PlateClientDraft[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<PlateClientGroup | null>(null);

  const begin = useCallback((group?: PlateClientGroup) => {
    setEditing(group?.plate ?? null);
    setPlate(group?.plate ?? '');
    setDrafts(
      group
        ? group.clients.map((client) => draftFromClient(client))
        : [emptyDraft()],
    );
    setError(null);
    setOpen(true);
  }, []);

  const close = useCallback(() => {
    if (!busy) setOpen(false);
  }, [busy]);
  useEscapeKey(close, !busy, open && !deleting);

  const updateDraft = (key: string, patch: Partial<PlateClientDraft>) =>
    setDrafts((current) =>
      current.map((draft) =>
        draft.key === key ? { ...draft, ...patch } : draft,
      ),
    );

  /**
   * Al salir del CUIT: si ya es cliente (de otra patente) se usa esa ficha; si
   * no, y hay conexión, se busca el nombre en ARCA.
   */
  const resolveCuit = (draft: PlateClientDraft) => {
    const cuit = normalizeCuit(draft.cuit);
    if (cuit.length !== 11) return;
    const existing = clientWithCuit(clients ?? [], cuit);
    if (existing && existing.id !== draft.clientId && !draft.clientId) {
      updateDraft(draft.key, {
        clientId: existing.id,
        name: draft.name || existing.name || '',
        email: draft.email || existing.email || '',
        phone: draft.phone || existing.phone || '',
      });
      return;
    }
    if (!isOnline || draft.name.trim()) return;
    void lookupTaxpayer({ tenantId, cuit, bearer: accessToken })
      .then((result) => {
        if (!result.identified || !result.razonSocial) return;
        setDrafts((current) =>
          current.map((item) =>
            item.key === draft.key &&
            !item.name.trim() &&
            normalizeCuit(item.cuit) === cuit
              ? { ...item, name: result.razonSocial ?? '', nameAutomatic: true }
              : item,
          ),
        );
      })
      .catch(() => undefined);
  };

  const save = async () => {
    if (busy || !clients) return;
    const problem = validatePlateForm(plate, drafts);
    if (problem) {
      setError(problem);
      return;
    }
    const normalizedPlate = normalizeClientPlate(plate);
    const ops = planPlateSave({
      plate: normalizedPlate,
      drafts,
      original: editing ? clientsForPlate(clients, editing) : [],
      clients,
    });
    setBusy(true);
    setError(null);
    try {
      await runOps(ops, { tenantId, bearer: accessToken, isOnline });
      setOpen(false);
      if (isOnline) void triggerSync();
    } catch (caught) {
      showToast({ message: translateApiError(caught), kind: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const columns = useMemo<ColumnDef<PlateClientGroup>[]>(
    () => [
      {
        accessorKey: 'plate',
        header: 'Patente',
        size: 150,
        cell: ({ row }) => <PlateCell plate={row.original.plate} />,
      },
      {
        id: 'names',
        accessorKey: 'names',
        header: 'Clientes',
        size: 260,
        cell: ({ row }) => (
          <Stack
            clients={row.original.clients}
            value={(client) => (
              <>
                {client.name || 'Sin nombre'}
                {client.cuit ? (
                  <span className="client-stack__cuit">
                    {formatCuit(client.cuit)}
                  </span>
                ) : null}
              </>
            )}
          />
        ),
      },
      {
        id: 'emails',
        accessorKey: 'emails',
        header: 'Email',
        cell: ({ row }) => (
          <Stack
            clients={row.original.clients}
            value={(client) => client.email}
          />
        ),
      },
      {
        id: 'phones',
        accessorKey: 'phones',
        header: 'Teléfono',
        cell: ({ row }) => (
          <Stack
            clients={row.original.clients}
            value={(client) => client.phone}
          />
        ),
      },
      {
        accessorKey: 'updatedAt',
        header: 'Actualización',
        filterFn: 'dateRange',
        cell: ({ row }) => dateLabel(row.original.updatedAt),
      },
      {
        id: 'actions',
        header: 'Acciones',
        enableSorting: false,
        cell: ({ row }) => (
          <div className="dt-row-actions">
            <button
              className="table-icon-action"
              type="button"
              title="Editar clientes de la patente"
              aria-label={`Editar clientes de ${row.original.plate}`}
              onClick={() => begin(row.original)}
            >
              <Pencil size={16} />
            </button>
            <button
              className="table-icon-action danger"
              type="button"
              title="Quitar la patente de sus clientes"
              aria-label={`Quitar ${row.original.plate} de sus clientes`}
              onClick={() => setDeleting(row.original)}
            >
              <Trash2 size={16} />
            </button>
          </div>
        ),
      },
    ],
    [begin],
  );

  const existingNotice = (draft: PlateClientDraft): string | null => {
    if (!draft.clientId) return null;
    const client = clients?.find((row) => row.id === draft.clientId);
    const others =
      client?.plates.filter(
        (item) => item !== normalizeClientPlate(plate) && item !== editing,
      ) ?? [];
    return others.length
      ? `También es cliente de ${others.join(', ')}: sus datos se comparten.`
      : null;
  };

  return (
    <section className="rates-panel">
      <div className="rates-layout readonly">
        <div className="rates-table-card data-table-host">
          <DataTable
            data={groups ?? []}
            columns={columns}
            title=""
            headerTabs={headerTabs}
            isLoading={groups === undefined}
            emptyMessage="No hay clientes registrados."
            searchPlaceholder="Buscar por patente, nombre, CUIT o contacto..."
            searchModes={SEARCH_MODES}
            searchableKeys={['plate', 'names', 'cuits', 'emails', 'phones']}
            filterableColumns={[
              'plate',
              'names',
              'emails',
              'phones',
              'updatedAt',
            ]}
            getRowId={(row) => row.plate}
            initialPageSize={10}
            initialSorting={[{ id: 'updatedAt', desc: true }]}
            templateScope={{ tenantId, userId, tableKey: 'clients' }}
            onRefresh={() => void triggerSync()}
            refreshDisabled={!isOnline || busy}
            headerAction={
              <button
                type="button"
                className="primary-button compact rates-new-button"
                onClick={() => begin()}
              >
                <Plus size={17} />
                Agregar patente
              </button>
            }
          />
        </div>
      </div>
      {open && (
        <div
          className="rate-dialog-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <form
            className="rate-dialog clients-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="plate-clients-title"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <header className="rate-dialog-header">
              <h3 id="plate-clients-title">
                {editing ? `Patente ${editing}` : 'Agregar patente'}
              </h3>
              <button
                type="button"
                className="rate-dialog-close"
                aria-label="Cerrar"
                disabled={busy}
                onClick={close}
              >
                <X size={18} />
              </button>
            </header>
            <div className="form-field">
              <label className="field-label" htmlFor="plate-clients-plate">
                Patente
              </label>
              <input
                id="plate-clients-plate"
                value={plate}
                maxLength={30}
                readOnly={Boolean(editing)}
                autoFocus={!editing}
                autoComplete="off"
                onChange={(event) => setPlate(event.target.value.toUpperCase())}
              />
            </div>
            <p className="client-plate-hint">
              Un auto compartido puede tener varios clientes. Se factura por
              defecto al último CUIT facturado; al facturar a uno nuevo, se
              agrega solo.
            </p>
            <ol className="plate-client-list">
              {drafts.map((draft, index) => {
                const notice = existingNotice(draft);
                return (
                  <li key={draft.key} className="plate-client-card">
                    <div className="plate-client-card__header">
                      <span className="field-label">Cliente {index + 1}</span>
                      <button
                        type="button"
                        className="table-icon-action"
                        title="Quitar cliente de la patente"
                        aria-label={`Quitar cliente ${index + 1}`}
                        disabled={busy}
                        onClick={() =>
                          setDrafts((current) =>
                            current.filter((item) => item.key !== draft.key),
                          )
                        }
                      >
                        <X size={16} />
                      </button>
                    </div>
                    <div className="client-form-grid">
                      {(['cuit', 'name', 'email', 'phone'] as const).map(
                        (key) => {
                          const id = `plate-client-${draft.key}-${key}`;
                          return (
                            <div className="form-field" key={key}>
                              <label className="field-label" htmlFor={id}>
                                {
                                  {
                                    cuit: 'CUIT',
                                    name: 'Nombre',
                                    email: 'Email',
                                    phone: 'Teléfono',
                                  }[key]
                                }
                              </label>
                              <input
                                id={id}
                                type={
                                  key === 'email'
                                    ? 'email'
                                    : key === 'phone'
                                      ? 'tel'
                                      : 'text'
                                }
                                inputMode={
                                  key === 'cuit' ? 'numeric' : undefined
                                }
                                autoComplete="off"
                                value={draft[key]}
                                onChange={(event) =>
                                  updateDraft(draft.key, {
                                    [key]: event.target.value,
                                    ...(key === 'name' && {
                                      nameAutomatic: false,
                                    }),
                                  })
                                }
                                onBlur={
                                  key === 'cuit'
                                    ? () => resolveCuit(draft)
                                    : undefined
                                }
                              />
                            </div>
                          );
                        },
                      )}
                    </div>
                    {notice ? (
                      <p className="client-plate-hint">{notice}</p>
                    ) : null}
                  </li>
                );
              })}
            </ol>
            <button
              type="button"
              className="ghost-button compact"
              disabled={busy}
              onClick={() => setDrafts((current) => [...current, emptyDraft()])}
            >
              <Plus size={16} />
              Agregar CUIT
            </button>
            {error && (
              <p className="field-error" role="alert">
                {error}
              </p>
            )}
            <div className="rate-dialog-actions">
              <button type="submit" className="primary-button" disabled={busy}>
                {busy ? 'Guardando...' : 'Guardar'}
              </button>
            </div>
          </form>
        </div>
      )}
      <ConfirmDialog
        open={Boolean(deleting)}
        title="Quitar patente"
        message={`¿Quitar ${deleting?.plate ?? 'la patente'} de sus ${deleting?.clients.length ?? 0} cliente(s)? Los que no tengan otra patente se eliminan y sus contactos no aparecerán al facturar.`}
        confirmLabel="Quitar"
        variant="danger"
        isPending={busy}
        onCancel={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          setBusy(true);
          try {
            await runOps(
              planPlateSave({
                plate: deleting.plate,
                drafts: [],
                original: deleting.clients,
                clients: clients ?? [],
              }),
              { tenantId, bearer: accessToken, isOnline },
            );
            setDeleting(null);
            if (isOnline) void triggerSync();
          } catch (caught) {
            showToast({ message: translateApiError(caught), kind: 'error' });
          } finally {
            setBusy(false);
          }
        }}
      />
    </section>
  );
}
