-- ==============================================================================
-- ZERAR PEDIDOS PARA TESTE (26/11/2026)
-- Apaga todos os pedidos e tudo o que nasce deles: entregas, códigos de entrega,
-- contratos, prorrogações, mensagens do chat, projetos, pagamentos e notificações.
-- FICAM: usuários, empresas, filiais, categorias e os equipamentos (com o estoque).
--
-- Rode no Supabase → SQL Editor, em DUAS etapas:
--   ETAPA 1: só confere (não altera nada).
--   ETAPA 2: faz backup completo no schema backup_20261126 e depois zera.
-- ==============================================================================


-- ==============================================================================
-- ETAPA 1 — CONFERÊNCIA (somente leitura)
-- ==============================================================================

-- 1a. Equipamentos que FICAM
SELECT name, stock_quantity, status FROM public.equipments ORDER BY name;

-- 1b. Quantas linhas serão apagadas em cada tabela
SELECT t.tabela,
       (xpath('/row/c/text()',
              query_to_xml(format('SELECT count(*) AS c FROM public.%I', t.tabela), false, true, '')))[1]::text::int AS linhas
FROM unnest(ARRAY[
  'bookings','deliveries','delivery_secrets','payments','financial_transactions',
  'financial_audit_log','booking_extensions','rental_contracts','contracts','order_messages',
  'logistics_tracking','reviews','network_logs','inventory_status_logs',
  'internal_transfers','project_shipments','projects','notifications'
]) AS t(tabela)
WHERE to_regclass('public.' || t.tabela) IS NOT NULL;


-- ==============================================================================
-- ETAPA 2 — BACKUP + ZERAR PEDIDOS
-- Tudo roda numa transação: se qualquer comando falhar, nada é alterado.
-- ==============================================================================

BEGIN;

-- 2a. Backup de todas as tabelas do schema public (para desfazer: backup_20261126.<tabela>)
CREATE SCHEMA IF NOT EXISTS backup_20261126;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('DROP TABLE IF EXISTS backup_20261126.%I', r.tablename);
    EXECUTE format('CREATE TABLE backup_20261126.%I AS TABLE public.%I', r.tablename, r.tablename);
  END LOOP;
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

-- 2c. Numeração dos contratos recomeça do 1 (CT-2026-00001)
DO $$
BEGIN
  IF to_regclass('public.rental_contract_seq') IS NOT NULL THEN
    ALTER SEQUENCE public.rental_contract_seq RESTART WITH 1;
  END IF;
END $$;

-- 2d. Equipamentos disponíveis (o estoque é o total de unidades; não precisa mexer)
UPDATE public.equipments SET status = 'available' WHERE status <> 'available';

-- 2e. Conferência final: tudo zerado e os equipamentos disponíveis
SELECT 'pedidos' AS item, count(*)::text AS valor FROM public.bookings
UNION ALL SELECT 'entregas', count(*)::text FROM public.deliveries
UNION ALL SELECT 'contratos', count(*)::text FROM public.rental_contracts
UNION ALL SELECT 'equipamentos disponíveis',
       string_agg(name || ' (' || stock_quantity || ' un.)', ', ' ORDER BY name)
  FROM public.equipments WHERE status = 'available';

COMMIT;


-- ==============================================================================
-- (EMERGÊNCIA) DESFAZER — só se precisar voltar ao estado anterior.
-- Recoloca os pedidos e o resto a partir do backup. Para rodar, tire os "--".
-- ==============================================================================
-- BEGIN;
-- INSERT INTO public.projects         SELECT * FROM backup_20261126.projects;
-- INSERT INTO public.bookings         SELECT * FROM backup_20261126.bookings;
-- INSERT INTO public.deliveries       SELECT * FROM backup_20261126.deliveries;
-- INSERT INTO public.delivery_secrets SELECT * FROM backup_20261126.delivery_secrets;
-- INSERT INTO public.rental_contracts SELECT * FROM backup_20261126.rental_contracts;
-- INSERT INTO public.order_messages   SELECT * FROM backup_20261126.order_messages;
-- INSERT INTO public.notifications    SELECT * FROM backup_20261126.notifications;
-- COMMIT;
