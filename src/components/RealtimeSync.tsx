import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/contexts/AuthContext';
import { useTenant } from '@/contexts/TenantContext';
import { playSound, unlockAudioOnFirstGesture, SoundKind } from '@/lib/sounds';

/**
 * Mantém pedidos, entregas e prorrogações em tempo real para todo usuário logado.
 *
 * Sem filtro por empresa: o Supabase só entrega os eventos das linhas que o usuário
 * pode ler (RLS) — a locadora recebe os pedidos dela, o cliente os que ele fez.
 * Cada mudança invalida as consultas afetadas; várias mudanças seguidas (ex.: aprovar
 * um pedido cria a entrega) viram uma só atualização.
 *
 * Requer as tabelas na publicação supabase_realtime (V43; contratos na V46).
 *
 * Também toca um som (dos dois lados) quando o pedido muda de etapa, chega pedido
 * novo, mensagem ou o contrato muda. Só a ETAPA conta: atualizações de GPS do
 * motorista não tocam nada.
 */

const KEYS_BY_TABLE: Record<string, string[]> = {
  bookings: [
    'bookings', 'all-bookings', 'admin-bookings', 'admin-stats', 'projects',
    'marketplace-active-bookings', 'availability', 'equipment-occupied',
    'reports-bookings', 'network-report-bookings', 'payments-approved', 'rental-contracts',
  ],
  deliveries: ['deliveries', 'bookings', 'projects'],
  booking_extensions: ['booking-extensions', 'booking-extensions-pending', 'bookings'],
  rental_contracts: ['rental-contracts', 'expedition-orders'],
  order_messages: ['order-messages', 'order-messages-unread'],
  order_boletos: ['order-boletos'],
};

const BATCH_MS = 300;

// Etapas que soam como "deu certo" (o resto é só "mudou de etapa")
const SUCCESS_STATUSES = new Set(['delivered', 'confirmed', 'completed', 'signed']);

export function RealtimeSync() {
  const { user } = useAuth();
  const { tenantId, expedition } = useTenant();
  // Locadora em que a pessoa trabalha (dona ou expedição): mensagem do próprio lado não toca
  const myCompanyRef = useRef<string | null>(null);
  myCompanyRef.current = tenantId || expedition?.company_id || null;
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!user) return;

    const pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (table: string) => {
      KEYS_BY_TABLE[table]?.forEach(k => pending.add(k));
      if (timer) return;
      timer = setTimeout(() => {
        pending.forEach(key => queryClient.invalidateQueries({ queryKey: [key] }));
        pending.clear();
        timer = null;
      }, BATCH_MS);
    };

    unlockAudioOnFirstGesture();

    // Etapa anterior de cada linha: o que já está na tela (cache) ou o último evento visto
    const seen = new Map<string, string>();
    const cachedStatus = (table: string, id: string): string | undefined => {
      if (seen.has(`${table}:${id}`)) return seen.get(`${table}:${id}`);
      if (table === 'rental_contracts') {
        for (const [, data] of queryClient.getQueriesData<any[]>({ queryKey: ['rental-contracts'] })) {
          const hit = Array.isArray(data) ? data.find(c => c?.id === id) : undefined;
          if (hit) return hit.status;
        }
        return undefined;
      }
      for (const [, data] of queryClient.getQueriesData<any[]>({ queryKey: ['bookings'] })) {
        if (!Array.isArray(data)) continue;
        for (const b of data) {
          if (table === 'bookings' && b?.id === id) return b.status;
          if (table === 'deliveries') {
            const d = (Array.isArray(b?.delivery) ? b.delivery : [b?.delivery]).find((x: any) => x?.id === id);
            if (d) return d.status;
          }
        }
      }
      return undefined;
    };

    const soundFor = (table: string, payload: any): SoundKind | null => {
      const row = payload.new || {};
      if (table === 'order_messages') {
        if (payload.eventType !== 'INSERT' || row.sender_id === user.id) return null;
        if (row.sender_role === 'provider' && row.company_id === myCompanyRef.current) return null;
        return 'message';
      }
      if (table === 'bookings' && payload.eventType === 'INSERT') return 'order';
      if (table === 'booking_extensions') return payload.eventType === 'INSERT' || payload.eventType === 'UPDATE' ? 'status' : null;
      if (!['bookings', 'deliveries', 'rental_contracts'].includes(table) || payload.eventType !== 'UPDATE' || !row.id || !row.status) return null;
      const before = payload.old?.status ?? cachedStatus(table, row.id);
      seen.set(`${table}:${row.id}`, row.status);
      if (!before || before === row.status) return null;
      return SUCCESS_STATUSES.has(row.status) ? 'success' : 'status';
    };

    let channel = supabase.channel(`realtime-sync-${user.id}`);
    for (const table of Object.keys(KEYS_BY_TABLE)) {
      channel = channel.on('postgres_changes', { event: '*', schema: 'public', table }, (payload: any) => {
        const sound = soundFor(table, payload);
        if (sound) playSound(sound);
        schedule(table);
      });
    }
    channel.subscribe();

    // Ao voltar para o app (tela bloqueada, troca de aba), busca o que pode ter mudado
    const onVisible = () => {
      if (document.visibilityState === 'visible') Object.keys(KEYS_BY_TABLE).forEach(schedule);
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      supabase.removeChannel(channel);
    };
  }, [user?.id, queryClient]);

  return null;
}
