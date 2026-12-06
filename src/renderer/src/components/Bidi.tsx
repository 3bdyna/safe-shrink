import type { ReactNode } from 'react';
import { ArrowRight } from 'lucide-react';
import { formatBytes } from '../utils/format';

export function Ltr({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <bdi dir="ltr" className={className}>
      {children}
    </bdi>
  );
}

export function SizeTransition({
  before,
  after,
  savedPct,
  showDeltaBadge = false
}: {
  before: number;
  after?: number | null;
  savedPct?: number | null;
  showDeltaBadge?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap tabular-nums">
      <bdi dir="ltr">{before > 0 ? formatBytes(before) : '—'}</bdi>
      {after !== undefined && after !== null && (
        <>
          <ArrowRight className="h-3 w-3 shrink-0 text-slate-400 rtl:rotate-180" />
          <bdi dir="ltr">{formatBytes(after)}</bdi>
        </>
      )}
      {showDeltaBadge && savedPct !== undefined && savedPct !== null && (
        <bdi
          dir="ltr"
          className={
            savedPct > 0
              ? 'font-medium text-emerald-600 dark:text-emerald-400'
              : 'font-medium text-amber-600 dark:text-amber-400'
          }
        >
          ({savedPct > 0 ? `-${savedPct}%` : savedPct < 0 ? `+${Math.abs(savedPct)}%` : '0%'})
        </bdi>
      )}
    </span>
  );
}
