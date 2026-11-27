import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Camera, Check, Loader2, MapPin, Minus, Plus, Search, Store, Truck, User, X } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { supabase } from '@/lib/supabase';
import { useEquipments } from '@/hooks/useEquipments';
import { BookingService } from '@/services/BookingService';
import { friendlyError } from '@/lib/errors';
import { formatShootDays, weekdayShort } from '@/lib/schedule';
import { Equipment } from '@/types/database';

/**
 * "Solicitar alteração": o cliente escolhe o que sai e o que entra (passo 1),
 * revisa e envia (passo 2). Itens novos entram aguardando aprovação; itens
 * aprovados só saem com o ok da locadora. Se já houver contrato, um novo é
 * gerado depois da separação para as duas partes assinarem (ratificação).
 */

const brl = (v: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v);

const getDelivery = (b: any) => {
  const d = b.delivery || b.deliveries;
  return Array.isArray(d) ? d[0] : d || null;
};

/** Pode sair do pedido? E como (na hora ou com o ok da locadora) */
function removalInfo(item: any): { can: boolean; mode?: 'now' | 'ask'; reason?: string } {
  if (item.removal_requested_at) return { can: false, reason: 'Remoção já pedida' };
  if (item.status === 'pending') return { can: true, mode: 'now' };
  if (item.status === 'approved') {
    if (getDelivery(item)?.status === 'shipped') return { can: false, reason: 'A caminho: espere chegar' };
    if (['delivered', 'confirmed'].includes(getDelivery(item)?.status)) return { can: false, reason: 'Já está com você: use Devolver' };
    return { can: true, mode: 'ask' };
  }
  if (item.status === 'active') return { can: false, reason: 'Já está com você: use Devolver' };
  return { can: false };
}

interface OrderChangeModalProps {
  /** Itens do pedido (do cliente) */
  items: any[];
  onClose: () => void;
}

export function OrderChangeModal({ items, onClose }: OrderChangeModalProps) {
  const queryClient = useQueryClient();
  const live = items.filter(i => !['rejected', 'cancelled'].includes(i.status));
  const lead = [...live].sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''))[0] || items[0];

  const [step, setStep] = useState<1 | 2>(1);
  const [remove, setRemove] = useState<Record<string, boolean>>({});
  const [qty, setQty] = useState<Record<string, number>>({});
  const [free, setFree] = useState<Record<string, number>>({});
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);

  // Modalidade: retirada na locadora ou entrega no local (troca só antes de o pedido sair)
  const currentMethod: 'pickup' | 'delivery' = lead.delivery_method === 'delivery' ? 'delivery' : 'pickup';
  const [method, setMethod] = useState<'pickup' | 'delivery'>(currentMethod);
  const [address, setAddress] = useState<string>(lead.delivery_address || '');
  const [contact, setContact] = useState<string>(lead.delivery_contact || '');
  const canChangeDelivery = live.length > 0 && live.every(i =>
    ['pending', 'approved'].includes(i.status) && ['pending', 'picking', 'ready'].includes(getDelivery(i)?.status || 'pending'));
  const deliveryPending = live.some(i => i.delivery_change);

  const shootDates: string[] = lead.shoot_dates?.length ? lead.shoot_dates : [];
  const days = shootDates.length || Math.max(1, Math.round((new Date(lead.end_date + 'T00:00').getTime() - new Date(lead.start_date + 'T00:00').getTime()) / 86_400_000));
  // Já existe contrato/separação? Então a alteração gera um contrato novo
  const ratifies = live.some(i => i.status === 'approved' && ['ready', 'shipped'].includes(getDelivery(i)?.status));

  const { data: page, isLoading } = useEquipments({ searchQuery: search || undefined });
  const existingIds = live.map(i => i.equipment_id);
  const options = useMemo(() => (page?.items ?? []).filter(e => !existingIds.includes(e.id)), [page, existingIds.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  // Unidades livres nas datas do pedido
  useEffect(() => {
    let cancelled = false;
    options.slice(0, 30).forEach(async (e) => {
      if (free[e.id] !== undefined) return;
      try {
        const n = await BookingService.getFreeUnits(e.id, lead.start_date, lead.end_date, e.stock_quantity);
        if (!cancelled) setFree(prev => ({ ...prev, [e.id]: n }));
      } catch { /* a locadora confere na aprovação */ }
    });
    return () => { cancelled = true; };
  }, [options]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const toRemove = live.filter(i => remove[i.id]);
  const toAdd = options.filter(e => (qty[e.id] || 0) > 0);
  const addTotal = toAdd.reduce((s, e) => s + e.daily_rate * (qty[e.id] || 0) * days, 0);
  const removeTotal = toRemove.reduce((s, i) => s + (i.total_amount || 0), 0);
  const deliveryChanged = canChangeDelivery && (method !== currentMethod
    || (method === 'delivery' && (address.trim() !== (lead.delivery_address || '') || contact.trim() !== (lead.delivery_contact || ''))));
  const deliveryIncomplete = deliveryChanged && method === 'delivery' && (!address.trim() || !contact.trim());
  const changeCount = toAdd.length + toRemove.length + (deliveryChanged ? 1 : 0);
  const nothing = changeCount === 0;
  const methodLabel = (m: string) => (m === 'delivery' ? 'Entrega no local' : 'Retirada na locadora');

  const change = (e: Equipment, delta: number) => {
    const max = free[e.id] ?? e.stock_quantity ?? 1;
    setQty(prev => ({ ...prev, [e.id]: Math.max(0, Math.min(max, (prev[e.id] || 0) + delta)) }));
  };

  const submit = async () => {
    if (nothing || saving) return;
    setSaving(true);
    const errors: string[] = [];
    for (const e of toAdd) {
      try {
        await BookingService.createBooking({
          equipment_id: e.id, company_id: e.company_id, renter_id: lead.renter_id, project_id: lead.project_id,
          start_date: lead.start_date, end_date: lead.end_date,
          shoot_start_date: lead.shoot_start_date ?? null, shoot_end_date: lead.shoot_end_date ?? null, shoot_dates: lead.shoot_dates ?? null,
          client_os_number: lead.client_os_number ?? null,
          total_amount: e.daily_rate * (qty[e.id] || 1) * days, status: 'pending', quantity: qty[e.id] || 1,
          delivery_method: lead.delivery_method, delivery_address: lead.delivery_address ?? null, delivery_contact: lead.delivery_contact ?? null,
          notes: lead.notes ?? null, subrental_company_id: null, origin_branch_id: null,
        } as any);
      } catch (err) {
        errors.push(`${e.name}: ${friendlyError(err, 'não foi possível acrescentar.')}`);
      }
    }
    for (const i of toRemove) {
      const { error } = await supabase.rpc('request_item_removal', { p_booking_id: i.id });
      if (error) errors.push(`${i.equipment?.name}: ${friendlyError(error, 'não foi possível remover.')}`);
    }
    // Por último a modalidade: assim os itens novos (ainda pendentes) já seguem a nova
    if (deliveryChanged) {
      const { error } = await supabase.rpc('request_delivery_change', {
        p_group_key: lead.project_id || lead.id,
        p_method: method,
        p_address: method === 'delivery' ? address.trim() : null,
        p_contact: method === 'delivery' ? contact.trim() : null,
      });
      if (error) errors.push(`Modalidade: ${friendlyError(error, 'não foi possível trocar.')}`);
    }
    setSaving(false);
    queryClient.invalidateQueries({ queryKey: ['bookings'] });
    if (errors.length) errors.forEach(m => toast.error(m));
    if (errors.length < changeCount) {
      toast.success('Alteração enviada. A locadora vai responder pelo pedido.');
      onClose();
    }
  };

  return (
    <div className="fixed inset-0 z-[150] flex items-end sm:items-center justify-center" role="dialog" aria-modal="true" aria-labelledby="order-change-title">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full sm:max-w-lg max-h-[92vh] flex flex-col bg-zinc-950 border border-zinc-800 rounded-t-3xl sm:rounded-2xl shadow-2xl animate-in slide-in-from-bottom-4 fade-in duration-200">
        {/* Cabeçalho com os passos */}
        <div className="p-5 border-b border-zinc-800">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold text-primary">Passo {step} de 2</p>
              <h2 id="order-change-title" className="text-lg font-bold text-white">
                {step === 1 ? 'O que você quer mudar?' : 'Revise a alteração'}
              </h2>
              <p className="text-xs text-zinc-500 mt-0.5">
                {shootDates.length ? `Gravação ${formatShootDays(shootDates)} · ` : ''}retirada {weekdayShort(lead.start_date)} · devolução {weekdayShort(lead.end_date)}
              </p>
            </div>
            <button onClick={onClose} aria-label="Fechar" className="h-10 w-10 -mr-2 -mt-1 rounded-xl flex items-center justify-center text-zinc-500 hover:text-white">
              <X className="h-5 w-5" />
            </button>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-1.5" aria-hidden>
            <span className="h-1 rounded-full bg-primary" />
            <span className={`h-1 rounded-full ${step === 2 ? 'bg-primary' : 'bg-zinc-800'}`} />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {step === 1 ? (
            <>
              {/* Tirar itens */}
              <section>
                <h3 className="text-sm font-semibold text-white mb-1">Tirar do pedido</h3>
                <p className="text-xs text-zinc-500 mb-3">Marque o que não vai mais precisar.</p>
                <div className="space-y-2">
                  {live.map(i => {
                    const info = removalInfo(i);
                    const on = !!remove[i.id];
                    return (
                      <button
                        key={i.id}
                        type="button"
                        disabled={!info.can}
                        onClick={() => setRemove(prev => ({ ...prev, [i.id]: !prev[i.id] }))}
                        aria-pressed={on}
                        className={`w-full flex items-center gap-3 p-3 rounded-2xl border text-left transition-colors ${
                          on ? 'border-red-500/50 bg-red-500/5' : 'border-zinc-800 bg-zinc-900/40'
                        } ${info.can ? 'hover:border-zinc-700' : 'opacity-60 cursor-not-allowed'}`}
                      >
                        <span className={`h-5 w-5 rounded-md border flex items-center justify-center shrink-0 ${on ? 'bg-red-500 border-red-500 text-white' : 'border-zinc-600'}`}>
                          {on && <Check className="h-3.5 w-3.5" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className={`block text-sm font-semibold truncate ${on ? 'text-red-300 line-through' : 'text-zinc-100'}`}>{i.equipment?.name}</span>
                          <span className="block text-xs text-zinc-500">
                            {i.quantity || 1} un. · {info.can ? (info.mode === 'now' ? 'sai na hora' : 'sai com o ok da locadora') : info.reason}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Modalidade */}
              <section>
                <h3 className="text-sm font-semibold text-white mb-1">Como você recebe o pedido</h3>
                {!canChangeDelivery ? (
                  <p className="text-xs text-zinc-500">{methodLabel(currentMethod)}. O pedido já saiu: não dá mais para trocar.</p>
                ) : deliveryPending ? (
                  <p className="text-xs text-amber-400">Já existe uma troca de modalidade aguardando a locadora.</p>
                ) : (
                  <>
                    <p className="text-xs text-zinc-500 mb-3">Hoje: {methodLabel(currentMethod)}.</p>
                    <div className="grid grid-cols-2 gap-2">
                      {(['pickup', 'delivery'] as const).map(m => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => setMethod(m)}
                          aria-pressed={method === m}
                          className={`flex items-center gap-2 p-3 rounded-2xl border text-left text-sm font-semibold transition-colors ${
                            method === m ? 'border-primary bg-primary/10 text-primary' : 'border-zinc-800 bg-zinc-900/40 text-zinc-300 hover:border-zinc-700'
                          }`}
                        >
                          {m === 'pickup' ? <Store className="h-4 w-4 shrink-0" /> : <Truck className="h-4 w-4 shrink-0" />}
                          {m === 'pickup' ? 'Retirada' : 'Entrega no local'}
                        </button>
                      ))}
                    </div>
                    {method === 'delivery' && (
                      <div className="mt-3 space-y-2">
                        <div className="relative">
                          <MapPin className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
                          <input
                            value={address}
                            onChange={e => setAddress(e.target.value)}
                            placeholder="Endereço de entrega"
                            aria-label="Endereço de entrega"
                            className="w-full h-11 bg-zinc-900 border border-zinc-800 rounded-xl pl-9 pr-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50"
                          />
                        </div>
                        <div className="relative">
                          <User className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
                          <input
                            value={contact}
                            onChange={e => setContact(e.target.value)}
                            placeholder="Quem vai receber"
                            aria-label="Quem vai receber"
                            className="w-full h-11 bg-zinc-900 border border-zinc-800 rounded-xl pl-9 pr-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50"
                          />
                        </div>
                      </div>
                    )}
                  </>
                )}
              </section>

              {/* Acrescentar itens */}
              <section>
                <h3 className="text-sm font-semibold text-white mb-1">Acrescentar ao pedido</h3>
                <p className="text-xs text-zinc-500 mb-3">Nas mesmas datas do pedido.</p>
                <div className="relative mb-3">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
                  <input
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    placeholder="Buscar equipamento"
                    aria-label="Buscar equipamento"
                    className="w-full h-11 bg-zinc-900 border border-zinc-800 rounded-xl pl-9 pr-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50"
                  />
                </div>
                <div className="space-y-2">
                  {isLoading ? (
                    <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-primary" /></div>
                  ) : options.length === 0 ? (
                    <p className="text-sm text-zinc-500 text-center py-6">Nenhum outro equipamento encontrado.</p>
                  ) : options.map(e => {
                    const n = qty[e.id] || 0;
                    const available = free[e.id];
                    const soldOut = available === 0;
                    return (
                      <div key={e.id} className={`flex items-center gap-3 p-2.5 rounded-2xl border ${n > 0 ? 'border-emerald-500/40 bg-emerald-500/5' : 'border-zinc-800 bg-zinc-900/40'}`}>
                        <div className="h-11 w-11 rounded-xl bg-zinc-900 overflow-hidden shrink-0 flex items-center justify-center">
                          {e.images?.[0] ? <img src={e.images[0]} alt="" className="h-full w-full object-contain p-1" /> : <Camera className="h-4 w-4 text-zinc-500" />}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-semibold text-zinc-100 truncate">{e.name}</p>
                          <p className="text-xs text-zinc-500">
                            {brl(e.daily_rate)}/dia{available !== undefined && (soldOut ? ' · sem disponibilidade' : ` · ${available} livre${available === 1 ? '' : 's'}`)}
                          </p>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button onClick={() => change(e, -1)} disabled={n === 0} aria-label={`Diminuir ${e.name}`} className="h-9 w-9 rounded-lg bg-zinc-800 flex items-center justify-center text-white disabled:opacity-30"><Minus className="h-3.5 w-3.5" /></button>
                          <span className="w-6 text-center text-sm font-bold text-white tabular-nums">{n}</span>
                          <button onClick={() => change(e, 1)} disabled={soldOut || n >= (available ?? e.stock_quantity ?? 1)} aria-label={`Aumentar ${e.name}`} className="h-9 w-9 rounded-lg bg-zinc-800 flex items-center justify-center text-white disabled:opacity-30"><Plus className="h-3.5 w-3.5" /></button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            </>
          ) : (
            <>
              {/* Resumo */}
              <section className="space-y-2">
                {toAdd.map(e => (
                  <div key={e.id} className="flex items-center justify-between gap-3 p-3 rounded-xl border border-emerald-500/30 bg-emerald-500/5">
                    <span className="text-sm text-zinc-100"><strong className="text-emerald-400">Entra</strong> · {e.name} · {qty[e.id]} un.</span>
                    <span className="text-sm font-semibold text-emerald-400 shrink-0">+ {brl(e.daily_rate * (qty[e.id] || 0) * days)}</span>
                  </div>
                ))}
                {toRemove.map(i => (
                  <div key={i.id} className="flex items-center justify-between gap-3 p-3 rounded-xl border border-red-500/30 bg-red-500/5">
                    <span className="text-sm text-zinc-100">
                      <strong className="text-red-400">Sai</strong> · {i.equipment?.name}
                      <span className="block text-xs text-zinc-500">{removalInfo(i).mode === 'now' ? 'sai na hora' : 'a locadora precisa aceitar'}</span>
                    </span>
                    <span className="text-sm font-semibold text-red-400 shrink-0">− {brl(i.total_amount || 0)}</span>
                  </div>
                ))}
                {deliveryChanged && (
                  <div className="p-3 rounded-xl border border-sky-500/30 bg-sky-500/5">
                    <p className="text-sm text-zinc-100">
                      <strong className="text-sky-400">Modalidade</strong> · {methodLabel(currentMethod)} → {methodLabel(method)}
                    </p>
                    {method === 'delivery' && <p className="text-xs text-zinc-500 mt-0.5">{address.trim()} · recebe: {contact.trim()}</p>}
                  </div>
                )}
                <div className="flex justify-between pt-2 text-sm">
                  <span className="text-zinc-400">Diferença estimada</span>
                  <span className="font-bold text-white">{addTotal - removeTotal >= 0 ? '+ ' : '− '}{brl(Math.abs(addTotal - removeTotal))}</span>
                </div>
              </section>

              {/* O que acontece depois */}
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
                <p className="text-sm font-semibold text-white mb-3">O que acontece depois</p>
                <ol className="space-y-2.5">
                  {[
                    'A locadora recebe a sua alteração e aprova ou recusa cada mudança.',
                    toAdd.length > 0 ? 'Os itens novos são separados junto com o resto do pedido.' : null,
                    ratifies ? 'Um novo contrato é gerado (ratificação) e as duas partes assinam de novo.' : 'O contrato sai com a lista final, depois da separação.',
                    'Você acompanha tudo e é avisado em cada etapa.',
                  ].filter(Boolean).map((t, n) => (
                    <li key={n} className="flex gap-3 text-sm text-zinc-400 leading-snug">
                      <span className="w-5 h-5 rounded-full bg-primary/10 text-primary text-[11px] font-bold flex items-center justify-center shrink-0">{n + 1}</span>
                      {t}
                    </li>
                  ))}
                </ol>
              </section>
            </>
          )}
        </div>

        {/* Rodapé */}
        <div className="p-4 border-t border-zinc-800 flex gap-2" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 16px)' }}>
          {step === 2 && (
            <Button variant="ghost" onClick={() => setStep(1)} className="h-12 rounded-xl text-zinc-300 font-semibold gap-1.5">
              <ArrowLeft className="h-4 w-4" /> Voltar
            </Button>
          )}
          {step === 1 ? (
            <Button disabled={nothing || deliveryIncomplete} onClick={() => setStep(2)} className="flex-1 h-12 rounded-xl font-semibold">
              {nothing ? 'Escolha o que mudar' : deliveryIncomplete ? 'Preencha o endereço e quem recebe' : `Revisar (${changeCount} ${changeCount === 1 ? 'mudança' : 'mudanças'})`}
            </Button>
          ) : (
            <Button disabled={saving} onClick={submit} className="flex-1 h-12 rounded-xl font-semibold">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Enviar alteração'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
