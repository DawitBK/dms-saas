'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Plane } from 'lucide-react';
import { formatIsoDay, getMyAbsences } from './api';

/**
 * A line at the top of My Work when the signed-in person is away now (and who covers them), or is covering for somebody. Shown only while it
 * is true, so an ordinary day has nothing extra on the page.
 */
export function OutOfOfficeBanner() {
  const { data } = useQuery({ queryKey: ['absences', 'mine'], queryFn: getMyAbsences, staleTime: 60_000 });
  const mine = data?.data.mine.find((a) => a.status === 'ACTIVE' && a.phase === 'ACTIVE');
  const covering = (data?.data.covering ?? []).filter((a) => a.phase === 'ACTIVE');
  if (!mine && covering.length === 0) return null;
  return (
    <div className="mb-4 rounded-xl border border-amber-300/60 bg-amber-500/10 px-4 py-3 text-sm text-text-primary" data-testid="out-of-office-banner">
      <div className="flex items-start gap-2.5">
        <Plane className="h-4 w-4 mt-0.5 shrink-0 text-amber-700" />
        <div className="space-y-1">
          {mine && (
            <p>
              You are out of office until <strong>{formatIsoDay(mine.endsOn)}</strong>. {mine.standInName} is covering what waits on you by name.
            </p>
          )}
          {covering.length > 0 && (
            <p>
              You are covering for {covering.map((a) => a.userName).join(', ')}. Items that waited on them appear in the lists below.
            </p>
          )}
          <p>
            <Link href="/settings?tab=out-of-office" className="font-medium underline underline-offset-2">
              Manage out-of-office
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
