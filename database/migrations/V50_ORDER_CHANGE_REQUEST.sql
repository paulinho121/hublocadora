-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V50_ORDER_CHANGE_REQUEST
--
-- "SOLICITAR ALTERAÇÃO" DEPOIS DA SEPARAÇÃO / DO CONTRATO
--   Antes (V48) o pedido travava assim que algum item ficava "Pronto". Agora o
--   cliente pode acrescentar e remover itens enquanto o pedido não está em
--   devolução nem encerrado:
--   - Acrescentar: o item novo entra "aguardando aprovação"; depois de aprovado e
--     separado, o contrato é refeito (ratificação) e as duas partes assinam de novo.
--   - Remover: item pendente sai na hora; item aprovado que ainda não está com o
--     cliente vira pedido de remoção (a locadora aceita e o contrato é refeito).
--     Item que já está com o cliente sai pela devolução.
--   A ratificação do contrato usa o que já existe (V46/V48): o contrato em aberto
--   ou assinado dos itens alterados é anulado e um novo é gerado.
--
-- Rode depois da V49. Pode rodar mais de uma vez.
-- ==============================================================================


-- ── 1. O pedido ainda aceita alterações? (não está em devolução nem encerrado) ──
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
               OR COALESCE(d.reverse_logistics_status, 'not_started') NOT IN ('not_started', 'cancelled'))
    );
$$;

GRANT EXECUTE ON FUNCTION public.order_accepts_changes(uuid) TO authenticated;


-- ── 2. Proteção dos pedidos: item novo pode entrar enquanto o pedido aceita alterações ──
CREATE OR REPLACE FUNCTION public.protect_booking_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER  -- precisa ver o current_user de quem chamou (ver is_direct_api_call)
SET search_path = public
AS $$
DECLARE
    v_my_company uuid := public.get_my_company_id();
    v_is_provider boolean;
BEGIN
    IF NOT public.is_direct_api_call() OR public.cinehub_is_admin() THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        -- Toda reserva nasce pendente, da locadora dona do equipamento, para quem a criou
        NEW.status := 'pending';
        NEW.renter_id := auth.uid();
        NEW.subrental_company_id := NULL;
        NEW.removal_requested_at := NULL;
        SELECT company_id INTO NEW.company_id FROM public.equipments WHERE id = NEW.equipment_id;
        IF NEW.company_id IS NULL THEN
            RAISE EXCEPTION 'Equipamento não encontrado.';
        END IF;
        -- Item acrescentado a um pedido que já existe
        IF NEW.project_id IS NOT NULL THEN
            IF NOT EXISTS (SELECT 1 FROM public.projects WHERE id = NEW.project_id AND renter_id = auth.uid()) THEN
                RAISE EXCEPTION 'Pedido não encontrado.';
            END IF;
            IF NOT public.order_accepts_changes(NEW.project_id) THEN
                RAISE EXCEPTION 'Este pedido já está em devolução ou foi encerrado. Faça um novo pedido.';
            END IF;
        END IF;
        RETURN NEW;
    END IF;

    -- Campos que identificam a reserva nunca mudam pela API
    NEW.renter_id := OLD.renter_id;
    NEW.company_id := OLD.company_id;
    NEW.equipment_id := OLD.equipment_id;

    v_is_provider := v_my_company IS NOT NULL AND (
        OLD.company_id = v_my_company
        OR OLD.subrental_company_id = v_my_company
        OR (OLD.origin_branch_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.branches b
            WHERE b.id = OLD.origin_branch_id AND b.company_id = v_my_company))
    ) OR (OLD.origin_branch_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.branches b
            WHERE b.id = OLD.origin_branch_id AND b.manager_email = (auth.jwt() ->> 'email')));

    IF v_is_provider THEN
        RETURN NEW; -- a locadora gerencia a própria reserva (aprovar, editar, concluir)
    END IF;

    -- Locatário: não altera valores, quantidades, datas nem o pedido de remoção…
    NEW.total_amount := OLD.total_amount;
    NEW.quantity := OLD.quantity;
    NEW.start_date := OLD.start_date;
    NEW.end_date := OLD.end_date;
    NEW.shoot_dates := OLD.shoot_dates;
    NEW.shoot_start_date := OLD.shoot_start_date;
    NEW.shoot_end_date := OLD.shoot_end_date;
    NEW.subrental_company_id := OLD.subrental_company_id;
    NEW.origin_branch_id := OLD.origin_branch_id;
    NEW.removal_requested_at := OLD.removal_requested_at;

    -- …e só faz estas transições de status
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
        (NEW.status = 'cancelled' AND OLD.status = 'pending')       -- aprovado: request_item_removal
        OR (NEW.status = 'active' AND OLD.status = 'approved')      -- confirmou o recebimento
        OR (NEW.status = 'completed' AND OLD.status = 'active')     -- devolução concluída
    ) THEN
        RAISE EXCEPTION 'Alteração de status não permitida: % → %', OLD.status, NEW.status;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_booking_fields ON public.bookings;
CREATE TRIGGER trg_protect_booking_fields
    BEFORE INSERT OR UPDATE ON public.bookings
    FOR EACH ROW EXECUTE FUNCTION public.protect_booking_fields();


-- ── 3. Remover item: também depois da separação (se ainda não está com o cliente) ──
CREATE OR REPLACE FUNCTION public.request_item_removal(p_booking_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_b record;
    v_name text;
BEGIN
    SELECT * INTO v_b FROM public.bookings WHERE id = p_booking_id;
    IF v_b.id IS NULL OR v_b.renter_id <> auth.uid() THEN
        RAISE EXCEPTION 'Pedido não encontrado.';
    END IF;
    IF NOT public.order_accepts_changes(COALESCE(v_b.project_id, v_b.id)) THEN
        RAISE EXCEPTION 'Este pedido já está em devolução ou foi encerrado e não pode mais ser alterado.';
    END IF;
    -- Item que já está com o cliente sai pela devolução, não por aqui
    IF EXISTS (SELECT 1 FROM public.deliveries d WHERE d.booking_id = p_booking_id AND d.status IN ('delivered', 'confirmed'))
       OR v_b.status IN ('active', 'completed') THEN
        RAISE EXCEPTION 'Este item já está com você. Para devolver antes, use "Devolver".';
    END IF;
    SELECT name INTO v_name FROM public.equipments WHERE id = v_b.equipment_id;

    IF v_b.status = 'pending' THEN
        UPDATE public.bookings SET status = 'cancelled' WHERE id = p_booking_id;
        PERFORM public.notify_booking_company(p_booking_id, 'Item removido do pedido',
            'O cliente removeu ' || COALESCE(v_name, 'um equipamento') || ' do pedido.', 'booking');
        RETURN 'cancelled';
    END IF;

    IF v_b.status <> 'approved' THEN
        RAISE EXCEPTION 'Este item não pode mais ser removido.';
    END IF;
    IF v_b.removal_requested_at IS NOT NULL THEN
        RAISE EXCEPTION 'A remoção deste item já está aguardando a locadora.';
    END IF;

    UPDATE public.bookings SET removal_requested_at = now() WHERE id = p_booking_id;
    PERFORM public.notify_booking_company(p_booking_id, 'Pedido de remoção de item',
        'O cliente pediu para remover ' || COALESCE(v_name, 'um equipamento') || ' do pedido. Aceite ou recuse no pedido (se aceitar, o contrato é refeito).', 'booking');
    RETURN 'requested';
END;
$$;

GRANT EXECUTE ON FUNCTION public.request_item_removal(uuid) TO authenticated;
