-- ==============================================================================
-- V60 — EXPEDIÇÃO: DO RECEBIMENTO DO PEDIDO À ASSINATURA DO CONTRATO
-- ==============================================================================
-- Além de separar, enviar e receber devoluções (V57), a equipe de expedição passa a:
--   • receber o pedido: aprovar ou recusar itens novos (inclusive os acrescentados);
--   • responder alterações do cliente: remoção de item e troca de modalidade;
--   • contra-assinar o contrato pela locadora (no app ou registrando a via de papel).
--
-- Para assinar, a expedição lê o contrato da locadora (que tem os valores da
-- locação). O resto continua sem valores.
-- ==============================================================================


-- ── 1. Contratos: a expedição lê e assina os da sua locadora ─────────────────
DROP POLICY IF EXISTS rental_contracts_select_expedition ON public.rental_contracts;
CREATE POLICY rental_contracts_select_expedition ON public.rental_contracts
    FOR SELECT TO authenticated
    USING (company_id = public.expedition_company_id());

CREATE OR REPLACE FUNCTION public.sign_rental_contract(
    p_contract_id uuid,
    p_signer_name text,
    p_signer_document text,
    p_content text,
    p_user_agent text DEFAULT NULL
)
RETURNS public.rental_contracts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_c public.rental_contracts;
    v_headers json;
    v_ip text;
    v_doc text := regexp_replace(COALESCE(p_signer_document, ''), '\D', '', 'g');
    v_name text := btrim(COALESCE(p_signer_name, ''));
    v_hash text;
    v_is_provider boolean;
BEGIN
    SELECT * INTO v_c FROM public.rental_contracts WHERE id = p_contract_id FOR UPDATE;
    IF v_c.id IS NULL THEN
        RAISE EXCEPTION 'Contrato não encontrado.';
    END IF;
    IF v_c.status = 'void' THEN
        RAISE EXCEPTION 'Este contrato foi substituído por uma versão nova. Atualize a página.';
    END IF;
    IF v_c.status = 'signed' THEN
        RAISE EXCEPTION 'Este contrato já foi assinado pelas duas partes.';
    END IF;
    IF length(v_name) < 5 OR position(' ' IN v_name) = 0 THEN
        RAISE EXCEPTION 'Informe o nome completo de quem está assinando.';
    END IF;
    IF length(v_doc) NOT IN (11, 14) THEN
        RAISE EXCEPTION 'Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido.';
    END IF;
    IF COALESCE(length(p_content), 0) < 200 THEN
        RAISE EXCEPTION 'Texto do contrato inválido. Atualize a página e tente de novo.';
    END IF;

    v_hash := encode(sha256(convert_to(p_content, 'UTF8')), 'hex');

    BEGIN
        v_headers := current_setting('request.headers', true)::json;
        v_ip := COALESCE(
            NULLIF(v_headers ->> 'cf-connecting-ip', ''),
            NULLIF(btrim(split_part(v_headers ->> 'x-forwarded-for', ',', 1)), ''),
            NULLIF(v_headers ->> 'x-real-ip', '')
        );
    EXCEPTION WHEN others THEN
        v_ip := NULL;
    END;

    -- Locadora, gestor de filial ou expedição da locadora (V60)
    v_is_provider := v_c.company_id = public.get_my_company_id()
                  OR public.is_branch_manager_of(v_c.company_id)
                  OR v_c.company_id = public.expedition_company_id();

    IF v_c.status = 'awaiting_renter' THEN
        IF v_c.renter_id IS DISTINCT FROM auth.uid() THEN
            RAISE EXCEPTION 'O cliente assina primeiro; depois a locadora contra-assina.';
        END IF;

        UPDATE public.rental_contracts SET
            status = 'awaiting_company',
            content = p_content,
            content_hash = v_hash,
            renter_signed_at = now(),
            renter_signer_id = auth.uid(),
            renter_signer_name = v_name,
            renter_signer_document = v_doc,
            renter_ip = v_ip,
            renter_user_agent = left(p_user_agent, 400),
            updated_at = now()
        WHERE id = v_c.id
        RETURNING * INTO v_c;

        PERFORM public.notify_booking_company(v_c.booking_ids[1], 'Contrato assinado pelo cliente',
            'O cliente assinou o contrato ' || v_c.code || '. Contra-assine para liberar a saída do equipamento.', 'booking');

    ELSE -- awaiting_company
        IF NOT v_is_provider THEN
            RAISE EXCEPTION 'Só a locadora pode contra-assinar este contrato.';
        END IF;
        IF v_hash IS DISTINCT FROM v_c.content_hash THEN
            RAISE EXCEPTION 'O texto do contrato não confere com o assinado pelo cliente. Atualize a página.';
        END IF;

        UPDATE public.rental_contracts SET
            status = 'signed',
            company_signed_at = now(),
            company_signer_id = auth.uid(),
            company_signer_name = v_name,
            company_signer_document = v_doc,
            company_ip = v_ip,
            company_user_agent = left(p_user_agent, 400),
            updated_at = now()
        WHERE id = v_c.id
        RETURNING * INTO v_c;

        INSERT INTO public.notifications (user_id, title, message, type)
        VALUES (v_c.renter_id, 'Contrato assinado',
                'A locadora contra-assinou o contrato ' || v_c.code || '. A retirada/entrega está liberada.', 'booking');
    END IF;

    RETURN v_c;
END;
$$;

REVOKE ALL ON FUNCTION public.sign_rental_contract(uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sign_rental_contract(uuid, text, text, text, text) TO authenticated;


-- ── 2. Via assinada no papel: a expedição também registra ────────────────────
DROP POLICY IF EXISTS "Contracts_Insert_Company" ON storage.objects;
CREATE POLICY "Contracts_Insert_Company" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (
        bucket_id = 'contracts'
        AND (
            (storage.foldername(name))[1] = public.get_my_company_id()::text
            OR (storage.foldername(name))[1] = public.expedition_company_id()::text
            OR EXISTS (
                SELECT 1 FROM public.companies c
                WHERE c.id::text = (storage.foldername(name))[1] AND public.is_branch_manager_of(c.id)
            )
        )
    );

DROP POLICY IF EXISTS "Contracts_Select_Parties" ON storage.objects;
CREATE POLICY "Contracts_Select_Parties" ON storage.objects
    FOR SELECT TO authenticated
    USING (
        bucket_id = 'contracts'
        AND (
            (storage.foldername(name))[1] = public.get_my_company_id()::text
            OR (storage.foldername(name))[1] = public.expedition_company_id()::text
            OR public.cinehub_is_admin()
            OR EXISTS (
                SELECT 1 FROM public.rental_contracts rc
                WHERE rc.id::text = (storage.foldername(name))[2]
                  AND (rc.renter_id = auth.uid() OR public.is_branch_manager_of(rc.company_id))
            )
        )
    );

CREATE OR REPLACE FUNCTION public.register_paper_signature(
    p_contract_id uuid,
    p_file_path text,
    p_signed_date date,
    p_registered_by_name text
)
RETURNS public.rental_contracts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_c public.rental_contracts;
    v_name text := btrim(COALESCE(p_registered_by_name, ''));
BEGIN
    SELECT * INTO v_c FROM public.rental_contracts WHERE id = p_contract_id FOR UPDATE;
    IF v_c.id IS NULL THEN
        RAISE EXCEPTION 'Contrato não encontrado.';
    END IF;
    IF NOT (v_c.company_id = public.get_my_company_id()
            OR public.is_branch_manager_of(v_c.company_id)
            OR v_c.company_id = public.expedition_company_id()) THEN
        RAISE EXCEPTION 'Só a locadora pode registrar o contrato assinado no papel.';
    END IF;
    IF v_c.status = 'void' THEN
        RAISE EXCEPTION 'Este contrato foi substituído por uma versão nova. Imprima e assine a versão atual.';
    END IF;
    IF v_c.status = 'signed' THEN
        RAISE EXCEPTION 'Este contrato já está assinado pelas duas partes.';
    END IF;
    IF length(v_name) < 5 OR position(' ' IN v_name) = 0 THEN
        RAISE EXCEPTION 'Informe o nome completo de quem está registrando.';
    END IF;
    IF p_signed_date IS NULL OR p_signed_date > current_date OR p_signed_date < v_c.created_at::date THEN
        RAISE EXCEPTION 'A data da assinatura precisa estar entre a emissão do contrato e hoje.';
    END IF;
    IF p_file_path IS NULL OR p_file_path NOT LIKE v_c.company_id::text || '/' || v_c.id::text || '/%' THEN
        RAISE EXCEPTION 'Arquivo do contrato inválido. Envie de novo.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'contracts' AND name = p_file_path) THEN
        RAISE EXCEPTION 'O arquivo do contrato assinado não foi encontrado. Envie de novo.';
    END IF;

    UPDATE public.rental_contracts SET
        status = 'signed',
        signature_method = 'paper',
        paper_file_path = p_file_path,
        paper_signed_date = p_signed_date,
        paper_registered_at = now(),
        paper_registered_by = auth.uid(),
        paper_registered_by_name = v_name,
        updated_at = now()
    WHERE id = v_c.id
    RETURNING * INTO v_c;

    INSERT INTO public.notifications (user_id, title, message, type)
    VALUES (v_c.renter_id, 'Contrato assinado no papel',
            'A locadora registrou a via assinada do contrato ' || v_c.code || '. A retirada/entrega está liberada.', 'booking');

    RETURN v_c;
END;
$$;

REVOKE ALL ON FUNCTION public.register_paper_signature(uuid, text, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.register_paper_signature(uuid, text, date, text) TO authenticated;


-- ── 3. Pedidos da expedição: agora com os novos e as alterações pedidas ──────
CREATE OR REPLACE FUNCTION public.expedition_orders()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_company uuid := public.expedition_company_id();
BEGIN
    IF v_company IS NULL THEN
        RAISE EXCEPTION 'Você não faz parte da expedição de uma locadora.';
    END IF;

    RETURN COALESCE((
        SELECT jsonb_agg(row_data ORDER BY (row_data ->> 'start_date'), (row_data ->> 'created_at'))
        FROM (
            SELECT jsonb_build_object(
                'id', b.id,
                'group_key', COALESCE(b.project_id, b.id),
                'company_id', b.company_id,
                'status', b.status,
                'quantity', b.quantity,
                'start_date', b.start_date,
                'end_date', b.end_date,
                'shoot_dates', b.shoot_dates,
                'client_os_number', b.client_os_number,
                'delivery_method', b.delivery_method,
                'delivery_address', b.delivery_address,
                'delivery_contact', b.delivery_contact,
                'notes', b.notes,
                'removal_requested_at', b.removal_requested_at,
                'delivery_change', b.delivery_change,
                'created_at', b.created_at,
                'contract_required', b.contract_required,
                'contract_signed', public.booking_contract_signed(b.id),
                'project_name', pr.name,
                'renter_name', COALESCE(rc.name, rp.full_name, 'Cliente'),
                'equipment', jsonb_build_object(
                    'name', e.name,
                    'brand', e.brand,
                    'image', e.images[1]
                ),
                'delivery', CASE WHEN d.id IS NULL THEN NULL ELSE jsonb_build_object(
                    'id', d.id,
                    'status', d.status,
                    'serial_number', d.serial_number,
                    'reverse_logistics_status', COALESCE(d.reverse_logistics_status, 'not_started'),
                    'return_method', d.return_method,
                    'reverse_logistics_address', d.reverse_logistics_address,
                    'updated_at', d.updated_at
                ) END
            ) AS row_data
            FROM public.bookings b
            LEFT JOIN LATERAL (
                SELECT * FROM public.deliveries dd WHERE dd.booking_id = b.id ORDER BY dd.created_at LIMIT 1
            ) d ON true
            LEFT JOIN public.equipments e ON e.id = b.equipment_id
            LEFT JOIN public.projects pr ON pr.id = b.project_id
            LEFT JOIN public.profiles rp ON rp.id = b.renter_id
            LEFT JOIN public.companies rc ON rc.id = rp.company_id
            WHERE (b.company_id = v_company OR d.fulfilling_company_id = v_company)
              AND (
                  b.status IN ('pending', 'approved', 'active')
                  OR (b.status = 'completed' AND COALESCE(d.updated_at, b.created_at) > now() - interval '7 days')
              )
        ) t
    ), '[]'::jsonb);
END;
$$;

GRANT EXECUTE ON FUNCTION public.expedition_orders() TO authenticated;


-- ── 4. Ações da expedição (agora com recebimento e alterações) ───────────────
--   approve / reject                  → itens novos (p_booking_id = um item; vazio = todos)
--   removal_approve / removal_reject  → pedido do cliente para tirar um item (p_booking_id)
--   delivery_change_approve / _reject → pedido do cliente para trocar retirada/entrega
--   (as demais ações da V57 continuam iguais)
DROP FUNCTION IF EXISTS public.expedition_action(uuid, text, jsonb, text);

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
        UPDATE public.deliveries d
           SET status = 'ready',
               serial_number = COALESCE(NULLIF(trim(p_serials ->> d.id::text), ''), d.serial_number)
         WHERE d.booking_id = ANY (v_ids) AND d.status IN ('pending', 'picking');
        GET DIAGNOSTICS v_count = ROW_COUNT;

    ELSIF p_action = 'ship' THEN
        IF EXISTS (SELECT 1 FROM public.bookings WHERE id = ANY (v_ids) AND delivery_method <> 'delivery') THEN
            RAISE EXCEPTION 'Este pedido é retirada na locadora: confirme com o código do cliente.';
        END IF;
        UPDATE public.deliveries SET status = 'shipped'
         WHERE booking_id = ANY (v_ids) AND status = 'ready';
        GET DIAGNOSTICS v_count = ROW_COUNT;

    ELSIF p_action = 'confirm_code' THEN
        IF p_token IS NULL OR p_token !~ '^\d{4}$' THEN
            RAISE EXCEPTION 'Digite o código de 4 dígitos do cliente.';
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
