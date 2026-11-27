-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V53_RECEIPT_PHOTOS
--
-- FOTOS NO RECEBIMENTO: ao confirmar que recebeu o pedido, o cliente pode anexar
-- fotos (estado do equipamento na chegada). Ficam num bucket PRIVADO
-- ("order-photos"), na pasta <pedido>/<locadora>/. Só o cliente e a locadora do
-- pedido (e o admin) veem; só o cliente envia; ninguém troca nem apaga pelo app.
--
-- Usa order_chat_role (V48) para saber quem participa do pedido.
-- Rode depois da V52. Pode rodar mais de uma vez.
-- ==============================================================================


-- ── 1. Registro das fotos ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.order_receipt_photos (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    group_key   uuid NOT NULL,
    company_id  uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    file_path   text NOT NULL UNIQUE,
    uploaded_by uuid NOT NULL DEFAULT auth.uid() REFERENCES public.profiles(id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS order_receipt_photos_order_idx ON public.order_receipt_photos (group_key, company_id, created_at);

ALTER TABLE public.order_receipt_photos ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "receipt_photos_select" ON public.order_receipt_photos;
CREATE POLICY "receipt_photos_select" ON public.order_receipt_photos
    FOR SELECT TO authenticated
    USING (public.order_chat_role(group_key, company_id) IS NOT NULL);

DROP POLICY IF EXISTS "receipt_photos_insert" ON public.order_receipt_photos;
CREATE POLICY "receipt_photos_insert" ON public.order_receipt_photos
    FOR INSERT TO authenticated
    WITH CHECK (uploaded_by = auth.uid()
                AND public.order_chat_role(group_key, company_id) = 'renter'
                AND file_path LIKE group_key::text || '/' || company_id::text || '/%');

GRANT SELECT, INSERT ON public.order_receipt_photos TO authenticated;


-- ── 2. Bucket privado ───────────────────────────────────────────────────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('order-photos', 'order-photos', false, 10485760,  -- 10 MB
        ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'])
ON CONFLICT (id) DO UPDATE SET
    public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Papel de quem acessa a pasta <pedido>/<locadora>/ (NULL se não participa)
CREATE OR REPLACE FUNCTION public.order_photo_role(p_name text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_parts text[] := storage.foldername(p_name);
    v_uuid  text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
    IF array_length(v_parts, 1) < 2 OR v_parts[1] !~* v_uuid OR v_parts[2] !~* v_uuid THEN
        RETURN NULL;
    END IF;
    RETURN public.order_chat_role(v_parts[1]::uuid, v_parts[2]::uuid);
END;
$$;

GRANT EXECUTE ON FUNCTION public.order_photo_role(text) TO authenticated;

-- Envio: só o cliente do pedido
DROP POLICY IF EXISTS "Order_Photos_Insert_Renter" ON storage.objects;
CREATE POLICY "Order_Photos_Insert_Renter" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'order-photos' AND public.order_photo_role(name) = 'renter');

-- Leitura: cliente e locadora do pedido (e admin)
DROP POLICY IF EXISTS "Order_Photos_Select_Parties" ON storage.objects;
CREATE POLICY "Order_Photos_Select_Parties" ON storage.objects
    FOR SELECT TO authenticated
    USING (bucket_id = 'order-photos' AND public.order_photo_role(name) IS NOT NULL);
-- Sem UPDATE/DELETE: as fotos enviadas não podem ser trocadas nem apagadas pelo app.


-- ── 3. Conferência ──────────────────────────────────────────────────────────────
SELECT 'tabela order_receipt_photos' AS item, to_regclass('public.order_receipt_photos') IS NOT NULL AS ok
UNION ALL SELECT 'bucket order-photos', EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'order-photos');
