-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V48_ORDER_OS_CODE_CONTRACT_CHAT_EDIT
--
-- 1. OS DO CLIENTE: o cliente informa o número da própria ordem de serviço.
-- 2. CÓDIGO DE ENTREGA POR LOCADORA: um código por pedido e por locadora,
--    não importa quantos itens. Validar o código confirma todos os itens dela.
-- 3. CONTRATO DEPOIS DA SEPARAÇÃO: o contrato é gerado quando a locadora termina
--    de separar todos os itens dela ("Pronto"), antes de sair para entrega/coleta.
-- 4. CHAT DO PEDIDO: conversa cliente ↔ locadora dentro de cada pedido.
-- 5. EDITAR O PEDIDO ATÉ A SEPARAÇÃO: o cliente acrescenta itens (entram como
--    "aguardando aprovação") e remove itens (pendente: sai na hora; aprovado:
--    a locadora precisa aceitar). Depois que algum item ficou pronto, trava.
--
-- Rode depois da V47. Pode rodar mais de uma vez.
-- ==============================================================================


-- ══════════════════════════════════════════════════════════════════════════════
-- 1. OS DO CLIENTE
-- ══════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS client_os_number text;


-- ══════════════════════════════════════════════════════════════════════════════
-- 2. CÓDIGO DE ENTREGA POR LOCADORA
-- ══════════════════════════════════════════════════════════════════════════════
-- Nova entrega reaproveita o código das outras entregas da mesma locadora no mesmo pedido
CREATE OR REPLACE FUNCTION public.orchestrate_fulfillment(p_booking_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_booking record;
    v_delivery_id uuid;
    v_token text;
BEGIN
    -- Já existe entrega para este item (evita duplicação)
    IF EXISTS (SELECT 1 FROM public.deliveries WHERE booking_id = p_booking_id) THEN
        RETURN;
    END IF;

    SELECT b.id, b.quantity, b.company_id, b.equipment_id, COALESCE(b.project_id, b.id) AS group_key
      INTO v_booking
      FROM public.bookings b
     WHERE b.id = p_booking_id;

    IF v_booking.id IS NULL THEN
        RETURN;
    END IF;

    -- Mesmo código para tudo o que esta locadora entrega neste pedido
    SELECT d.delivery_token INTO v_token
      FROM public.deliveries d
      JOIN public.bookings b ON b.id = d.booking_id
     WHERE COALESCE(b.project_id, b.id) = v_booking.group_key
       AND b.company_id = v_booking.company_id
       AND d.delivery_token IS NOT NULL
       AND d.status NOT IN ('delivered', 'confirmed', 'cancelled')
     ORDER BY d.created_at
     LIMIT 1;

    IF v_token IS NULL THEN
        v_token := lpad(floor(random() * 10000)::text, 4, '0');
    END IF;

    INSERT INTO public.deliveries (booking_id, fulfilling_company_id, quantity, fulfillment_type, status, delivery_token)
    VALUES (v_booking.id, v_booking.company_id, v_booking.quantity, 'primary', 'pending', v_token)
    RETURNING id INTO v_delivery_id;

    INSERT INTO public.delivery_secrets (delivery_id, token, type)
    VALUES (v_delivery_id, v_token, 'collection')
    ON CONFLICT (delivery_id) DO UPDATE SET token = v_token;
END;
$$;

-- Pedidos em aberto: unifica o código por pedido e locadora (fica o da entrega mais antiga)
WITH grp AS (
    SELECT d.id,
           first_value(d.delivery_token) OVER (
               PARTITION BY COALESCE(b.project_id, b.id), b.company_id
               ORDER BY d.created_at, d.id
           ) AS token
      FROM public.deliveries d
      JOIN public.bookings b ON b.id = d.booking_id
     WHERE d.status NOT IN ('delivered', 'confirmed', 'cancelled')
       AND d.delivery_token IS NOT NULL
)
UPDATE public.deliveries d
   SET delivery_token = grp.token
  FROM grp
 WHERE d.id = grp.id AND d.delivery_token IS DISTINCT FROM grp.token;

UPDATE public.delivery_secrets s
   SET token = d.delivery_token
  FROM public.deliveries d
 WHERE s.delivery_id = d.id
   AND d.status NOT IN ('delivered', 'confirmed', 'cancelled')
   AND d.delivery_token IS NOT NULL
   AND s.token IS DISTINCT FROM d.delivery_token;

-- Validar o código confirma a entrega de todos os itens daquela locadora no pedido
CREATE OR REPLACE FUNCTION public.verify_delivery_token(p_delivery_id uuid, p_token text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_group uuid;
    v_company uuid;
BEGIN
    -- O código confere e quem valida é a locadora/filial responsável (ou admin)
    IF NOT EXISTS (
        SELECT 1 FROM public.delivery_secrets s
        JOIN public.deliveries d ON s.delivery_id = d.id
        WHERE s.delivery_id = p_delivery_id
          AND s.token = p_token
          AND (
              d.fulfilling_company_id = public.get_my_company_id()
              OR EXISTS (SELECT 1 FROM public.branches br
                         WHERE br.id = d.origin_branch_id AND br.manager_email = (auth.jwt() ->> 'email'))
              OR public.cinehub_is_admin()
          )
    ) THEN
        RETURN false;
    END IF;

    SELECT COALESCE(b.project_id, b.id), b.company_id INTO v_group, v_company
      FROM public.deliveries d
      JOIN public.bookings b ON b.id = d.booking_id
     WHERE d.id = p_delivery_id;

    UPDATE public.deliveries d
       SET status = 'delivered'
      FROM public.bookings b
     WHERE b.id = d.booking_id
       AND COALESCE(b.project_id, b.id) = v_group
       AND b.company_id = v_company
       AND b.status IN ('approved', 'active')
       AND d.delivery_token = p_token
       AND d.status IN ('ready', 'shipped');

    -- Garante a entrega usada na validação (mesmo se estivesse em outro estado válido)
    UPDATE public.deliveries SET status = 'delivered'
     WHERE id = p_delivery_id AND status IN ('ready', 'shipped');

    RETURN true;
END;
$$;

GRANT EXECUTE ON FUNCTION public.verify_delivery_token(uuid, text) TO authenticated;


-- ══════════════════════════════════════════════════════════════════════════════
-- 3. CONTRATO DEPOIS DA SEPARAÇÃO (+ OS do cliente no contrato)
-- ══════════════════════════════════════════════════════════════════════════════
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
               'total',        b.total_amount
           ) ORDER BY b.created_at, b.id),
           SUM(b.total_amount)
      INTO v_items, v_total
      FROM public.bookings b
      JOIN public.equipments e ON e.id = b.equipment_id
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

-- Quando um item fica "Pronto", tenta gerar o contrato da locadora no pedido
CREATE OR REPLACE FUNCTION public.contract_on_delivery_ready()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_group uuid;
    v_company uuid;
BEGIN
    IF NEW.status = 'ready' AND OLD.status IS DISTINCT FROM 'ready' THEN
        SELECT COALESCE(b.project_id, b.id), b.company_id INTO v_group, v_company
          FROM public.bookings b WHERE b.id = NEW.booking_id;
        IF v_group IS NOT NULL THEN
            PERFORM public.ensure_rental_contract(v_group, v_company);
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_contract_on_delivery_ready ON public.deliveries;
CREATE TRIGGER trg_contract_on_delivery_ready
    AFTER UPDATE OF status ON public.deliveries
    FOR EACH ROW EXECUTE FUNCTION public.contract_on_delivery_ready();


-- ══════════════════════════════════════════════════════════════════════════════
-- 4. CHAT DO PEDIDO
-- ══════════════════════════════════════════════════════════════════════════════
-- Uma conversa por pedido (group_key = project_id, ou o próprio item) e por locadora
CREATE TABLE IF NOT EXISTS public.order_messages (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    group_key   uuid NOT NULL,
    company_id  uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    sender_id   uuid NOT NULL DEFAULT auth.uid() REFERENCES public.profiles(id) ON DELETE CASCADE,
    body        text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000),
    created_at  timestamptz NOT NULL DEFAULT now(),
    read_at     timestamptz
);

CREATE INDEX IF NOT EXISTS order_messages_thread_idx ON public.order_messages (group_key, company_id, created_at);

-- Papel do usuário logado na conversa: 'renter', 'provider' ou NULL (sem acesso)
CREATE OR REPLACE FUNCTION public.order_chat_role(p_group_key uuid, p_company_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT CASE
        WHEN EXISTS (SELECT 1 FROM public.bookings b
                     WHERE COALESCE(b.project_id, b.id) = p_group_key AND b.company_id = p_company_id
                       AND b.renter_id = auth.uid()) THEN 'renter'
        WHEN public.cinehub_is_admin()
          OR (p_company_id = public.get_my_company_id() AND EXISTS (
                SELECT 1 FROM public.bookings b
                WHERE COALESCE(b.project_id, b.id) = p_group_key AND b.company_id = p_company_id)) THEN 'provider'
        ELSE NULL
    END;
$$;

GRANT EXECUTE ON FUNCTION public.order_chat_role(uuid, uuid) TO authenticated;

ALTER TABLE public.order_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "order_messages_select" ON public.order_messages;
CREATE POLICY "order_messages_select" ON public.order_messages
    FOR SELECT TO authenticated
    USING (public.order_chat_role(group_key, company_id) IS NOT NULL);

DROP POLICY IF EXISTS "order_messages_insert" ON public.order_messages;
CREATE POLICY "order_messages_insert" ON public.order_messages
    FOR INSERT TO authenticated
    WITH CHECK (sender_id = auth.uid() AND read_at IS NULL
                AND public.order_chat_role(group_key, company_id) IS NOT NULL);
-- Sem UPDATE/DELETE pelo app: mensagens não são editadas; "lida" é marcada pela função abaixo

CREATE OR REPLACE FUNCTION public.mark_order_messages_read(p_group_key uuid, p_company_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF public.order_chat_role(p_group_key, p_company_id) IS NULL THEN
        RETURN;
    END IF;
    UPDATE public.order_messages
       SET read_at = now()
     WHERE group_key = p_group_key AND company_id = p_company_id
       AND sender_id <> auth.uid() AND read_at IS NULL;
END;
$$;

GRANT EXECUTE ON FUNCTION public.mark_order_messages_read(uuid, uuid) TO authenticated;

-- Aviso de nova mensagem para o outro lado
CREATE OR REPLACE FUNCTION public.notify_order_message()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_booking uuid;
    v_preview text := left(NEW.body, 120);
BEGIN
    SELECT b.id INTO v_booking FROM public.bookings b
     WHERE COALESCE(b.project_id, b.id) = NEW.group_key AND b.company_id = NEW.company_id
     ORDER BY b.created_at LIMIT 1;

    IF EXISTS (SELECT 1 FROM public.bookings b
               WHERE COALESCE(b.project_id, b.id) = NEW.group_key AND b.company_id = NEW.company_id
                 AND b.renter_id = NEW.sender_id) THEN
        -- Cliente escreveu: avisa a locadora
        PERFORM public.notify_booking_company(v_booking, 'Nova mensagem do cliente', v_preview, 'booking');
    ELSE
        -- Locadora escreveu: avisa o cliente
        INSERT INTO public.notifications (user_id, title, message, type)
        SELECT DISTINCT b.renter_id, 'Nova mensagem da locadora', v_preview, 'booking'
          FROM public.bookings b
         WHERE COALESCE(b.project_id, b.id) = NEW.group_key AND b.company_id = NEW.company_id;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_order_message ON public.order_messages;
CREATE TRIGGER trg_notify_order_message
    AFTER INSERT ON public.order_messages
    FOR EACH ROW EXECUTE FUNCTION public.notify_order_message();

-- Tempo real
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_publication_tables
                   WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'order_messages') THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.order_messages;
    END IF;
END $$;


-- ══════════════════════════════════════════════════════════════════════════════
-- 5. EDITAR O PEDIDO ATÉ A SEPARAÇÃO
-- ══════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS removal_requested_at timestamptz;

-- O pedido ainda pode ser mexido? (nenhum item já separado, saiu ou em andamento)
CREATE OR REPLACE FUNCTION public.order_is_editable(p_group_key uuid)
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
          AND (b.status IN ('active', 'completed')
               OR COALESCE(d.status, 'pending') NOT IN ('pending', 'picking'))
    );
$$;

GRANT EXECUTE ON FUNCTION public.order_is_editable(uuid) TO authenticated;

-- Proteção dos pedidos (V39) com as regras novas:
--   - item novo num pedido existente: o pedido precisa ser do cliente e ainda editável
--   - cliente cancela direto só item pendente (aprovado: pede para a locadora)
--   - cliente não mexe nos dias de gravação nem no pedido de remoção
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
            IF NOT public.order_is_editable(NEW.project_id) THEN
                RAISE EXCEPTION 'Este pedido já foi separado e não pode receber novos itens. Faça um novo pedido.';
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

-- Cliente remove um item: pendente sai na hora; aprovado vira pedido para a locadora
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
    IF NOT public.order_is_editable(COALESCE(v_b.project_id, v_b.id)) THEN
        RAISE EXCEPTION 'Este pedido já foi separado e não pode mais ser alterado.';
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
        'O cliente pediu para remover ' || COALESCE(v_name, 'um equipamento') || ' do pedido. Aceite ou recuse no pedido.', 'booking');
    RETURN 'requested';
END;
$$;

-- Locadora aceita (cancela o item) ou recusa a remoção
CREATE OR REPLACE FUNCTION public.decide_item_removal(p_booking_id uuid, p_approve boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_b record;
    v_name text;
BEGIN
    SELECT * INTO v_b FROM public.bookings WHERE id = p_booking_id;
    IF v_b.id IS NULL OR NOT public.is_booking_provider(p_booking_id) THEN
        RAISE EXCEPTION 'Pedido não encontrado.';
    END IF;
    IF v_b.removal_requested_at IS NULL THEN
        RAISE EXCEPTION 'Não há pedido de remoção para este item.';
    END IF;
    SELECT name INTO v_name FROM public.equipments WHERE id = v_b.equipment_id;

    IF p_approve THEN
        UPDATE public.bookings SET status = 'cancelled', removal_requested_at = NULL WHERE id = p_booking_id;
    ELSE
        UPDATE public.bookings SET removal_requested_at = NULL WHERE id = p_booking_id;
    END IF;

    INSERT INTO public.notifications (user_id, title, message, type)
    VALUES (v_b.renter_id,
            CASE WHEN p_approve THEN 'Item removido' ELSE 'Remoção recusada' END,
            CASE WHEN p_approve
                 THEN 'A locadora removeu ' || COALESCE(v_name, 'o equipamento') || ' do seu pedido.'
                 ELSE 'A locadora manteve ' || COALESCE(v_name, 'o equipamento') || ' no seu pedido. Fale com ela pelo chat do pedido.' END,
            'booking');
END;
$$;

GRANT EXECUTE ON FUNCTION public.request_item_removal(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.decide_item_removal(uuid, boolean) TO authenticated;

-- Item novo num pedido existente: avisa a locadora
CREATE OR REPLACE FUNCTION public.notify_item_added()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_name text;
BEGIN
    -- Só quando o pedido já existia antes deste item (não no checkout, que cria tudo junto)
    IF NEW.project_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.bookings b
        WHERE b.project_id = NEW.project_id AND b.id <> NEW.id
          AND b.created_at < now() - interval '2 minutes'
    ) THEN
        SELECT name INTO v_name FROM public.equipments WHERE id = NEW.equipment_id;
        PERFORM public.notify_booking_company(NEW.id, 'Item acrescentado ao pedido',
            'O cliente acrescentou ' || COALESCE(v_name, 'um equipamento') || ' a um pedido. Aprove ou recuse.', 'booking');
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_item_added ON public.bookings;
CREATE TRIGGER trg_notify_item_added
    AFTER INSERT ON public.bookings
    FOR EACH ROW EXECUTE FUNCTION public.notify_item_added();


-- ── Conferência ───────────────────────────────────────────────────────────────
SELECT 'bookings.client_os_number' AS item, EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'bookings' AND column_name = 'client_os_number') AS ok
UNION ALL SELECT 'bookings.removal_requested_at', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'bookings' AND column_name = 'removal_requested_at')
UNION ALL SELECT 'order_messages', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'order_messages')
UNION ALL SELECT 'trg_contract_on_delivery_ready', EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_contract_on_delivery_ready');
