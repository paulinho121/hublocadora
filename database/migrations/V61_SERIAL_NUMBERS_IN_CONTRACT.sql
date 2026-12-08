-- ==============================================================================
-- V61 — NÚMERO DE SÉRIE NO CONTRATO (OU "SEM Nº DE SÉRIE")
-- ==============================================================================
-- Na separação, cada item recebe o nº de série ou é marcado "sem nº de série".
-- O contrato (gerado quando a separação termina) passa a listar o nº de série de
-- cada equipamento. Contratos já gerados não mudam.
-- ==============================================================================

ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS no_serial boolean NOT NULL DEFAULT false;


-- ── 1. Contrato com o nº de série de cada item ───────────────────────────────
CREATE OR REPLACE FUNCTION public.ensure_rental_contract(p_group_key uuid, p_company_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_ids uuid[];
    v_existing uuid;
    v_first record;
    v_company record;
    v_renter record;
    v_project_name text;
    v_items jsonb;
    v_total numeric;
    v_id uuid;
BEGIN
    -- Ainda há item aguardando resposta da locadora: espera
    IF EXISTS (
        SELECT 1 FROM public.bookings
        WHERE COALESCE(project_id, id) = p_group_key AND company_id = p_company_id AND status = 'pending'
    ) THEN
        RETURN NULL;
    END IF;

    -- A separação ainda não terminou (algum item aprovado não está "Pronto"): espera
    IF EXISTS (
        SELECT 1 FROM public.bookings b
        LEFT JOIN public.deliveries d ON d.booking_id = b.id
        WHERE COALESCE(b.project_id, b.id) = p_group_key AND b.company_id = p_company_id
          AND b.status = 'approved' AND b.contract_required
          AND COALESCE(d.status, 'pending') IN ('pending', 'picking')
    ) THEN
        RETURN NULL;
    END IF;

    SELECT array_agg(id ORDER BY created_at, id) INTO v_ids
    FROM public.bookings
    WHERE COALESCE(project_id, id) = p_group_key AND company_id = p_company_id
      AND status = 'approved' AND contract_required;

    IF v_ids IS NULL THEN
        RETURN NULL;
    END IF;

    -- Já existe um contrato válido com exatamente estes itens
    SELECT id INTO v_existing FROM public.rental_contracts
    WHERE status <> 'void' AND booking_ids @> v_ids AND booking_ids <@ v_ids
    LIMIT 1;
    IF v_existing IS NOT NULL THEN
        RETURN v_existing;
    END IF;

    -- Os contratos antigos destes itens deixam de valer
    UPDATE public.rental_contracts
    SET status = 'void', void_reason = 'Pedido alterado: um novo contrato foi gerado.', updated_at = now()
    WHERE status <> 'void' AND booking_ids && v_ids;

    SELECT * INTO v_first FROM public.bookings WHERE id = v_ids[1];
    SELECT * INTO v_company FROM public.companies WHERE id = p_company_id;
    SELECT p.full_name, p.email, c.name AS company_name, c.document AS company_document
      INTO v_renter
      FROM public.profiles p
      LEFT JOIN public.companies c ON c.id = p.company_id
     WHERE p.id = v_first.renter_id;
    SELECT name INTO v_project_name FROM public.projects WHERE id = v_first.project_id;

    SELECT jsonb_agg(jsonb_build_object(
               'booking_id',   b.id,
               'name',         e.name,
               'brand',        e.brand,
               'quantity',     COALESCE(b.quantity, 1),
               'daily_rate',   e.daily_rate,
               'pickup_date',  b.start_date,
               'return_date',  b.end_date,
               'shoot_dates',  COALESCE(to_jsonb(b.shoot_dates), '[]'::jsonb),
               'shoot_start',  b.shoot_start_date,
               'shoot_end',    b.shoot_end_date,
               'total',        b.total_amount,
               -- Nº de série anotado na separação (V61)
               'serial_number', NULLIF(btrim(COALESCE(d.serial_number, '')), ''),
               'no_serial',     COALESCE(d.no_serial, false)
           ) ORDER BY b.created_at, b.id),
           SUM(b.total_amount)
      INTO v_items, v_total
      FROM public.bookings b
      JOIN public.equipments e ON e.id = b.equipment_id
      LEFT JOIN LATERAL (
          SELECT dd.serial_number, dd.no_serial FROM public.deliveries dd
           WHERE dd.booking_id = b.id ORDER BY dd.created_at LIMIT 1
      ) d ON true
     WHERE b.id = ANY (v_ids);

    INSERT INTO public.rental_contracts (code, project_id, company_id, renter_id, booking_ids, data)
    VALUES (
        'CT-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('public.rental_contract_seq')::text, 5, '0'),
        v_first.project_id,
        p_company_id,
        v_first.renter_id,
        v_ids,
        jsonb_build_object(
            'project_name',     NULLIF(v_project_name, 'Projeto via HUB'),
            'client_os',        NULLIF(btrim(COALESCE(v_first.client_os_number, '')), ''),
            'company', jsonb_build_object(
                'name',         v_company.name,
                'document',     v_company.document,
                'address',      concat_ws(', ',
                                    NULLIF(concat_ws(' ', v_company.address_street, v_company.address_number), ''),
                                    v_company.address_complement, v_company.address_neighborhood,
                                    NULLIF(concat_ws(' - ', v_company.address_city, v_company.address_state), ''),
                                    v_company.address_zip),
                'city',         v_company.address_city,
                'state',        v_company.address_state
            ),
            'renter', jsonb_build_object(
                'name',         v_renter.full_name,
                'email',        v_renter.email,
                'company_name', v_renter.company_name,
                'company_document', v_renter.company_document
            ),
            'pickup_date',      (SELECT MIN(start_date) FROM public.bookings WHERE id = ANY (v_ids)),
            'return_date',      (SELECT MAX(end_date) FROM public.bookings WHERE id = ANY (v_ids)),
            'delivery_method',  v_first.delivery_method,
            'delivery_address', v_first.delivery_address,
            'items',            v_items,
            'total',            v_total,
            'generated_at',     now()
        )
    )
    RETURNING id INTO v_id;

    INSERT INTO public.notifications (user_id, title, message, type)
    VALUES (v_first.renter_id, 'Contrato para assinar',
            v_company.name || ' separou seu pedido. Leia e assine o contrato para liberar a retirada/entrega.',
            'booking');

    RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_rental_contract(uuid, uuid) FROM PUBLIC;


-- ── 2. Expedição: pedidos com "sem nº de série" ──────────────────────────────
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
                    'no_serial', COALESCE(d.no_serial, false),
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


-- ── 3. Expedição: concluir separação exige nº de série ou "sem nº de série" ──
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
