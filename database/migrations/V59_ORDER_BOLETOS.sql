-- ==============================================================================
-- V59 — BOLETOS DO PEDIDO (ITAÚ)
-- ==============================================================================
-- A locadora abre o pedido e gera o boleto do pedido inteiro. A emissão é feita
-- pela função do servidor "itau-boleto" (Edge Function), que fala com a API de
-- Cobrança do Itaú usando as credenciais guardadas nos segredos do Supabase.
--
-- O app nunca grava boletos direto: só lê. Quem grava é a Edge Function (com a
-- chave de serviço) e as funções abaixo (marcar pago / cancelar manualmente).
-- ==============================================================================


-- ── 1. Boletos ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.order_boletos (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    group_key        uuid NOT NULL,                 -- pedido (project_id ou o próprio item)
    company_id       uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    renter_id        uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    amount           numeric(12,2) NOT NULL CHECK (amount > 0),
    due_date         date NOT NULL,
    status           text NOT NULL DEFAULT 'issuing'
                     CHECK (status IN ('issuing', 'issued', 'paid', 'cancelled', 'error')),
    environment      text NOT NULL DEFAULT 'sandbox' CHECK (environment IN ('sandbox', 'production')),
    nosso_numero     text,
    linha_digitavel  text,
    codigo_barras    text,
    pix_copia_cola   text,
    payer            jsonb NOT NULL DEFAULT '{}'::jsonb,  -- nome, documento e endereço usados no boleto
    description      text,
    error_message    text,
    provider_response jsonb,                            -- resposta do Itaú (só a locadora vê)
    paid_at          timestamptz,
    paid_amount      numeric(12,2),
    paid_manually    boolean NOT NULL DEFAULT false,
    created_by       uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS order_boletos_group_idx ON public.order_boletos (group_key, company_id);
CREATE INDEX IF NOT EXISTS order_boletos_status_idx ON public.order_boletos (company_id, status);

-- "Nosso número" (8 dígitos, único na carteira): sequência própria
CREATE SEQUENCE IF NOT EXISTS public.boleto_nosso_numero_seq START 1;

-- Próximo nosso número: só a Edge Function (service_role) usa
CREATE OR REPLACE FUNCTION public.next_boleto_nosso_numero()
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT lpad(nextval('public.boleto_nosso_numero_seq')::text, 8, '0');
$$;

REVOKE ALL ON FUNCTION public.next_boleto_nosso_numero() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.next_boleto_nosso_numero() TO service_role;

ALTER TABLE public.order_boletos ENABLE ROW LEVEL SECURITY;

-- Leitura: a locadora do pedido e o cliente do pedido
DROP POLICY IF EXISTS order_boletos_select ON public.order_boletos;
CREATE POLICY order_boletos_select ON public.order_boletos
    FOR SELECT TO authenticated
    USING (
        company_id = public.get_my_company_id()
        OR public.cinehub_is_admin()
        OR EXISTS (SELECT 1 FROM public.bookings b
                    WHERE COALESCE(b.project_id, b.id) = order_boletos.group_key
                      AND b.company_id = order_boletos.company_id
                      AND b.renter_id = auth.uid())
    );

REVOKE ALL ON public.order_boletos FROM anon, authenticated;
GRANT ALL ON public.order_boletos TO service_role;

-- Leitura por coluna: a resposta crua do Itaú fica só no servidor
GRANT SELECT (id, group_key, company_id, renter_id, amount, due_date, status, environment, nosso_numero,
              linha_digitavel, codigo_barras, pix_copia_cola, payer, description, error_message,
              paid_at, paid_amount, paid_manually, created_at, updated_at)
    ON public.order_boletos TO authenticated;

-- Tempo real: o cliente vê o boleto aparecer e o "Pago" na hora
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_publication_tables
                   WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'order_boletos') THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.order_boletos;
    END IF;
END $$;


-- ── 2. Dados do pagador sugeridos (da produtora do cliente, se houver) ──────
-- Só a locadora do pedido pode ler.
CREATE OR REPLACE FUNCTION public.boleto_payer_defaults(p_group_key uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_company uuid := public.get_my_company_id();
    v_renter uuid;
    v_out jsonb;
BEGIN
    SELECT b.renter_id INTO v_renter
      FROM public.bookings b
     WHERE COALESCE(b.project_id, b.id) = p_group_key AND b.company_id = v_company
     ORDER BY b.created_at LIMIT 1;

    IF v_renter IS NULL THEN
        RAISE EXCEPTION 'Pedido não encontrado na sua locadora.';
    END IF;

    SELECT jsonb_build_object(
        'name',         COALESCE(c.name, p.full_name, ''),
        'document',     COALESCE(c.document, ''),
        'email',        COALESCE(p.email, ''),
        'street',       COALESCE(c.address_street, ''),
        'number',       COALESCE(c.address_number, ''),
        'neighborhood', COALESCE(c.address_neighborhood, ''),
        'city',         COALESCE(c.address_city, ''),
        'state',        COALESCE(c.address_state, ''),
        'zip',          COALESCE(c.address_zip, '')
    ) INTO v_out
      FROM public.profiles p
      LEFT JOIN public.companies c ON c.id = p.company_id
     WHERE p.id = v_renter;

    RETURN v_out;
END;
$$;

GRANT EXECUTE ON FUNCTION public.boleto_payer_defaults(uuid) TO authenticated;


-- ── 3. Marcar como pago / cancelar (manual, pela locadora) ───────────────────
CREATE OR REPLACE FUNCTION public.mark_boleto_paid(p_boleto_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_row public.order_boletos;
BEGIN
    SELECT * INTO v_row FROM public.order_boletos WHERE id = p_boleto_id;
    IF v_row.id IS NULL OR NOT public.cinehub_manages_company(v_row.company_id) THEN
        RAISE EXCEPTION 'Só a locadora do pedido pode dar baixa no boleto.';
    END IF;
    IF v_row.status NOT IN ('issued', 'error') THEN
        RAISE EXCEPTION 'Este boleto não está em aberto.';
    END IF;

    UPDATE public.order_boletos
       SET status = 'paid', paid_at = now(), paid_amount = amount, paid_manually = true, updated_at = now()
     WHERE id = p_boleto_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_boleto_local(p_boleto_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_row public.order_boletos;
BEGIN
    SELECT * INTO v_row FROM public.order_boletos WHERE id = p_boleto_id;
    IF v_row.id IS NULL OR NOT public.cinehub_manages_company(v_row.company_id) THEN
        RAISE EXCEPTION 'Só a locadora do pedido pode cancelar o boleto.';
    END IF;
    IF v_row.status = 'paid' THEN
        RAISE EXCEPTION 'Boleto já pago não pode ser cancelado.';
    END IF;

    UPDATE public.order_boletos SET status = 'cancelled', updated_at = now() WHERE id = p_boleto_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.mark_boleto_paid(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_boleto_local(uuid) TO authenticated;


-- ── 4. Avisos ao cliente ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.notify_order_boleto()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_value text := 'R$ ' || replace(to_char(NEW.amount, 'FM999G999G990D00'), ',', 'X');
BEGIN
    v_value := replace(replace(v_value, '.', ','), 'X', '.');
    IF NEW.renter_id IS NULL THEN
        RETURN NEW;
    END IF;
    IF NEW.status = 'issued' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'issued') THEN
        INSERT INTO public.notifications (user_id, title, message, type)
        VALUES (NEW.renter_id, 'Boleto disponível',
                'Boleto de ' || v_value || ' com vencimento em ' || to_char(NEW.due_date, 'DD/MM/YYYY') || '. Abra o pedido para pagar.',
                'booking');
    ELSIF NEW.status = 'paid' AND TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM 'paid' THEN
        INSERT INTO public.notifications (user_id, title, message, type)
        VALUES (NEW.renter_id, 'Pagamento confirmado', 'Recebemos o pagamento do boleto de ' || v_value || '. Obrigado!', 'booking');
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_order_boleto ON public.order_boletos;
CREATE TRIGGER trg_notify_order_boleto
    AFTER INSERT OR UPDATE OF status ON public.order_boletos
    FOR EACH ROW EXECUTE FUNCTION public.notify_order_boleto();
