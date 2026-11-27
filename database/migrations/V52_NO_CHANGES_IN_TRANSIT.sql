-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V52_NO_CHANGES_IN_TRANSIT
--
-- PROBLEMA: com o pedido "a caminho", uma alteração (item acrescentado) fazia o
--   andamento único voltar para a separação, e a locadora ficava sem como
--   confirmar a entrega do que já estava no carro.
--
-- SOLUÇÃO: o pedido não aceita alterações enquanto algum item está a caminho
--   (shipped) ou entregue sem confirmação do cliente (delivered). Antes de sair
--   e depois de recebido, continua valendo (até a devolução começar).
--   Vale para acrescentar (protect_booking_fields) e remover (request_item_removal),
--   que já usam order_accepts_changes (V50).
--
-- Rode depois da V51. Pode rodar mais de uma vez.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.order_accepts_changes(p_group_key uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT NOT EXISTS (
        SELECT 1 FROM public.bookings b
        LEFT JOIN public.deliveries d ON d.booking_id = b.id
        WHERE COALESCE(b.project_id, b.id) = p_group_key
          AND b.status NOT IN ('rejected', 'cancelled')
          AND (b.status = 'completed'
               OR COALESCE(d.status, 'pending') IN ('shipped', 'delivered')
               OR COALESCE(d.reverse_logistics_status, 'not_started') NOT IN ('not_started', 'cancelled'))
    );
$$;

GRANT EXECUTE ON FUNCTION public.order_accepts_changes(uuid) TO authenticated;
