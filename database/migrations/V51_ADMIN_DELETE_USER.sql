-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V51_ADMIN_DELETE_USER
--
-- 1. EXCLUIR CONTA (Gestão HUB → Usuários): o admin apaga a conta de alguém e a
--    pessoa precisa criar conta de novo do zero (mesmo e-mail e mesmo CPF/CNPJ
--    ficam livres). Apaga junto: pedidos que ela fez, mensagens, notificações,
--    contratos e a empresa dela (se a empresa não tiver equipamentos).
--    Travas: não exclui administradores, a própria conta, nem locadora com
--    equipamentos cadastrados.
--
-- 2. "ÚLTIMO LOGIN" REAL: a lista de usuários mostrava a última alteração do
--    perfil (por isso todos apareciam com a hora da limpeza). Agora vem o último
--    login de verdade e se a conta de login ainda existe.
--
-- Rode depois da V50. Pode rodar mais de uma vez.
-- ==============================================================================


-- ── 1. Apaga, em cascata, as linhas que impediriam apagar outras ─────────────
-- Para cada tabela que aponta para p_table:
--   - se a ligação BLOQUEIA a exclusão (NO ACTION/RESTRICT): apaga as linhas filhas
--     (e antes, os netos que as bloqueariam);
--   - se a ligação já é CASCADE: só trata os netos que bloqueariam;
--   - se é SET NULL/DEFAULT: deixa o banco cuidar.
-- profiles, companies e equipments nunca são apagados por aqui (são tratados à parte).
CREATE OR REPLACE FUNCTION public._cinehub_purge(p_table regclass, p_ids uuid[], p_depth int DEFAULT 0)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    r record;
    v_child_ids uuid[];
BEGIN
    IF p_ids IS NULL OR cardinality(p_ids) = 0 OR p_depth > 5 THEN
        RETURN;
    END IF;

    FOR r IN
        SELECT con.conrelid::regclass AS child, a.attname AS col, con.confdeltype AS on_delete
        FROM pg_constraint con
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        WHERE con.contype = 'f'
          AND con.confrelid = p_table
          AND array_length(con.conkey, 1) = 1
    LOOP
        CONTINUE WHEN r.child = p_table
                   OR r.child IN ('public.profiles'::regclass, 'public.companies'::regclass, 'public.equipments'::regclass)
                   OR r.on_delete IN ('n', 'd');

        -- Netos primeiro (se a tabela filha tem coluna id uuid)
        IF EXISTS (SELECT 1 FROM pg_attribute
                   WHERE attrelid = r.child AND attname = 'id' AND atttypid = 'uuid'::regtype AND NOT attisdropped) THEN
            EXECUTE format('SELECT array_agg(id) FROM %s WHERE %I = ANY ($1)', r.child, r.col)
               INTO v_child_ids USING p_ids;
            PERFORM public._cinehub_purge(r.child, v_child_ids, p_depth + 1);
        END IF;

        IF r.on_delete IN ('a', 'r') THEN
            EXECUTE format('DELETE FROM %s WHERE %I = ANY ($1)', r.child, r.col) USING p_ids;
        END IF;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public._cinehub_purge(regclass, uuid[], int) FROM PUBLIC, authenticated, anon;


-- ── 2. Excluir conta ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_delete_user(p_user_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_role text;
    v_name text;
    v_companies uuid[];
    v_blocked text;
BEGIN
    IF NOT public.cinehub_is_admin() THEN
        RAISE EXCEPTION 'Apenas administradores podem excluir contas.';
    END IF;
    IF p_user_id = auth.uid() THEN
        RAISE EXCEPTION 'Você não pode excluir a sua própria conta.';
    END IF;

    SELECT role, COALESCE(full_name, email) INTO v_role, v_name FROM public.profiles WHERE id = p_user_id;
    IF v_role = 'admin' THEN
        RAISE EXCEPTION 'Contas de administrador não podem ser excluídas por aqui.';
    END IF;

    v_companies := ARRAY(SELECT id FROM public.companies WHERE owner_id = p_user_id);

    SELECT c.name INTO v_blocked
      FROM public.companies c
     WHERE c.id = ANY (v_companies)
       AND EXISTS (SELECT 1 FROM public.equipments e WHERE e.company_id = c.id)
     LIMIT 1;
    IF v_blocked IS NOT NULL THEN
        RAISE EXCEPTION 'A locadora % tem equipamentos cadastrados. Remova os equipamentos antes de excluir a conta.', v_blocked;
    END IF;

    -- Empresas da pessoa: os outros membros ficam sem empresa; depois apaga tudo delas
    UPDATE public.profiles SET company_id = NULL
     WHERE company_id = ANY (v_companies) AND id <> p_user_id;
    PERFORM public._cinehub_purge('public.companies'::regclass, v_companies);
    DELETE FROM public.companies WHERE id = ANY (v_companies);

    -- O que aponta para o perfil (pedidos, projetos, mensagens, notificações, contratos…)
    PERFORM public._cinehub_purge('public.profiles'::regclass, ARRAY[p_user_id]);
    DELETE FROM public.profiles WHERE id = p_user_id;

    -- Conta de login (libera o e-mail para um cadastro novo)
    PERFORM public._cinehub_purge('auth.users'::regclass, ARRAY[p_user_id]);
    DELETE FROM auth.users WHERE id = p_user_id;

    RETURN COALESCE(v_name, 'Conta') || ' excluída.';
END;
$$;

REVOKE ALL ON FUNCTION public.admin_delete_user(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_user(uuid) TO authenticated;


-- ── 3. Lista de usuários do admin com o último login real ─────────────────────
DROP FUNCTION IF EXISTS public.admin_get_all_profiles();
CREATE FUNCTION public.admin_get_all_profiles()
RETURNS TABLE (
    id              uuid,
    email           text,
    full_name       text,
    role            text,
    company_id      uuid,
    created_at      timestamptz,
    updated_at      timestamptz,
    company_name    text,
    last_sign_in_at timestamptz,
    has_login       boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF NOT public.cinehub_is_admin() THEN
        RAISE EXCEPTION 'Acesso negado: apenas administradores podem listar todos os perfis.';
    END IF;

    RETURN QUERY
    SELECT
        p.id,
        p.email,
        p.full_name,
        p.role::text,
        p.company_id,
        p.created_at,
        p.updated_at,
        c.name AS company_name,
        u.last_sign_in_at,
        (u.id IS NOT NULL) AS has_login
    FROM public.profiles p
    LEFT JOIN public.companies c ON c.id = p.company_id
    LEFT JOIN auth.users u ON u.id = p.id
    ORDER BY p.created_at DESC;
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_get_all_profiles() TO authenticated;


-- ── 4. Conferência: contas sem login (sobraram de exclusões anteriores) ────────
SELECT p.full_name, p.email, (u.id IS NOT NULL) AS tem_login
FROM public.profiles p
LEFT JOIN auth.users u ON u.id = p.id
ORDER BY p.created_at DESC;
