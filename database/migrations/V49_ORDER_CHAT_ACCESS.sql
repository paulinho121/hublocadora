-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V49_ORDER_CHAT_ACCESS
--
-- PROBLEMA: o chat do pedido respondia "Você não tem permissão". A tabela
--   order_messages (V48) foi criada sem o GRANT para usuários logados, então o
--   banco recusava ler e gravar ("permission denied for table order_messages").
--
-- SOLUÇÃO
--   1. Libera leitura para usuários logados (quem vê o quê continua decidido
--      pela regra de acesso da V48: só o cliente e a locadora do pedido).
--   2. O envio passa a ser pela função send_order_message, que confere se a
--      pessoa participa do pedido e devolve uma mensagem clara se não participar.
--
-- Rode depois da V48. Pode rodar mais de uma vez.
-- ==============================================================================


-- ── 1. Acesso à tabela ──────────────────────────────────────────────────────────
GRANT SELECT, INSERT ON public.order_messages TO authenticated;


-- ── 2. Enviar mensagem ──────────────────────────────────────────────────────────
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


-- ── 3. Conferência ──────────────────────────────────────────────────────────────
SELECT privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public' AND table_name = 'order_messages' AND grantee = 'authenticated'
ORDER BY 1;
