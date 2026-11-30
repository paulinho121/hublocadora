-- ==============================================================================
-- V58 — CHAT DO PEDIDO PARA A EXPEDIÇÃO
-- ==============================================================================
-- A equipe de expedição (V57) passa a ler e responder o chat dos pedidos da sua
-- locadora. A mensagem sai em nome da locadora, identificando quem escreveu:
-- "João (Expedição)". Depois que o pedido é encerrado, a expedição só lê.
--
-- Cada mensagem guarda o LADO de quem escreveu (sender_role: renter/provider),
-- para o dono da locadora e a expedição verem as mensagens uns dos outros do
-- mesmo lado da conversa (e não como se fossem do cliente).
-- ==============================================================================


-- ── 1. Lado e identificação de quem escreveu ─────────────────────────────────
ALTER TABLE public.order_messages ADD COLUMN IF NOT EXISTS sender_role text;
ALTER TABLE public.order_messages ADD COLUMN IF NOT EXISTS sender_label text;

ALTER TABLE public.order_messages DROP CONSTRAINT IF EXISTS order_messages_sender_role_check;
ALTER TABLE public.order_messages ADD CONSTRAINT order_messages_sender_role_check
    CHECK (sender_role IS NULL OR sender_role IN ('renter', 'provider'));

-- Mensagens antigas: quem é o locatário do pedido é 'renter'; o resto, 'provider'
UPDATE public.order_messages m
   SET sender_role = CASE WHEN EXISTS (
            SELECT 1 FROM public.bookings b
             WHERE COALESCE(b.project_id, b.id) = m.group_key AND b.company_id = m.company_id
               AND b.renter_id = m.sender_id) THEN 'renter' ELSE 'provider' END
 WHERE m.sender_role IS NULL;


-- ── 2. Quem participa da conversa (agora com a expedição) ────────────────────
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
          OR ((p_company_id = public.get_my_company_id() OR p_company_id = public.expedition_company_id())
              AND EXISTS (
                SELECT 1 FROM public.bookings b
                WHERE COALESCE(b.project_id, b.id) = p_group_key AND b.company_id = p_company_id)) THEN 'provider'
        ELSE NULL
    END;
$$;

GRANT EXECUTE ON FUNCTION public.order_chat_role(uuid, uuid) TO authenticated;


-- ── 3. Ao gravar: carimba o lado e o nome (não dá para forjar pelo app) ──────
CREATE OR REPLACE FUNCTION public.stamp_order_message_sender()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_staff record;
BEGIN
    NEW.sender_role := COALESCE(public.order_chat_role(NEW.group_key, NEW.company_id), 'provider');
    NEW.sender_label := NULL;

    IF NEW.sender_role = 'provider' THEN
        SELECT s.full_name, s.email INTO v_staff
          FROM public.company_staff s
         WHERE s.user_id = NEW.sender_id AND s.company_id = NEW.company_id
         LIMIT 1;
        IF FOUND THEN
            NEW.sender_label := COALESCE(NULLIF(split_part(btrim(v_staff.full_name), ' ', 1), ''), split_part(v_staff.email, '@', 1))
                                || ' (Expedição)';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_stamp_order_message_sender ON public.order_messages;
CREATE TRIGGER trg_stamp_order_message_sender
    BEFORE INSERT ON public.order_messages
    FOR EACH ROW EXECUTE FUNCTION public.stamp_order_message_sender();


-- ── 4. Enviar: expedição só enquanto o pedido estiver aberto ─────────────────
CREATE OR REPLACE FUNCTION public.send_order_message(p_group_key uuid, p_company_id uuid, p_body text)
RETURNS public.order_messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_body text := btrim(COALESCE(p_body, ''));
    v_row public.order_messages;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Entre na sua conta para enviar mensagens.';
    END IF;
    IF public.order_chat_role(p_group_key, p_company_id) IS NULL THEN
        RAISE EXCEPTION 'Você não participa deste pedido.';
    END IF;
    IF p_company_id = public.expedition_company_id()
       AND p_company_id IS DISTINCT FROM public.get_my_company_id()
       AND NOT EXISTS (SELECT 1 FROM public.bookings b
                        WHERE COALESCE(b.project_id, b.id) = p_group_key AND b.company_id = p_company_id
                          AND b.status IN ('pending', 'approved', 'active')) THEN
        RAISE EXCEPTION 'Este pedido já foi encerrado: a conversa fica só para leitura.';
    END IF;
    IF char_length(v_body) = 0 THEN
        RAISE EXCEPTION 'Escreva uma mensagem.';
    END IF;
    IF char_length(v_body) > 2000 THEN
        RAISE EXCEPTION 'A mensagem pode ter até 2000 caracteres.';
    END IF;

    INSERT INTO public.order_messages (group_key, company_id, sender_id, body)
    VALUES (p_group_key, p_company_id, auth.uid(), v_body)
    RETURNING * INTO v_row;

    RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.send_order_message(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.send_order_message(uuid, uuid, text) TO authenticated;


-- ── 5. "Lida": só as mensagens do OUTRO lado ─────────────────────────────────
-- (o dono abrir a conversa não marca como lida a mensagem da própria expedição)
CREATE OR REPLACE FUNCTION public.mark_order_messages_read(p_group_key uuid, p_company_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_role text := public.order_chat_role(p_group_key, p_company_id);
BEGIN
    IF v_role IS NULL THEN
        RETURN;
    END IF;
    UPDATE public.order_messages
       SET read_at = now()
     WHERE group_key = p_group_key AND company_id = p_company_id
       AND sender_id <> auth.uid()
       AND COALESCE(sender_role, '') <> v_role
       AND read_at IS NULL;
END;
$$;

GRANT EXECUTE ON FUNCTION public.mark_order_messages_read(uuid, uuid) TO authenticated;


-- ── 6. Aviso de mensagem: a locadora não é avisada da própria expedição ──────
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

    IF NEW.sender_role = 'renter' THEN
        -- Cliente escreveu: avisa a locadora
        PERFORM public.notify_booking_company(v_booking, 'Nova mensagem do cliente', v_preview, 'booking');
    ELSE
        -- Locadora (ou expedição) escreveu: avisa o cliente
        INSERT INTO public.notifications (user_id, title, message, type)
        SELECT DISTINCT b.renter_id, 'Nova mensagem da locadora', v_preview, 'booking'
          FROM public.bookings b
         WHERE COALESCE(b.project_id, b.id) = NEW.group_key AND b.company_id = NEW.company_id;
    END IF;
    RETURN NEW;
END;
$$;
