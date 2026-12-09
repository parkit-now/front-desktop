import { apiRequest } from './client';

export interface CashSessionDto {
  id: string;
  tenantId: string;
  openedAt: string;
  closedAt?: string | null;
  openingCash: number;
  leavingCash?: number | null;
  notes?: string | null;
  version: number;
  syncSeq: number;
  updatedAt: string;
}

export interface CreateCashSessionDto {
  id: string;
  openedAt: string;
  openingCash?: number;
}

export interface CloseCashSessionDto {
  openNextSession?: boolean;
  newSessionId?: string;
  closedAt?: string;
  leavingCash?: number;
  notes?: string;
}

export interface UpdateCashSessionDto {
  notes?: string;
}

export interface CloseCashSessionResponseDto {
  closedSession: CashSessionDto;
  newSession: CashSessionDto | null;
  carriedOverCount: number;
}

interface CashSessionChangesResponse {
  items: CashSessionDto[];
  maxSeq: number;
}

export function createCashSession(params: {
  tenantId: string;
  bearer: string;
  body: CreateCashSessionDto;
}): Promise<CashSessionDto> {
  return apiRequest({
    method: 'POST',
    path: `/tenants/${params.tenantId}/cash-sessions`,
    bearer: params.bearer,
    body: params.body,
  });
}

export function closeCashSession(params: {
  tenantId: string;
  bearer: string;
  sessionId: string;
  body: CloseCashSessionDto;
}): Promise<CloseCashSessionResponseDto> {
  return apiRequest({
    method: 'PATCH',
    path: `/tenants/${params.tenantId}/cash-sessions/${params.sessionId}/close`,
    bearer: params.bearer,
    body: params.body,
  });
}

export function updateCashSession(params: {
  tenantId: string;
  bearer: string;
  sessionId: string;
  expectedVersion: number;
  body: UpdateCashSessionDto;
}): Promise<CashSessionDto> {
  const qs = new URLSearchParams({
    expectedVersion: String(params.expectedVersion),
  });
  return apiRequest({
    method: 'PATCH',
    path: `/tenants/${params.tenantId}/cash-sessions/${params.sessionId}?${qs}`,
    bearer: params.bearer,
    body: params.body,
  });
}

export function pullCashSessionChanges(params: {
  tenantId: string;
  bearer: string;
  // Generated OpenAPI currently describes these numeric query fields as Object.
  query: { afterSeq: number; limit?: number };
}): Promise<CashSessionChangesResponse> {
  const qs = new URLSearchParams({
    afterSeq: String(params.query.afterSeq ?? 0),
  });
  if (params.query.limit !== undefined)
    qs.set('limit', String(params.query.limit));
  return apiRequest({
    method: 'GET',
    path: `/tenants/${params.tenantId}/cash-sessions/changes?${qs}`,
    bearer: params.bearer,
  });
}
