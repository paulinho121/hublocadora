import { BadgeCheck } from 'lucide-react';

/** Selo de locadora verificada pelo CineHub (dado pelo admin) */
export function VerifiedBadge({ size = 'sm', withLabel = false }: { size?: 'sm' | 'md'; withLabel?: boolean }) {
  const icon = size === 'md' ? 'h-5 w-5' : 'h-4 w-4';
  return (
    <span
      className="inline-flex items-center gap-1 text-sky-500 shrink-0"
      title="Locadora verificada pelo CineHub"
      aria-label="Locadora verificada pelo CineHub"
      role="img"
    >
      <BadgeCheck className={`${icon} fill-sky-500 text-white`} aria-hidden />
      {withLabel && <span className="text-[11px] font-semibold text-sky-500">Verificada</span>}
    </span>
  );
}
