-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V62_ORDER_PHOTOS_AND_EXPEDITION_STOCK
--
-- 1. FOTOS EM CADA ETAPA (prova do que saiu e do que voltou)
--    As fotos do pedido (tabela order_receipt_photos, bucket privado order-photos)
--    passam a ter etapa:
--      dispatch         locadora/expedição, na saída (obrigatória para despachar
--                       ou entregar pela expedição)
--      receipt          cliente, ao confirmar o recebimento
--      return_sent      cliente, ao pedir a devolução
--      return_received  locadora/expedição, na conferência da devolução
--                       (obrigatória para a expedição encerrar)
--    Fotos antigas ficam como "receipt". Ninguém troca nem apaga fotos pelo app.
--
-- 2. ESTOQUE PELA EXPEDIÇÃO
--    A equipe da expedição vê, cadastra e edita os equipamentos da própria
--    locadora (não apaga). Pode enviar fotos de equipamento.
--
-- Rode depois da V61. Pode rodar mais de uma vez.
-- ==============================================================================


-- ── 1. Etapa de cada foto ───────────────────────────────────────────────────────
ALTER TABLE public.order_receipt_photos ADD COLUMN IF NOT EXISTS stage text NOT NULL DEFAULT 'receipt';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_receipt_photos_stage_check') THEN
        ALTER TABLE public.order_receipt_photos
            ADD CONSTRAINT order_receipt_photos_stage_check
            CHECK (stage IN ('dispatch', 'receipt', 'return_sent', 'return_received'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS order_receipt_photos_stage_idx ON public.order_receipt_photos (group_key, stage);

-- Quem envia: cliente (chegada e devolução) ou locadora/expedição (saída e retorno)
DROP POLICY IF EXISTS "receipt_photos_insert" ON public.order_receipt_photos;
CREATE POLICY "receipt_photos_insert" ON public.order_receipt_photos
    FOR INSERT TO authenticated
    WITH CHECK (uploaded_by = auth.uid()
                AND file_path LIKE group_key::text || '/' || company_id::text || '/%'
                AND CASE
                        WHEN stage IN ('receipt', 'return_sent')
                            THEN public.order_chat_role(group_key, company_id) = 'renter'
                        WHEN stage IN ('dispatch', 'return_received')
                            THEN public.order_chat_role(group_key, company_id) = 'provider'
                        ELSE false
                    END);

-- Arquivo: as duas partes do pedido podem enviar (a tabela acima decide a etapa)
DROP POLICY IF EXISTS "Order_Photos_Insert_Renter" ON storage.objects;
DROP POLICY IF EXISTS "Order_Photos_Insert_Parties" ON storage.objects;
CREATE POLICY "Order_Photos_Insert_Parties" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'order-photos' AND public.order_photo_role(name) IS NOT NULL);

-- O pedido tem foto desta etapa? (usada pela expedição antes de despachar/encerrar)
CREATE OR REPLACE FUNCTION public.order_has_photos(p_group_key uuid, p_ids uuid[], p_stage text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.order_receipt_photos p
         WHERE p.group_key = p_group_key
           AND p.stage = p_stage
           AND p.company_id IN (SELECT b.company_id FROM public.bookings b WHERE b.id = ANY (p_ids))
    );
$$;

REVOKE ALL ON FUNCTION public.order_has_photos(uuid, uuid[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.order_has_photos(uuid, uuid[], text) TO authenticated;


-- ── 2. Expedição: foto obrigatória na saída e na conferência da devolução ──────
CREATE OR REPLACE FUNCTION public.expedition_action(
    p_group_key uuid,
    p_action text,
    p_serials jsonb DEFAULT NULL,
    p_token text DEFAULT NULL,
    p_booking_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_company uuid := public.expedition_company_id();
    v_ids uuid[];
    v_pending uuid[];
    v_count integer := 0;
    v_b record;
    v_name text;
    v_renter uuid;
    v_change jsonb;
    v_id uuid;
BEGIN
    IF v_company IS NULL THEN
        RAISE EXCEPTION 'Você não faz parte da expedição de uma locadora.';
    END IF;

    -- Itens desta locadora neste pedido: em andamento e aguardando resposta
    SELECT array_agg(b.id) FILTER (WHERE b.status IN ('approved', 'active')),
           array_agg(b.id) FILTER (WHERE b.status = 'pending')
      INTO v_ids, v_pending
      FROM public.bookings b
     WHERE COALESCE(b.project_id, b.id) = p_group_key
       AND (b.company_id = v_company
            OR EXISTS (SELECT 1 FROM public.deliveries d WHERE d.booking_id = b.id AND d.fulfilling_company_id = v_company));

    -- ── Recebimento do pedido ──
    IF p_action IN ('approve', 'reject') THEN
        IF v_pending IS NULL THEN
            RAISE EXCEPTION 'Nada a responder: o pedido já foi respondido. Atualize a tela.';
        END IF;
        IF p_booking_id IS NOT NULL AND NOT (p_booking_id = ANY (v_pending)) THEN
            RAISE EXCEPTION 'Este item já foi respondido. Atualize a tela.';
        END IF;
        UPDATE public.bookings
           SET status = CASE WHEN p_action = 'approve' THEN 'approved' ELSE 'rejected' END
         WHERE id = ANY (v_pending)
           AND (p_booking_id IS NULL OR id = p_booking_id)
           AND status = 'pending';
        GET DIAGNOSTICS v_count = ROW_COUNT;
        RETURN v_count;
    END IF;

    -- ── Remoção de item pedida pelo cliente ──
    IF p_action IN ('removal_approve', 'removal_reject') THEN
        SELECT * INTO v_b FROM public.bookings
         WHERE id = p_booking_id AND COALESCE(project_id, id) = p_group_key AND company_id = v_company;
        IF v_b.id IS NULL OR v_b.removal_requested_at IS NULL THEN
            RAISE EXCEPTION 'Não há pedido de remoção para este item. Atualize a tela.';
        END IF;
        SELECT name INTO v_name FROM public.equipments WHERE id = v_b.equipment_id;

        IF p_action = 'removal_approve' THEN
            UPDATE public.bookings SET status = 'cancelled', removal_requested_at = NULL WHERE id = p_booking_id;
        ELSE
            UPDATE public.bookings SET removal_requested_at = NULL WHERE id = p_booking_id;
        END IF;

        INSERT INTO public.notifications (user_id, title, message, type)
        VALUES (v_b.renter_id,
                CASE WHEN p_action = 'removal_approve' THEN 'Item removido' ELSE 'Remoção recusada' END,
                CASE WHEN p_action = 'removal_approve'
                     THEN 'A locadora removeu ' || COALESCE(v_name, 'o equipamento') || ' do seu pedido.'
                     ELSE 'A locadora manteve ' || COALESCE(v_name, 'o equipamento') || ' no seu pedido. Fale com ela pelo chat do pedido.' END,
                'booking');
        RETURN 1;
    END IF;

    -- ── Troca de modalidade (retirada ↔ entrega) pedida pelo cliente ──
    IF p_action IN ('delivery_change_approve', 'delivery_change_reject') THEN
        SELECT array_agg(id), min(renter_id::text)::uuid, (array_agg(delivery_change))[1]
          INTO v_ids, v_renter, v_change
          FROM public.bookings
         WHERE COALESCE(project_id, id) = p_group_key AND company_id = v_company AND delivery_change IS NOT NULL;
        IF v_ids IS NULL THEN
            RAISE EXCEPTION 'Não há pedido de troca de modalidade neste pedido. Atualize a tela.';
        END IF;

        IF p_action = 'delivery_change_approve' THEN
            IF NOT public.order_accepts_delivery_change(p_group_key) THEN
                RAISE EXCEPTION 'O pedido já saiu: não dá mais para trocar a modalidade.';
            END IF;
            UPDATE public.bookings
               SET delivery_method = v_change->>'method',
                   delivery_address = v_change->>'address',
                   delivery_contact = v_change->>'contact',
                   delivery_change = NULL
             WHERE id = ANY (v_ids);
            UPDATE public.deliveries SET dest_lat = NULL, dest_lng = NULL WHERE booking_id = ANY (v_ids);
            FOREACH v_id IN ARRAY v_ids LOOP
                PERFORM public.void_booking_contracts(v_id, 'Modalidade alterada: um novo contrato foi gerado.');
            END LOOP;
            PERFORM public.ensure_rental_contract(p_group_key, v_company);
        ELSE
            UPDATE public.bookings SET delivery_change = NULL WHERE id = ANY (v_ids);
        END IF;

        INSERT INTO public.notifications (user_id, title, message, type)
        VALUES (v_renter,
                CASE WHEN p_action = 'delivery_change_approve' THEN 'Modalidade alterada' ELSE 'Troca de modalidade recusada' END,
                CASE WHEN p_action = 'delivery_change_approve'
                     THEN 'A locadora aceitou: o pedido agora é ' || CASE WHEN v_change->>'method' = 'delivery' THEN 'entrega no local' ELSE 'retirada na locadora' END || '.'
                     ELSE 'A locadora manteve a modalidade do pedido. Fale com ela pelo chat do pedido.' END,
                'booking');
        RETURN 1;
    END IF;

    -- ── Separação, envio e devolução (V57) ──
    IF v_ids IS NULL THEN
        RAISE EXCEPTION 'Pedido não encontrado ou já encerrado.';
    END IF;

    IF p_action = 'start_picking' THEN
        UPDATE public.deliveries SET status = 'picking'
         WHERE booking_id = ANY (v_ids) AND status = 'pending';
        GET DIAGNOSTICS v_count = ROW_COUNT;

    ELSIF p_action = 'finish_picking' THEN
        -- p_serials: { "<delivery_id>": { "serial": "ABC123", "none": false } }
        -- (o formato antigo, { "<delivery_id>": "ABC123" }, continua valendo)
        IF EXISTS (
            SELECT 1 FROM public.deliveries d
             WHERE d.booking_id = ANY (v_ids) AND d.status IN ('pending', 'picking')
               AND NOT COALESCE((p_serials -> d.id::text ->> 'none')::boolean, false)
               AND NULLIF(btrim(COALESCE(
                       p_serials -> d.id::text ->> 'serial',
                       CASE WHEN jsonb_typeof(p_serials -> d.id::text) = 'string' THEN p_serials ->> d.id::text END,
                       d.serial_number, '')), '') IS NULL
        ) THEN
            RAISE EXCEPTION 'Informe o nº de série ou marque "sem nº de série" em cada item.';
        END IF;

        UPDATE public.deliveries d
           SET status = 'ready',
               no_serial = COALESCE((p_serials -> d.id::text ->> 'none')::boolean, false),
               serial_number = CASE
                   WHEN COALESCE((p_serials -> d.id::text ->> 'none')::boolean, false) THEN NULL
                   ELSE COALESCE(NULLIF(btrim(COALESCE(
                       p_serials -> d.id::text ->> 'serial',
                       CASE WHEN jsonb_typeof(p_serials -> d.id::text) = 'string' THEN p_serials ->> d.id::text END,
                       '')), ''), d.serial_number)
               END
         WHERE d.booking_id = ANY (v_ids) AND d.status IN ('pending', 'picking');
        GET DIAGNOSTICS v_count = ROW_COUNT;

    ELSIF p_action = 'ship' THEN
        IF EXISTS (SELECT 1 FROM public.bookings WHERE id = ANY (v_ids) AND delivery_method <> 'delivery') THEN
            RAISE EXCEPTION 'Este pedido é retirada na locadora: confirme com o código do cliente.';
        END IF;
        IF NOT public.order_has_photos(p_group_key, v_ids, 'dispatch') THEN
            RAISE EXCEPTION 'Tire pelo menos uma foto dos equipamentos antes de despachar.';
        END IF;
        UPDATE public.deliveries SET status = 'shipped'
         WHERE booking_id = ANY (v_ids) AND status = 'ready';
        GET DIAGNOSTICS v_count = ROW_COUNT;

    ELSIF p_action = 'confirm_code' THEN
        IF p_token IS NULL OR p_token !~ '^\d{4}$' THEN
            RAISE EXCEPTION 'Digite o código de 4 dígitos do cliente.';
        END IF;
        IF NOT public.order_has_photos(p_group_key, v_ids, 'dispatch') THEN
            RAISE EXCEPTION 'Tire pelo menos uma foto dos equipamentos antes de entregar.';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM public.deliveries d
              JOIN public.delivery_secrets s ON s.delivery_id = d.id
             WHERE d.booking_id = ANY (v_ids)
               AND d.status IN ('ready', 'shipped')
               AND s.token = p_token
        ) THEN
            RAISE EXCEPTION 'Código inválido. Peça o código ao cliente.';
        END IF;
        UPDATE public.deliveries d SET status = 'delivered'
         WHERE d.booking_id = ANY (v_ids)
           AND d.status IN ('ready', 'shipped')
           AND (d.delivery_token = p_token
                OR EXISTS (SELECT 1 FROM public.delivery_secrets s WHERE s.delivery_id = d.id AND s.token = p_token));
        GET DIAGNOSTICS v_count = ROW_COUNT;

    ELSIF p_action = 'return_collect' THEN
        UPDATE public.deliveries SET reverse_logistics_status = 'collecting'
         WHERE booking_id = ANY (v_ids) AND reverse_logistics_status = 'requested';
        GET DIAGNOSTICS v_count = ROW_COUNT;

    ELSIF p_action = 'return_receive' THEN
        UPDATE public.deliveries d
           SET reverse_logistics_status = 'returned',
               return_method = COALESCE(d.return_method, 'dropoff')
         WHERE d.booking_id = ANY (v_ids)
           AND COALESCE(d.reverse_logistics_status, 'not_started') IN ('not_started', 'cancelled', 'requested', 'collecting', 'in_transit')
           AND EXISTS (SELECT 1 FROM public.bookings b WHERE b.id = d.booking_id AND b.status = 'active');
        GET DIAGNOSTICS v_count = ROW_COUNT;

    ELSIF p_action = 'return_complete' THEN
        IF NOT public.order_has_photos(p_group_key, v_ids, 'return_received') THEN
            RAISE EXCEPTION 'Tire pelo menos uma foto dos equipamentos devolvidos antes de encerrar.';
        END IF;
        UPDATE public.deliveries SET reverse_logistics_status = 'completed'
         WHERE booking_id = ANY (v_ids) AND reverse_logistics_status = 'returned';
        GET DIAGNOSTICS v_count = ROW_COUNT;
        UPDATE public.bookings b SET status = 'completed'
         WHERE b.id = ANY (v_ids) AND b.status = 'active'
           AND EXISTS (SELECT 1 FROM public.deliveries d WHERE d.booking_id = b.id AND d.reverse_logistics_status = 'completed');

    ELSE
        RAISE EXCEPTION 'Ação desconhecida: %', p_action;
    END IF;

    IF v_count = 0 THEN
        RAISE EXCEPTION 'Nada a fazer: o pedido já mudou de etapa. Atualize a tela.';
    END IF;

    RETURN v_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.expedition_action(uuid, text, jsonb, text, uuid) TO authenticated;


-- ── 3. Estoque: a expedição vê, cadastra e edita os equipamentos da locadora ───
DROP POLICY IF EXISTS "Equipments_Expedition_Select" ON public.equipments;
CREATE POLICY "Equipments_Expedition_Select" ON public.equipments
    FOR SELECT TO authenticated
    USING (company_id = public.expedition_company_id());

DROP POLICY IF EXISTS "Equipments_Expedition_Insert" ON public.equipments;
CREATE POLICY "Equipments_Expedition_Insert" ON public.equipments
    FOR INSERT TO authenticated
    WITH CHECK (company_id = public.expedition_company_id());

DROP POLICY IF EXISTS "Equipments_Expedition_Update" ON public.equipments;
CREATE POLICY "Equipments_Expedition_Update" ON public.equipments
    FOR UPDATE TO authenticated
    USING (company_id = public.expedition_company_id())
    WITH CHECK (company_id = public.expedition_company_id());
-- Sem DELETE: só a locadora apaga equipamentos.

-- Fotos de equipamento (bucket público "images", pasta equipment-images/)
DROP POLICY IF EXISTS "Images_Insert_Expedition" ON storage.objects;
CREATE POLICY "Images_Insert_Expedition" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'images'
                AND name LIKE 'equipment-images/%'
                AND public.expedition_company_id() IS NOT NULL);


-- ── 4. Conferência ──────────────────────────────────────────────────────────────
SELECT 'coluna stage' AS item,
       EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'order_receipt_photos' AND column_name = 'stage') AS ok
UNION ALL SELECT 'coluna no_serial (V61)',
       EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'deliveries' AND column_name = 'no_serial')
UNION ALL SELECT 'função order_has_photos', to_regprocedure('public.order_has_photos(uuid, uuid[], text)') IS NOT NULL
UNION ALL SELECT 'estoque da expedição', EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'equipments' AND policyname = 'Equipments_Expedition_Insert');
