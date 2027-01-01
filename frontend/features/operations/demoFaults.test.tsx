import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const api = vi.fn();
vi.mock('../../shared/lib/apiClient', () => ({ apiClient: (path: string) => api(path), apiClientBlob: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/' }));

import { RecordsLifecyclePanel } from './RecordsPanels';
import { SystemHealthPanel } from './SystemPanels';

const show = (ui: ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

beforeEach(() => api.mockReset());

describe('Lifecycle queue', () => {
  it('shows the totals of the whole list, not of the documents loaded on the page', async () => {
    api.mockImplementation(async (path: string) => {
      const q = new URL(path, 'http://x').searchParams;
      const total = q.get('status') === 'ACTIVE' ? 40 : q.get('status') === 'ARCHIVED' ? 31 : q.get('isOnLegalHold') ? 3 : q.get('ocrStatus') ? 2 : 0;
      return { data: [], total, skip: 0, take: 1, nextCursor: null };
    });
    show(<RecordsLifecyclePanel />);
    await waitFor(() => expect(screen.getByRole('link', { name: /40\s*Active/i })).toBeTruthy());
    expect(screen.getByRole('link', { name: /31\s*Archived/i })).toBeTruthy();
    expect(screen.getByRole('link', { name: /3\s*Legal Hold/i })).toBeTruthy();
    expect(screen.getByRole('link', { name: /2\s*OCR Low Confidence/i })).toBeTruthy();
  });
});

describe('System health', () => {
  const healthy = { db: 'ok', redis: 'ok', minio: 'ok', meilisearch: 'ok', outbox: 'ok', outboxPending: '0', workers: 'ok', antivirus: 'ok' };
  it('says that mail failed even when every service is up', async () => {
    api.mockResolvedValue({ ...healthy, mailUndelivered: '36' });
    show(<SystemHealthPanel />);
    expect(await screen.findByText('36 failed')).toBeTruthy();
  });
  it('shows nothing about mail when the API does not report it', async () => {
    api.mockResolvedValue(healthy);
    show(<SystemHealthPanel />);
    await screen.findByText('0 pending');
    expect(screen.queryByText('Undelivered mail')).toBeNull();
  });
});
