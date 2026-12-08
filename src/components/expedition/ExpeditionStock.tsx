import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Camera, Loader2, Minus, Package, Plus, Search } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { EquipmentForm } from '@/components/inventory/EquipmentForm';
import { useEquipments, useUpdateEquipment } from '@/hooks/useEquipments';
import { friendlyError } from '@/lib/errors';
import { Equipment } from '@/types/database';

/**
 * Estoque da locadora para a EXPEDIÇÃO (V62): ver, cadastrar e editar os
 * equipamentos e ajustar a quantidade. Apagar continua só com a locadora.
 * A lista não mostra valores.
 */

const STATUS: Record<string, { label: string; tone: string }> = {
  available: { label: 'Disponível', tone: 'bg-emerald-500/15 text-emerald-300' },
  rented: { label: 'Alugado', tone: 'bg-sky-500/15 text-sky-300' },
  maintenance: { label: 'Manutenção', tone: 'bg-amber-500/15 text-amber-300' },
  unavailable: { label: 'Indisponível', tone: 'bg-zinc-700/40 text-zinc-400' },
};

export function ExpeditionStock({ companyId }: { companyId: string }) {
  const { data, isLoading, error, refetch } = useEquipments({ companyId });
  const update = useUpdateEquipment();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<Equipment | null>(null);
  const [creating, setCreating] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.items ?? [])
      .filter(e => e.company_id === companyId)
      .filter(e => !q || [e.name, e.category, (e as any).brand, (e.features as any)?.brand]
        .some(v => v && String(v).toLowerCase().includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }, [data, query, companyId]);

  const totalUnits = items.reduce((sum, e) => sum + (e.stock_quantity || 0), 0);

  const changeQty = async (e: Equipment, delta: number) => {
    const next = (e.stock_quantity || 0) + delta;
    if (next < 1) {
      toast.info('A quantidade mínima é 1. Para tirar do ar, edite e marque como Indisponível.');
      return;
    }
    setSavingId(e.id);
    try {
      await update.mutateAsync({ id: e.id, stock_quantity: next });
    } catch (err) {
      toast.error(friendlyError(err, 'Não foi possível ajustar a quantidade.'));
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
          <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Buscar equipamento, marca ou categoria"
            aria-label="Buscar no estoque"
            className="w-full h-11 bg-zinc-900/40 border border-zinc-800 rounded-xl pl-9 pr-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50" />
        </div>
        <Button onClick={() => setCreating(true)} className="h-11 rounded-xl font-semibold gap-2 shrink-0">
          <Plus className="h-4 w-4" /> <span className="hidden sm:inline">Novo item</span><span className="sm:hidden">Novo</span>
        </Button>
      </div>

      {isLoading ? (
        <div className="py-20 flex justify-center"><Loader2 className="h-7 w-7 animate-spin text-primary" /></div>
      ) : error ? (
        <EmptyState icon={Package} title="Não foi possível carregar o estoque" description={friendlyError(error)} action={{ label: 'Tentar de novo', onClick: () => refetch() }} />
      ) : items.length === 0 ? (
        query
          ? <EmptyState icon={Package} title="Nada encontrado" description="Tente outro termo de busca." />
          : <EmptyState icon={Package} title="Estoque vazio" description="Cadastre o primeiro equipamento da locadora." action={{ label: 'Cadastrar equipamento', onClick: () => setCreating(true) }} />
      ) : (
        <>
          <p className="text-xs text-zinc-500 px-1">{items.length} {items.length === 1 ? 'equipamento' : 'equipamentos'} · {totalUnits} {totalUnits === 1 ? 'unidade' : 'unidades'}</p>
          <ul className="rounded-2xl border border-zinc-800 bg-zinc-900/30 divide-y divide-zinc-800/80 overflow-hidden">
            {items.map(e => {
              const st = STATUS[e.status] || STATUS.available;
              const brand = (e as any).brand || (e.features as any)?.brand;
              return (
                <li key={e.id} className="px-3 sm:px-4 py-3 flex items-center gap-3">
                  <button onClick={() => setEditing(e)} className="flex items-center gap-3 flex-1 min-w-0 text-left" aria-label={`Editar ${e.name}`}>
                    <span className="w-12 h-12 rounded-xl bg-zinc-900 overflow-hidden shrink-0 flex items-center justify-center">
                      {e.images?.[0]
                        ? <img src={e.images[0]} alt="" className="w-full h-full object-contain p-1" loading="lazy" />
                        : <Camera className="h-5 w-5 text-zinc-500" />}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-white leading-snug line-clamp-2">{e.name}</span>
                      <span className="block text-xs text-zinc-500 truncate">{[brand, e.category].filter(Boolean).join(' · ')}</span>
                      <span className={`inline-block mt-1 text-[11px] font-semibold px-2 py-0.5 rounded-full ${st.tone}`}>{st.label}</span>
                    </span>
                  </button>
                  {/* Quantidade em estoque */}
                  <div className="flex items-center gap-1 shrink-0" aria-label={`Quantidade de ${e.name}`}>
                    <button onClick={() => changeQty(e, -1)} disabled={savingId === e.id} aria-label="Diminuir quantidade"
                      className="h-9 w-9 rounded-lg border border-zinc-800 text-zinc-300 flex items-center justify-center hover:border-zinc-700 disabled:opacity-50">
                      <Minus className="h-4 w-4" />
                    </button>
                    <span className="w-9 text-center text-base font-bold text-white tabular-nums">
                      {savingId === e.id ? <Loader2 className="h-4 w-4 animate-spin inline" /> : e.stock_quantity}
                    </span>
                    <button onClick={() => changeQty(e, 1)} disabled={savingId === e.id} aria-label="Aumentar quantidade"
                      className="h-9 w-9 rounded-lg border border-zinc-800 text-zinc-300 flex items-center justify-center hover:border-zinc-700 disabled:opacity-50">
                      <Plus className="h-4 w-4" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <Dialog isOpen={creating || !!editing} onClose={() => { setCreating(false); setEditing(null); }}
        title={editing ? 'Editar equipamento' : 'Novo equipamento'}>
        <EquipmentForm
          key={editing?.id || 'new'}
          companyId={companyId}
          equipment={editing || undefined}
          onSuccess={() => {
            toast.success(editing ? 'Equipamento atualizado.' : 'Equipamento cadastrado.');
            setCreating(false);
            setEditing(null);
          }}
        />
      </Dialog>
    </div>
  );
}
