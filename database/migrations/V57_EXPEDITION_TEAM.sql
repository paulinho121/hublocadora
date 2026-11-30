-- ==============================================================================
-- V57 — EQUIPE DE EXPEDIÇÃO
-- ==============================================================================
-- A locadora cadastra o e-mail de cada funcionário da expedição. A pessoa cria
-- a conta normal (e-mail e senha ou Google) com ESSE e-mail e entra direto no
-- painel de expedição: separar, anotar o nº de série, despachar/entregar com o
-- código do cliente e receber as devoluções.
--
-- Segurança: o funcionário NÃO ganha company_id no perfil, então nenhuma regra
-- de acesso (RLS) da locadora vale para ele: não vê preços, financeiro,
-- inventário nem configurações. Tudo o que ele faz passa pelas funções abaixo,
-- que conferem se ele está ativo na equipe daquela locadora.
-- ==============================================================================


-- ── 1. Equipe ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.company_staff (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id   uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    email        text NOT NULL,
    full_name    text,
    role         text NOT NULL DEFAULT 'expedition' CHECK (role IN ('expedition')),
    user_id      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    created_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    accepted_at  timestamptz
);

-- Um e-mail participa de uma equipe só (evita alguém em duas locadoras)
CREATE UNIQUE INDEX IF NOT EXISTS company_staff_email_key ON public.company_staff (lower(email));
CREATE INDEX IF NOT EXISTS company_staff_user_idx ON public.company_staff (user_id);
CREATE INDEX IF NOT EXISTS company_staff_company_idx ON public.company_staff (company_id);

ALTER TABLE public.company_staff ENABLE ROW LEVEL SECURITY;

-- Leitura: o dono/gestor da locadora vê a equipe; o funcionário vê a própria linha.
-- Alterações só pelas funções abaixo.
DROP POLICY IF EXISTS company_staff_select ON public.company_staff;
CREATE POLICY company_staff_select ON public.company_staff
    FOR SELECT TO authenticated
    USING (
        company_id = public.get_my_company_id()
        OR user_id = auth.uid()
        OR public.cinehub_is_admin()
    );

REVOKE ALL ON public.company_staff FROM anon, authenticated;
GRANT SELECT ON public.company_staff TO authenticated;


-- ── 2. Helpers ───────────────────────────────────────────────────────────────
-- Locadora em que o usuário logado trabalha na expedição (ou null)
CREATE OR REPLACE FUNCTION public.expedition_company_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT company_id FROM public.company_staff
     WHERE user_id = auth.uid() AND role = 'expedition'
     LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.expedition_company_id() TO authenticated;

-- Quem pode gerenciar a equipe: o dono da locadora (ou admin)
CREATE OR REPLACE FUNCTION public.cinehub_manages_company(p_company_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT public.cinehub_is_admin()
        OR EXISTS (SELECT 1 FROM public.companies c WHERE c.id = p_company_id AND c.owner_id = auth.uid())
        OR EXISTS (SELECT 1 FROM public.profiles p
                    WHERE p.id = auth.uid() AND p.company_id = p_company_id AND p.role = 'rental_house');
$$;


-- ── 3. Gerenciar a equipe (dono da locadora) ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.add_expedition_member(p_email text, p_full_name text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_company uuid := public.get_my_company_id();
    v_email text := lower(trim(p_email));
    v_user uuid;
    v_id uuid;
BEGIN
    IF v_company IS NULL OR NOT public.cinehub_manages_company(v_company) THEN
        RAISE EXCEPTION 'Só o responsável pela locadora pode cadastrar a equipe.';
    END IF;
    IF v_email IS NULL OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
        RAISE EXCEPTION 'E-mail inválido.';
    END IF;
    IF v_email = lower(COALESCE(auth.jwt() ->> 'email', '')) THEN
        RAISE EXCEPTION 'Use o e-mail do funcionário, não o seu.';
    END IF;
    -- E-mail de quem já é locadora/gestor não pode virar expedição
    IF EXISTS (SELECT 1 FROM public.profiles
                WHERE lower(email) = v_email
                  AND (company_id IS NOT NULL OR role IN ('admin', 'rental_house', 'branch_manager'))) THEN
        RAISE EXCEPTION 'Este e-mail já é de uma conta de locadora. Use outro e-mail para a expedição.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.company_staff WHERE lower(email) = v_email) THEN
        RAISE EXCEPTION 'Este e-mail já está em uma equipe de expedição.';
    END IF;

    INSERT INTO public.company_staff (company_id, email, full_name, created_by)
    VALUES (v_company, v_email, NULLIF(trim(p_full_name), ''), auth.uid())
    RETURNING id INTO v_id;

    -- Se a pessoa já tem conta (com e-mail confirmado), vincula agora
    SELECT u.id INTO v_user FROM auth.users u
     WHERE lower(u.email) = v_email AND u.email_confirmed_at IS NOT NULL
     LIMIT 1;
    IF v_user IS NOT NULL THEN
        UPDATE public.company_staff SET user_id = v_user, accepted_at = now() WHERE id = v_id;
    END IF;

    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.remove_expedition_member(p_member_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_company uuid;
BEGIN
    SELECT company_id INTO v_company FROM public.company_staff WHERE id = p_member_id;
    IF v_company IS NULL THEN
        RAISE EXCEPTION 'Pessoa não encontrada na equipe.';
    END IF;
    IF NOT public.cinehub_manages_company(v_company) THEN
        RAISE EXCEPTION 'Só o responsável pela locadora pode remover alguém da equipe.';
    END IF;
    DELETE FROM public.company_staff WHERE id = p_member_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.add_expedition_member(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.remove_expedition_member(uuid) TO authenticated;


-- ── 4. Entrar como expedição ─────────────────────────────────────────────────
-- Chamado ao abrir o app: vincula o convite pelo e-mail (confirmado) e devolve a
-- locadora. Retorna null para quem não é da expedição.
CREATE OR REPLACE FUNCTION public.my_expedition_membership()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_email text;
    v_row record;
BEGIN
    IF v_uid IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT lower(email) INTO v_email FROM auth.users
     WHERE id = v_uid AND email_confirmed_at IS NOT NULL;

    IF v_email IS NOT NULL THEN
        UPDATE public.company_staff
           SET user_id = v_uid, accepted_at = COALESCE(accepted_at, now())
         WHERE lower(email) = v_email AND user_id IS NULL;
    END IF;

    SELECT s.id, s.company_id, s.full_name, c.name AS company_name, c.logo_url
      INTO v_row
      FROM public.company_staff s
      JOIN public.companies c ON c.id = s.company_id
     WHERE s.user_id = v_uid AND s.role = 'expedition'
     LIMIT 1;

    IF v_row.id IS NULL THEN
        RETURN NULL;
    END IF;

    RETURN jsonb_build_object(
        'member_id', v_row.id,
        'company_id', v_row.company_id,
        'company_name', v_row.company_name,
        'company_logo', v_row.logo_url,
        'full_name', v_row.full_name
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.my_expedition_membership() TO authenticated;


-- ── 5. Pedidos da expedição (sem valores) ────────────────────────────────────
-- Itens aprovados / com o cliente / recém-encerrados da locadora, com o essencial
-- para separar, enviar e receber de volta.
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
                  b.status IN ('approved', 'active')
                  -- Encerrados nos últimos 7 dias (histórico curto da expedição)
                  OR (b.status = 'completed' AND COALESCE(d.updated_at, b.created_at) > now() - interval '7 days')
              )
        ) t
    ), '[]'::jsonb);
END;
$$;

GRANT EXECUTE ON FUNCTION public.expedition_orders() TO authenticated;


-- ── 6. Ações da expedição ────────────────────────────────────────────────────
-- Vale para todos os itens da locadora naquele pedido (tudo anda junto).
--   start_picking   → separação iniciada
--   finish_picking  → separado (com nº de série por entrega, opcional)
--   ship            → despachado (só entrega; exige contrato assinado — trigger V46)
--   confirm_code    → entregue/retirado com o código de 4 dígitos do cliente
--   return_collect  → saiu para coletar (devolução com coleta)
--   return_receive  → equipamento recebido de volta
--   return_complete → conferido: encerra a locação
CREATE OR REPLACE FUNCTION public.expedition_action(
    p_group_key uuid,
    p_action text,
    p_serials jsonb DEFAULT NULL,
    p_token text DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_company uuid := public.expedition_company_id();
    v_ids uuid[];
    v_count integer := 0;
BEGIN
    IF v_company IS NULL THEN
        RAISE EXCEPTION 'Você não faz parte da expedição de uma locadora.';
    END IF;

    -- Itens desta locadora neste pedido
    SELECT array_agg(b.id) INTO v_ids
      FROM public.bookings b
     WHERE COALESCE(b.project_id, b.id) = p_group_key
       AND b.status IN ('approved', 'active')
       AND (b.company_id = v_company
            OR EXISTS (SELECT 1 FROM public.deliveries d WHERE d.booking_id = b.id AND d.fulfilling_company_id = v_company));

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
        -- Também vale quando o cliente trouxe sem pedir a devolução pelo app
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

GRANT EXECUTE ON FUNCTION public.expedition_action(uuid, text, jsonb, text) TO authenticated;
