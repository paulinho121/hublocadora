import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CheckCircle2, ClipboardCheck, KeyRound, Loader2, Navigation, PackageCheck, Store, Truck } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { supabase } from '@/lib/supabase';
import { friendlyError } from '@/lib/errors';
import { OrderProgress } from './OrderProgress';
import { DriverTrackingModal } from './DriverTrackingModal';
import { OrderPhotoGallery, StagePhotos, useOrderPhotos } from './OrderPhotos';

/**
 * Andamento ÚNICO do pedido de uma locadora: todos os itens dela andam juntos
 * (separação → pronto → contrato → saída → entrega → recebimento). No banco cada
 * item continua com a sua entrega; aqui cada botão vale para todas de uma vez.
 */

const STAGES = ['pending', 'picking', 'ready', 'shipped', 'delivered', 'confirmed'] as const;
type Stage = typeof STAGES[number];

const getDelivery = (b: any) => {
  const d = b.delivery || b.deliveries;
  return Array.isArray(d) ? d[0] : d || null;
};

/** Itens que seguem para entrega (aprovados ou já com o cliente) */
export const fulfillmentItems = (items: any[]) =>
  items.filter(i => ['approved', 'active', 'completed'].includes(i.status));

/** O item cuja entrega carrega o GPS e o mapa do pedido (o mais antigo) */
export const trackingItem = (items: any[]) =>
  [...fulfillmentItems(items)].sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''))[0] || null;

/** Etapa do pedido = a do item menos avançado */
export function orderStage(items: any[]): Stage | null {
  const live = fulfillmentItems(items);
  if (live.length === 0) return null;
  let min = STAGES.length - 1;
  for (const i of live) {
    const idx = STAGES.indexOf((getDelivery(i)?.status || 'pending') as Stage);
    min = Math.min(min, idx < 0 ? 0 : idx);
  }
  return STAGES[min];
}

interface OrderFulfillmentPanelProps {
  /** Itens do pedido de UMA locadora */
  items: any[];
  role: 'renter' | 'provider';
  /** Nome da locadora (quando o pedido tem mais de uma) */
  companyLabel?: string;
}

export function OrderFulfillmentPanel({ items, role, companyLabel }: OrderFulfillmentPanelProps) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState('');
  const [serials, setSerials] = useState<Record<string, string>>({});
  // Itens marcados como "sem nº de série" (por entrega)
  const [noSerial, setNoSerial] = useState<Record<string, boolean>>({});
  const [tracking, setTracking] = useState<any | null>(null);
  const live = fulfillmentItems(items);
  const stage = orderStage(items);
  const lead = trackingItem(items);
  const groupKey = lead ? (lead.project_id || lead.id) : '';
  const photoCompany = lead?.company_id || '';
  // Fotos do pedido: o cliente precisa de ao menos uma da chegada para confirmar
  const { data: orderPhotos = [] } = useOrderPhotos(groupKey, photoCompany);
  const receiptPhotos = orderPhotos.filter(p => p.stage === 'receipt').length;

  if (!stage || live.length === 0) return null;

  const leadDelivery = getDelivery(lead);
  const delivery = lead?.delivery_method === 'delivery';
  const deliveryIds = live.map(i => getDelivery(i)?.id).filter(Boolean) as string[];
  // A barra segue a etapa do pedido (o item menos adiantado): com um item novo em
  // separação, ela não pode mostrar "Entregue" só porque os outros já estão com o cliente
  const bookingStatus = live.every(i => i.status === 'completed')
    ? 'completed'
    : stage === 'confirmed' ? 'active' : 'approved';

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['bookings'] });
    queryClient.invalidateQueries({ queryKey: ['deliveries'] });
    queryClient.invalidateQueries({ queryKey: ['rental-contracts'] });
    queryClient.invalidateQueries({ queryKey: ['receipt-photos'] });
  };

  const run = async (fn: () => Promise<void>, success: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(success);
      refresh();
    } catch (e) {
      toast.error(friendlyError(e, 'Não foi possível concluir. Tente novamente.'));
      refresh();
    } finally {
      setBusy(false);
    }
  };

  // Todas as entregas da locadora neste pedido vão para a mesma etapa
  const setAll = async (status: Stage, extra?: (id: string) => Record<string, any>) => {
    for (const i of live) {
      const d = getDelivery(i);
      if (!d?.id || STAGES.indexOf(d.status) >= STAGES.indexOf(status)) continue;
      const { error } = await supabase.from('deliveries').update({ status, ...(extra?.(d.id) || {}) }).eq('id', d.id);
      if (error) throw error;
    }
  };

  const startPicking = () => run(() => setAll('picking'), 'Separação iniciada para todos os itens.');

  // Cada item: nº de série (sai no contrato) ou "sem nº de série"
  const serialOf = (d: any) => (serials[d.id] ?? d.serial_number ?? '').trim();
  const noSerialOf = (d: any) => noSerial[d.id] ?? !!d.no_serial;
  const missingSerial = live.filter(i => {
    const d = getDelivery(i);
    return d?.id && !serialOf(d) && !noSerialOf(d);
  }).length;

  const finishPicking = () => run(
    () => setAll('ready', id => {
      const d = live.map(getDelivery).find((x: any) => x?.id === id) || { id };
      return noSerialOf(d)
        ? { serial_number: null, no_serial: true }
        : { serial_number: serialOf(d) || null, no_serial: false };
    }),
    'Separação concluída. O contrato foi enviado para assinatura.',
  );

  const ship = () => run(async () => {
    await setAll('shipped');
    if (leadDelivery) setTracking({ ...leadDelivery, booking: { delivery_address: lead.delivery_address } });
  }, 'Pedido despachado. Compartilhe o GPS para o cliente acompanhar.');

  const confirmWithCode = () => run(async () => {
    const { data: ok, error } = await supabase.rpc('verify_delivery_token', { p_delivery_id: leadDelivery.id, p_token: token.trim() });
    if (error) throw error;
    if (!ok) throw new Error('Código inválido. Peça o código ao cliente.');
    setToken('');
  }, delivery ? 'Entrega confirmada para todos os itens.' : 'Retirada confirmada para todos os itens.');

  // Cliente: recebeu tudo
  const confirmReceipt = () => run(async () => {
    if (receiptPhotos === 0) throw new Error('Tire pelo menos uma foto dos equipamentos que chegaram.');
    for (const i of live) {
      const d = getDelivery(i);
      if (d?.status !== 'delivered') continue;
      const { error } = await supabase.from('deliveries').update({ status: 'confirmed' }).eq('id', d.id);
      if (error) throw error;
      const { error: bErr } = await supabase.from('bookings').update({ status: 'active' }).eq('id', i.id);
      if (bErr) throw bErr;
    }
  }, 'Recebimento confirmado. Boa gravação!');

  // ── Texto da etapa ──
  const text: Record<Stage, string> = role === 'provider'
    ? {
        pending: 'Pedido aprovado. Comece a separar todos os itens.',
        picking: 'Separando. Confira os itens e, se quiser, anote o número de série.',
        ready: delivery
          ? 'Tudo separado. Com o contrato assinado pelas duas partes, é só despachar.'
          : 'Pronto para RETIRADA: o cliente escolheu buscar na locadora, então não há envio. Quando ele chegar, digite o código de 4 dígitos que aparece no pedido dele e confirme a retirada.',
        shipped: 'A caminho do cliente. Na entrega, peça o código ao cliente.',
        delivered: 'Entregue. Aguardando o cliente confirmar o recebimento.',
        confirmed: 'Com o cliente.',
      }
    : {
        pending: 'Pedido aprovado. A locadora vai separar os seus equipamentos.',
        picking: 'A locadora está separando os seus equipamentos.',
        ready: delivery
          ? 'Tudo separado. Assine o contrato para a locadora despachar.'
          : 'Tudo separado. Assine o contrato e retire na locadora com o código.',
        shipped: 'Seu pedido está a caminho. Passe o código ao motorista na entrega.',
        delivered: 'Entregue. Confira tudo e confirme o recebimento.',
        confirmed: 'Você recebeu o pedido.',
      };

  const tokenInput = (
    <div className="flex flex-col sm:flex-row gap-2">
      <div className="relative flex-1">
        <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
        <input
          value={token}
          onChange={e => setToken(e.target.value.replace(/\D/g, '').slice(0, 4))}
          inputMode="numeric"
          placeholder="Código do cliente"
          aria-label="Código de recebimento do cliente"
          className="w-full h-12 bg-zinc-950 border border-zinc-800 rounded-xl pl-9 pr-3 text-lg font-bold tracking-[0.3em] text-white placeholder:text-sm placeholder:font-normal placeholder:tracking-normal placeholder:text-zinc-500 focus:outline-none focus:border-primary/50"
        />
      </div>
      <Button disabled={busy || token.length < 4} onClick={confirmWithCode} title={token.length < 4 ? 'Digite os 4 dígitos do código do cliente' : undefined} className="h-12 rounded-xl font-semibold px-6 bg-emerald-600 hover:bg-emerald-500">
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : delivery ? 'Confirmar entrega' : 'Confirmar retirada'}
      </Button>
    </div>
  );

  return (
    <section className="rounded-2xl border border-zinc-800 bg-zinc-900/30 p-5 md:p-6 space-y-4" aria-label="Andamento do pedido">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-white flex items-center gap-2">
            {delivery ? <Truck className="h-4 w-4 text-primary" /> : <Store className="h-4 w-4 text-primary" />}
            Andamento do pedido{companyLabel ? ` · ${companyLabel}` : ''}
          </h3>
          <p className="text-xs text-zinc-500 mt-0.5">
            {live.length} {live.length === 1 ? 'item' : 'itens'} · {delivery ? 'entrega no local' : 'retirada na locadora'} · tudo junto
          </p>
        </div>
      </div>

      <OrderProgress bookingStatus={bookingStatus} deliveryStatus={stage} />

      <p className="text-sm text-zinc-300">{text[stage]}</p>

      {/* ── Locadora ── */}
      {role === 'provider' && (
        <>
          {stage === 'pending' && (
            <Button disabled={busy} onClick={startPicking} className="w-full sm:w-auto h-12 rounded-xl font-semibold gap-2">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><ClipboardCheck className="h-4 w-4" /> Iniciar separação</>}
            </Button>
          )}

          {stage === 'picking' && (
            <div className="space-y-3">
              <div className="space-y-2">
                {live.map(i => {
                  const d = getDelivery(i);
                  if (!d?.id) return null;
                  const none = noSerialOf(d);
                  return (
                    <div key={i.id} className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-3">
                      <span className="text-sm text-zinc-300 sm:w-48 truncate">{i.equipment?.name} · {i.quantity || 1} un.</span>
                      <input
                        value={none ? '' : (serials[d.id] ?? d.serial_number ?? '')}
                        onChange={e => setSerials(prev => ({ ...prev, [d.id]: e.target.value }))}
                        disabled={none}
                        placeholder={none ? 'Sem nº de série' : (i.quantity || 1) > 1 ? 'Nº de série (separe por vírgula)' : 'Nº de série'}
                        aria-label={`Número de série: ${i.equipment?.name}`}
                        className="flex-1 h-11 bg-zinc-950 border border-zinc-800 rounded-xl px-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50 disabled:opacity-50"
                      />
                      <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer select-none shrink-0">
                        <input type="checkbox" checked={none} onChange={e => setNoSerial(prev => ({ ...prev, [d.id]: e.target.checked }))} className="h-4 w-4 accent-zinc-400" />
                        Não tem nº de série
                      </label>
                    </div>
                  );
                })}
              </div>
              {missingSerial > 0 && (
                <p className="text-xs text-zinc-500">
                  Informe o nº de série de cada item (ele sai no contrato) ou marque "Não tem nº de série".
                  <span className="text-amber-300"> Falta em {missingSerial} {missingSerial === 1 ? 'item' : 'itens'}.</span>
                </p>
              )}
              <Button disabled={busy || missingSerial > 0} onClick={finishPicking} className="w-full sm:w-auto h-12 rounded-xl font-semibold gap-2 bg-emerald-600 hover:bg-emerald-500">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><PackageCheck className="h-4 w-4" /> Concluir separação de tudo</>}
              </Button>
            </div>
          )}

          {/* Foto da saída: prova do que foi entregue (a expedição é obrigada; a locadora pode) */}
          {(stage === 'ready' || stage === 'shipped') && lead && (
            <StagePhotos groupKey={groupKey} companyId={photoCompany} stage="dispatch"
              title="Fotos da saída" hint="Fotografe os equipamentos antes de sair. O cliente também vê." />
          )}

          {stage === 'ready' && (delivery ? (
            <Button disabled={busy} onClick={ship} className="w-full sm:w-auto h-12 rounded-xl font-semibold gap-2">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><Truck className="h-4 w-4" /> Despachar pedido</>}
            </Button>
          ) : tokenInput)}

          {stage === 'shipped' && (
            <div className="space-y-2">
              {tokenInput}
              {leadDelivery && (
                <Button variant="outline" onClick={() => setTracking({ ...leadDelivery, booking: { delivery_address: lead.delivery_address } })} className="h-11 rounded-xl border-zinc-700 text-sm font-semibold gap-2">
                  <Navigation className="h-4 w-4" /> Abrir mapa da entrega
                </Button>
              )}
            </div>
          )}
        </>
      )}

      {/* ── Cliente: recebeu tudo ── */}
      {role === 'renter' && stage === 'delivered' && (
        <div className="space-y-4">
          <StagePhotos groupKey={groupKey} companyId={photoCompany} stage="receipt" required disabled={busy}
            title="Fotos da chegada" hint="Fotografe os equipamentos como chegaram. Fica de prova para você e para a locadora." />
          <Button disabled={busy || receiptPhotos === 0} onClick={confirmReceipt}
            title={receiptPhotos === 0 ? 'Tire pelo menos uma foto dos equipamentos' : undefined}
            className="w-full sm:w-auto h-12 rounded-xl font-semibold gap-2 bg-emerald-600 hover:bg-emerald-500">
            {busy
              ? <><Loader2 className="h-4 w-4 animate-spin" /> Confirmando…</>
              : <><CheckCircle2 className="h-4 w-4" /> Recebi tudo — confirmar</>}
          </Button>
        </div>
      )}

      {/* Fotos de todas as etapas: o que saiu, o que chegou e o que voltou */}
      {lead && !(role === 'provider' && (stage === 'ready' || stage === 'shipped')) && !(role === 'renter' && stage === 'delivered') && (
        <OrderPhotoGallery groupKey={groupKey} companyId={photoCompany} />
      )}

      {tracking && <DriverTrackingModal delivery={tracking} onClose={() => setTracking(null)} />}
    </section>
  );
}
