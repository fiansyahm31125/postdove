import type { SharedSnapshot } from '../components/LanPanel';

export interface OnlineConflictPayload {
  email: string;
  action: string;
  updatedAt?: number;
  requestId?: string;
  requestName?: string;
  canOverwrite: boolean;
  clientId?: string;
  latestSnapshot?: SharedSnapshot;
}

const CONFLICT_PREFIX = 'ONLINE_CONFLICT:';

export function parseOnlineConflict(error: unknown): OnlineConflictPayload | null {
  const raw = String(error ?? '');
  const idx = raw.indexOf(CONFLICT_PREFIX);
  if (idx === -1) return null;
  const jsonPart = raw.slice(idx + CONFLICT_PREFIX.length).trim();
  try {
    const parsed = JSON.parse(jsonPart) as Partial<OnlineConflictPayload>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      email: typeof parsed.email === 'string' && parsed.email.trim()
        ? parsed.email.trim()
        : 'Another collaborator',
      action: typeof parsed.action === 'string' && parsed.action.trim()
        ? parsed.action.trim()
        : 'Updated shared collection on Google Drive',
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : undefined,
      requestId: typeof parsed.requestId === 'string' ? parsed.requestId : undefined,
      requestName: typeof parsed.requestName === 'string' ? parsed.requestName : undefined,
      canOverwrite: parsed.canOverwrite !== false,
      clientId: typeof parsed.clientId === 'string' ? parsed.clientId : undefined,
      latestSnapshot: parsed.latestSnapshot,
    };
  } catch {
    return null;
  }
}
