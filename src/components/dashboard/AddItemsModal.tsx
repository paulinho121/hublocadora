import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Camera, Loader2, Minus, Plus, Search, X } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useEquipments } from '@/hooks/useEquipments';
import { BookingService } from '@/services/BookingService';
import { friendlyError } from '@/lib/errors';
import { formatShootDays, weekdayShort } from '@/lib/schedule';
import { Equipment } from '@/types/database';

/**
 * Acrescentar equipamentos a um pedido já enviado (até a separação).
 * Os itens novos entram com as mesmas datas do pedido e ficam aguardando a
 * aprovação da locadora.
 */

const brl = (v: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v);

interface AddItemsModalProps {
  /** Um item do pedido: dá o pedido (project_id), as datas e a entrega */
  lead: any;
  /** Equipamentos que já estão no pedido (não aparecem na lista) */
  existingEquipmentIds: string[];
  onClose: () => void;
}

export function AddItemsModal({ lead, existingEquipmentIds, onClose }: AddItemsModalProps) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [qty, setQty] = useState<Record<string, number>>({});
  const [free, setFree] = useState<Record<string, number>>({});
  const [saving, setSaving] = useState(false);

  const { data: page, isLoading } = useEquipments({ searchQuery: search || undefined });
  const options = useMemo(
    () => (page?.items ?? []).filter(e => !existingEquipmentIds.includes(e.id)),
    [page, existingEquipmentIds],
  );

  const shootDates: string[] = lead.shoot_dates?.length ? lead.shoot_dates : [];
  const days = shootDates.length || Math.max(1, Math.round((new Date(lead.end_date + 'T00:00').getTime() - new Date(lead.start_date + 'T00:00').getTime()) / 86_400_000));

  // Unidades livres de cada opção nas datas do pedido (retirada → devolução)
  useEffect(() => {
    let cancelled = false;
    options.slice(0, 30).forEach(async (e) => {
      if (free[e.id] !== undefined) return;
      try {
        const n = await BookingService.getFreeUnits(e.id, lead.start_date, lead.end_date, e.stock_quantity);
        if (!cancelled) setFree(prev => ({ ...prev, [e.id]: n }));
      } catch { /* sem a informação: a locadora confere na aprovação */ }
    });
    return () => { cancelled = true; };
  }, [options]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fecha com Esc
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const chosen = options.filter(e => (qty[e.id] || 0) > 0);
  const total = chosen.reduce((sum, e) => sum + e.daily_rate * (qty[e.id] || 0) * days, 0);

  const change = (e: Equipment, delta: number) => {
    const max = free[e.id] ?? e.stock_quantity ?? 1;
    setQty(prev => ({ ...prev, [e.id]: Math.max(0, Math.min(max, (prev[e.id] || 0) + delta)) }));
  };

  const save = async () => {
    if (chosen.length === 0 || saving) return;
    setSaving(true);
    let ok = 0;
    for (const e of chosen) {
      try {
        await BookingService.createBooking({
          equipment_id:         e.id,
          company_id:           e.company_id,
          renter_id:            lead.renter_id,
          project_id:           lead.project_id,
          start_date:           lead.start_date,
          end_date:             lead.end_date,
          shoot_start_date:     lead.shoot_start_date ?? null,
          shoot_end_date:       lead.shoot_end_date ?? null,
          shoot_dates:          lead.shoot_dates ?? null,
          client_os_number:     lead.client_os_number ?? null,
          total_amount:         e.daily_rate * (qty[e.id] || 1) * days,
          status:               'pending',
          quantity:             qty[e.id] || 1,
          delivery_method:      lead.delivery_method,
          delivery_address:     lead.delivery_address ?? null,
          delivery_contact:     lead.delivery_contact ?? null,
          notes:                lead.notes ?? null,
          subrental_company_id: null,
          origin_branch_id:     null,
        } as any);
        ok++;
      } catch (err) {
        toast.error(`${e.name}: ${friendlyError(err, 'não foi possível acrescentar.')}`);
      }
    }
    setSaving(false);
    if (ok > 0) {
      toast.success(ok === 1 ? 'Item acrescentado. A locadora vai aprovar.' : `${ok} itens acrescentados. A locadora vai aprovar.`);
      queryClient.invalidateQueries({ queryKey: ['bookings'] });
      onClose();
    }
  };

  return (
    <div className="fixed inset-0 z-[150] flex items-end sm:items-center justify-center" role="dialog" aria-modal="true" aria-labelledby="add-items-title">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full sm:max-w-lg max-h-[90vh] flex flex-col bg-zinc-950 border border-zinc-800 rounded-t-3xl sm:rounded-2xl shadow-2xl animate-in slide-in-from-bottom-4 fade-in duration-200">
        <div className="flex items-start justify-between gap-3 p-5 border-b border-zinc-800">
          <div>
            <h2 id="add-items-title" className="text-lg font-bold text-white">Acrescentar equipamentos</h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              {shootDates.length ? `Gravação ${formatShootDays(shootDates)} · ` : ''}
              retirada {weekdayShort(lead.start_date)} · devolução {weekdayShort(lead.end_date)}
            </p>
          </div>
          <button onClick={onClose} aria-label="Fechar" className="h-10 w-10 -mr-2 -mt-1 rounded-xl flex items-center justify-center text-zinc-500 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-4 border-b border-zinc-800">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Buscar equipamento"
              aria-label="Buscar equipamento"
              className="w-full h-11 bg-zinc-900 border border-zinc-800 rounded-xl pl-9 pr-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {isLoading ? (
            <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
          ) : options.length === 0 ? (
            <p className="text-sm text-zinc-500 text-center py-10">Nenhum equipamento encontrado.</p>
          ) : options.map(e => {
            const n = qty[e.id] || 0;
            const available = free[e.id];
            const soldOut = available === 0;
            return (
              <div key={e.id} className={`flex items-center gap-3 p-2.5 rounded-2xl border ${n > 0 ? 'border-primary/40 bg-primary/5' : 'border-zinc-800 bg-zinc-900/40'}`}>
                <div className="h-12 w-12 rounded-xl bg-zinc-900 overflow-hidden shrink-0 flex items-center justify-center">
                  {e.images?.[0] ? <img src={e.images[0]} alt="" className="h-full w-full object-contain p-1" /> : <Camera className="h-4 w-4 text-zinc-500" />}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-zinc-100 truncate">{e.name}</p>
                  <p className="text-xs text-zinc-500">
                    {brl(e.daily_rate)}/dia
                    {available !== undefined && (soldOut ? ' · sem disponibilidade' : ` · ${available} livre${available === 1 ? '' : 's'}`)}
                  </p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button onClick={() => change(e, -1)} disabled={n === 0} aria-label={`Diminuir ${e.name}`} className="h-9 w-9 rounded-lg bg-zinc-800 flex items-center justify-center text-white disabled:opacity-30">
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <span className="w-6 text-center text-sm font-bold text-white tabular-nums">{n}</span>
                  <button onClick={() => change(e, 1)} disabled={soldOut || n >= (available ?? e.stock_quantity ?? 1)} aria-label={`Aumentar ${e.name}`} className="h-9 w-9 rounded-lg bg-zinc-800 flex items-center justify-center text-white disabled:opacity-30">
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="p-4 border-t border-zinc-800 space-y-3" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 16px)' }}>
          {chosen.length > 0 && (
            <p className="text-sm text-zinc-400 flex justify-between">
              <span>{chosen.length} {chosen.length === 1 ? 'item' : 'itens'} · {days} {days === 1 ? 'diária' : 'diárias'}</span>
              <span className="font-bold text-white">{brl(total)}</span>
            </p>
          )}
          <Button onClick={save} disabled={chosen.length === 0 || saving} className="w-full h-12 rounded-xl font-semibold">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Acrescentar ao pedido'}
          </Button>
          <p className="text-[11px] text-zinc-500 text-center">Os itens novos ficam aguardando a aprovação da locadora. Depois da separação, o contrato é refeito para as duas partes assinarem.</p>
        </div>
      </div>
    </div>
  );
}
