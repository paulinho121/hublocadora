-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V56_DELIVERY_METHOD_CHANGE
--
-- MUDAR A MODALIDADE NA ALTERAÇÃO DO PEDIDO (retirada ↔ entrega no local)
--   - O cliente pede pela janela "Solicitar alteração".
--   - Se nenhum item foi aprovado ainda, vale na hora.
--   - Se já foi aprovado, a locadora aceita ou recusa; se aceitar, o contrato em
--     aberto/assinado é anulado e refeito (as duas partes assinam de novo).
--   - Só enquanto nada saiu: com algum item a caminho, entregue ou com o cliente,
--     não dá mais para trocar.
--   - O cliente deixa de conseguir mudar a modalidade direto na tabela.
--
-- Rode depois da V55. Pode rodar mais de uma vez.
-- ==============================================================================


-- ── 1. Pedido de troca pendente (por item; o pedido inteiro recebe o mesmo) ──────
ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS delivery_change jsonb;


-- ── 2. Proteção dos pedidos (V50) + modalidade travada para o cliente ───────────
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
        NEW.delivery_change := NULL;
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
    -- Modalidade (retirada/entrega) só muda pelo pedido de alteração (request_delivery_change)
    NEW.delivery_method := OLD.delivery_method;
    NEW.delivery_address := OLD.delivery_address;
    NEW.delivery_contact := OLD.delivery_contact;
    NEW.delivery_change := OLD.delivery_change;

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


-- ── 3. Ainda dá para trocar a modalidade? (nada saiu nem está com o cliente) ─────
CREATE OR REPLACE FUNCTION public.order_accepts_delivery_change(p_group_key uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT public.order_accepts_changes(p_group_key) AND NOT EXISTS (
        SELECT 1 FROM public.bookings b
        LEFT JOIN public.deliveries d ON d.booking_id = b.id
        WHERE COALESCE(b.project_id, b.id) = p_group_key
          AND b.status NOT IN ('rejected', 'cancelled')
          AND (b.status IN ('active', 'completed')
               OR COALESCE(d.status, 'pending') IN ('shipped', 'delivered', 'confirmed'))
    );
$$;

GRANT EXECUTE ON FUNCTION public.order_accepts_delivery_change(uuid) TO authenticated;


-- ── 4. Cliente pede a troca ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.request_delivery_change(
    p_group_key uuid, p_method text, p_address text DEFAULT NULL, p_contact text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_address text := NULLIF(btrim(COALESCE(p_address, '')), '');
    v_contact text := NULLIF(btrim(COALESCE(p_contact, '')), '');
    v_change jsonb;
    r record;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.bookings
                   WHERE COALESCE(project_id, id) = p_group_key AND renter_id = auth.uid()) THEN
        RAISE EXCEPTION 'Pedido não encontrado.';
    END IF;
    IF p_method NOT IN ('pickup', 'delivery') THEN
        RAISE EXCEPTION 'Escolha retirada ou entrega.';
    END IF;
    IF p_method = 'delivery' AND (v_address IS NULL OR v_contact IS NULL) THEN
        RAISE EXCEPTION 'Para entrega, informe o endereço e quem vai receber.';
    END IF;
    IF NOT public.order_accepts_delivery_change(p_group_key) THEN
        RAISE EXCEPTION 'O pedido já saiu ou está com você: não dá mais para trocar a modalidade.';
    END IF;

    IF p_method = 'pickup' THEN
        v_address := NULL;
        v_contact := NULL;
    END IF;

    -- Itens ainda não aprovados: a troca vale na hora
    UPDATE public.bookings
       SET delivery_method = p_method, delivery_address = v_address, delivery_contact = v_contact, delivery_change = NULL
     WHERE COALESCE(project_id, id) = p_group_key AND renter_id = auth.uid() AND status = 'pending';

    -- Itens aprovados: vira pedido para a locadora (só onde a modalidade muda de fato)
    v_change := jsonb_build_object('method', p_method, 'address', v_address, 'contact', v_contact, 'requested_at', now());
    UPDATE public.bookings
       SET delivery_change = v_change
     WHERE COALESCE(project_id, id) = p_group_key AND renter_id = auth.uid() AND status = 'approved'
       AND (delivery_method IS DISTINCT FROM p_method
            OR delivery_address IS DISTINCT FROM v_address
            OR delivery_contact IS DISTINCT FROM v_contact);

    IF NOT FOUND THEN
        RETURN 'applied';
    END IF;

    FOR r IN
        SELECT DISTINCT ON (company_id) id FROM public.bookings
        WHERE COALESCE(project_id, id) = p_group_key AND delivery_change IS NOT NULL
        ORDER BY company_id, created_at
    LOOP
        PERFORM public.notify_booking_company(r.id, 'Pedido de troca de modalidade',
            'O cliente pediu para ' || CASE WHEN p_method = 'delivery' THEN 'receber o pedido no local' ELSE 'retirar o pedido na locadora' END
            || '. Aceite ou recuse no pedido (se aceitar, o contrato é refeito).', 'booking');
    END LOOP;
    RETURN 'requested';
END;
$$;

GRANT EXECUTE ON FUNCTION public.request_delivery_change(uuid, text, text, text) TO authenticated;


-- ── 5. Locadora aceita ou recusa ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.decide_delivery_change(p_group_key uuid, p_company_id uuid, p_approve boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_ids uuid[];
    v_renter uuid;
    v_change jsonb;
    v_id uuid;
BEGIN
    IF NOT (public.cinehub_is_admin() OR p_company_id = public.get_my_company_id()) THEN
        RAISE EXCEPTION 'Pedido não encontrado.';
    END IF;

    SELECT array_agg(id), min(renter_id::text)::uuid, (array_agg(delivery_change))[1]
      INTO v_ids, v_renter, v_change
      FROM public.bookings
     WHERE COALESCE(project_id, id) = p_group_key AND company_id = p_company_id AND delivery_change IS NOT NULL;

    IF v_ids IS NULL THEN
        RAISE EXCEPTION 'Não há pedido de troca de modalidade neste pedido.';
    END IF;

    IF p_approve THEN
        IF NOT public.order_accepts_delivery_change(p_group_key) THEN
            RAISE EXCEPTION 'O pedido já saiu: não dá mais para trocar a modalidade.';
        END IF;
        UPDATE public.bookings
           SET delivery_method = v_change->>'method',
               delivery_address = v_change->>'address',
               delivery_contact = v_change->>'contact',
               delivery_change = NULL
         WHERE id = ANY (v_ids);
        -- Endereço mudou: o destino do mapa é calculado de novo
        UPDATE public.deliveries SET dest_lat = NULL, dest_lng = NULL WHERE booking_id = ANY (v_ids);
        -- Contrato: anula o atual e gera de novo (as duas partes assinam outra vez)
        FOREACH v_id IN ARRAY v_ids LOOP
            PERFORM public.void_booking_contracts(v_id, 'Modalidade alterada: um novo contrato foi gerado.');
        END LOOP;
        PERFORM public.ensure_rental_contract(p_group_key, p_company_id);
    ELSE
        UPDATE public.bookings SET delivery_change = NULL WHERE id = ANY (v_ids);
    END IF;

    INSERT INTO public.notifications (user_id, title, message, type)
    VALUES (v_renter,
            CASE WHEN p_approve THEN 'Modalidade alterada' ELSE 'Troca de modalidade recusada' END,
            CASE WHEN p_approve
                 THEN 'A locadora aceitou: o pedido agora é ' || CASE WHEN v_change->>'method' = 'delivery' THEN 'entrega no local' ELSE 'retirada na locadora' END || '.'
                 ELSE 'A locadora manteve a modalidade do pedido. Fale com ela pelo chat do pedido.' END,
            'booking');
END;
$$;

GRANT EXECUTE ON FUNCTION public.decide_delivery_change(uuid, uuid, boolean) TO authenticated;
