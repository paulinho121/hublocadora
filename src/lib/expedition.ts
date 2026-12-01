import { useQuery } from '@tanstack/react-query';

import { supabase } from '@/lib/supabase';

/**
 * Expedição (V57): funcionário da locadora com login próprio que só separa,
 * anota o nº de série, envia/entrega e recebe as devoluções. Não vê valores.
 */

export interface ExpeditionMembership {
  member_id: string;
  company_id: string;
  company_name: string;
  company_logo: string | null;
  full_name: string | null;
}

export interface ExpeditionItem {
  id: string;
  group_key: string;
  company_id: string;
  status: 'pending' | 'approved' | 'active' | 'completed';
  quantity: number | null;
  start_date: string;
  end_date: string;
  shoot_dates: string[] | null;
  client_os_number: string | null;
  delivery_method: 'pickup' | 'delivery';
  delivery_address: string | null;
  delivery_contact: string | null;
  /** Observação do cliente no pedido */
  notes: string | null;
  /** Cliente pediu para tirar este item */
  removal_requested_at: string | null;
  /** Cliente pediu para trocar retirada ↔ entrega */
  delivery_change: { method: 'pickup' | 'delivery'; address?: string | null; contact?: string | null } | null;
  created_at: string;
  contract_required: boolean;
  contract_signed: boolean;
  project_name: string | null;
  renter_name: string;
  equipment: { name: string; brand: string | null; image: string | null };
  delivery: {
    id: string;
    status: 'pending' | 'picking' | 'ready' | 'shipped' | 'delivered' | 'confirmed' | 'cancelled';
    serial_number: string | null;
    /** Marcado como "sem nº de série" na separação (V61) */
    no_serial?: boolean;
    reverse_logistics_status: string;
    return_method: 'dropoff' | 'pickup' | null;
    reverse_logistics_address: string | null;
    updated_at: string | null;
  } | null;
}

export type ExpeditionAction =
  | 'approve'
  | 'reject'
  | 'removal_approve'
  | 'removal_reject'
  | 'delivery_change_approve'
  | 'delivery_change_reject'
  | 'start_picking'
  | 'finish_picking'
  | 'ship'
  | 'confirm_code'
  | 'return_collect'
  | 'return_receive'
  | 'return_complete';

export async function fetchExpeditionMembership(): Promise<ExpeditionMembership | null> {
  const { data, error } = await supabase.rpc('my_expedition_membership');
  // Sem a V57 a função não existe: ninguém é da expedição
  if (error) return null;
  return (data as ExpeditionMembership | null) || null;
}

/** Pedidos da expedição; sem tempo real (a RLS não libera), atualiza a cada 15s */
export function useExpeditionOrders(enabled = true) {
  return useQuery({
    queryKey: ['expedition-orders'],
    queryFn: async () => {
      const { data, error } = await supabase.rpc('expedition_orders');
      if (error) throw error;
      return (data || []) as ExpeditionItem[];
    },
    enabled,
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
  });
}

export async function runExpeditionAction(
  groupKey: string,
  action: ExpeditionAction,
  /** serials: { [deliveryId]: { serial, none } } — nº de série ou "sem nº de série" */
  opts: { serials?: Record<string, { serial: string; none: boolean }>; token?: string; bookingId?: string } = {},
) {
  const { data, error } = await supabase.rpc('expedition_action', {
    p_group_key: groupKey,
    p_action: action,
    p_serials: opts.serials ?? null,
    p_token: opts.token ?? null,
    p_booking_id: opts.bookingId ?? null,
  });
  if (error) throw error;
  return data as number;
}

/** Número curto do pedido, igual ao do painel da locadora */
export const orderCode = (groupKey: string) => `ORD-${groupKey.slice(0, 8).toUpperCase()}`;
