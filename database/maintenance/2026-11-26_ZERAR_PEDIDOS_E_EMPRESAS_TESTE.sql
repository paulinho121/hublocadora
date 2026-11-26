-- ==============================================================================
-- ZERAR PEDIDOS E APAGAR AS EMPRESAS DE TESTE (26/11/2026)
--
-- Para o teste rodar de novo sem "CPF/CNPJ já cadastrado":
--   - apaga todos os pedidos e o que nasce deles (como o ZERAR_PEDIDOS);
--   - apaga as EMPRESAS de teste, liberando os CPFs/CNPJs.
-- FICAM: a empresa dona dos equipamentos (Paulinho CINE) e as de administradores,
--        os equipamentos, as categorias e TODAS as contas de login.
--        Quem testou entra de novo e cai na tela de cadastro da empresa.
-- (Opcional, Etapa 3: apagar também as contas de login de quem testou.)
--
-- Rode no Supabase → SQL Editor:
--   ETAPA 1: só confere (não altera nada).
--   ETAPA 2: backup completo num schema novo e depois limpa (tudo ou nada).
-- ==============================================================================


-- ==============================================================================
-- ETAPA 1 — CONFERÊNCIA (somente leitura)
-- ==============================================================================

-- Empresas: FICA = dona de equipamento ou de um administrador; SAI = teste
SELECT CASE WHEN EXISTS (SELECT 1 FROM public.equipments e WHERE e.company_id = c.id)
              OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = c.owner_id AND p.role = 'admin')
            THEN 'FICA' ELSE 'SAI' END AS acao,
       c.name, c.document, c.status, c.created_at::date AS criada_em
FROM public.companies c
ORDER BY 1, c.name;


-- ==============================================================================
-- ETAPA 2 — BACKUP + LIMPEZA
-- ==============================================================================

BEGIN;

-- 2a. Backup de todas as tabelas do schema public num schema novo
DO $$
DECLARE
  r record;
  v_schema text := 'backup_' || to_char(now() AT TIME ZONE 'America/Sao_Paulo', 'YYYYMMDD_HH24MI');
BEGIN
  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', v_schema);
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('DROP TABLE IF EXISTS %I.%I', v_schema, r.tablename);
    EXECUTE format('CREATE TABLE %I.%I AS TABLE public.%I', v_schema, r.tablename, r.tablename);
  END LOOP;
  PERFORM set_config('cinehub.backup_schema', v_schema, true);
END $$;

-- 2b. Zera os pedidos e tudo o que depende deles
DO $$
DECLARE
  t text;
  existentes text[] := '{}';
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'bookings','deliveries','delivery_secrets','payments','financial_transactions',
    'financial_audit_log','booking_extensions','rental_contracts','contracts','order_messages',
    'logistics_tracking','reviews','network_logs','inventory_status_logs',
    'internal_transfers','project_shipments','projects','notifications'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      existentes := existentes || format('public.%I', t);
    END IF;
  END LOOP;
  EXECUTE 'TRUNCATE ' || array_to_string(existentes, ', ') || ' RESTART IDENTITY CASCADE';
END $$;

DO $$
BEGIN
  IF to_regclass('public.rental_contract_seq') IS NOT NULL THEN
    ALTER SEQUENCE public.rental_contract_seq RESTART WITH 1;
  END IF;
END $$;

-- 2c. Empresas que saem (as de teste): uma visão usada pelos passos abaixo
--     (não é tabela temporária: o SQL Editor do Supabase as descarta entre comandos)
CREATE OR REPLACE VIEW public._empresas_teste AS
SELECT c.id, c.owner_id
FROM public.companies c
WHERE NOT EXISTS (SELECT 1 FROM public.equipments e WHERE e.company_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = c.owner_id AND p.role = 'admin');

-- Guarda quem eram os donos antes de desligar as contas (a visão muda depois)
CREATE TABLE IF NOT EXISTS public._donos_empresas_teste (id uuid PRIMARY KEY);
TRUNCATE public._donos_empresas_teste;
INSERT INTO public._donos_empresas_teste SELECT DISTINCT owner_id FROM public._empresas_teste WHERE owner_id IS NOT NULL;

-- 2d. Desliga as contas dessas empresas (a conta continua; volta para o cadastro da empresa)
UPDATE public.profiles
   SET company_id = NULL
 WHERE company_id IN (SELECT id FROM public._empresas_teste);

UPDATE public.profiles
   SET role = 'client'
 WHERE id IN (SELECT id FROM public._donos_empresas_teste) AND role NOT IN ('admin');

-- 2e. Apaga o que pertence só a essas empresas e depois as empresas
DO $$
DECLARE r record;
BEGIN
  -- Tabelas que apontam para companies (filiais, estoque por filial, convites…), menos profiles
  FOR r IN
    SELECT DISTINCT cl.relname AS tabela, a.attname AS coluna
    FROM pg_constraint con
    JOIN pg_class cl ON cl.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = 'public'
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
    WHERE con.contype = 'f'
      AND con.confrelid = 'public.companies'::regclass
      AND cl.relname NOT IN ('profiles', 'companies')
  LOOP
    EXECUTE format('DELETE FROM public.%I WHERE %I IN (SELECT id FROM public._empresas_teste)', r.tabela, r.coluna);
  END LOOP;
END $$;

DELETE FROM public.companies WHERE id IN (SELECT id FROM public._empresas_teste);

-- Limpa as ajudas usadas acima
DROP VIEW IF EXISTS public._empresas_teste;
DROP TABLE IF EXISTS public._donos_empresas_teste;

-- 2f. Equipamentos disponíveis
UPDATE public.equipments SET status = 'available' WHERE status <> 'available';

-- 2g. Conferência final
SELECT 'backup salvo em' AS item, current_setting('cinehub.backup_schema', true) AS valor
UNION ALL SELECT 'pedidos', count(*)::text FROM public.bookings
UNION ALL SELECT 'contratos', count(*)::text FROM public.rental_contracts
UNION ALL SELECT 'empresas que ficaram', string_agg(name, ', ' ORDER BY name) FROM public.companies
UNION ALL SELECT 'equipamentos disponíveis',
       string_agg(name || ' (' || stock_quantity || ' un.)', ', ' ORDER BY name)
  FROM public.equipments WHERE status = 'available';

COMMIT;


-- ==============================================================================
-- ETAPA 3 (OPCIONAL) — APAGAR TAMBÉM AS CONTAS DE LOGIN DE QUEM TESTOU
-- Só se quiser que o teste comece do zero, com cadastro de e-mail novo.
-- Apaga as contas que ficaram sem empresa, menos administradores.
-- Rode a Etapa 2 antes. Para rodar, tire os "--".
-- ==============================================================================
-- BEGIN;
-- DELETE FROM auth.users u
--  WHERE NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.owner_id = u.id)
--    AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = u.id AND (p.role = 'admin' OR p.company_id IS NOT NULL));
-- COMMIT;
