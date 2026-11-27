-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V54_RECEIPT_PHOTOS_SIZE
--
-- As fotos do recebimento são reduzidas no aparelho (até 1280 px, WebP/JPEG,
-- ~250 KB). Para proteger o espaço do banco mesmo se alguém enviar por fora do
-- app, o bucket passa a recusar arquivos acima de 1 MB e aceita só JPEG/WebP/PNG.
--
-- Rode depois da V53. Pode rodar mais de uma vez.
-- ==============================================================================

UPDATE storage.buckets
   SET file_size_limit = 1048576,  -- 1 MB
       allowed_mime_types = ARRAY['image/jpeg', 'image/webp', 'image/png']
 WHERE id = 'order-photos';

-- Conferência: tamanho máximo e espaço usado hoje pelas fotos do recebimento
SELECT b.id,
       pg_size_pretty(b.file_size_limit::bigint) AS limite_por_arquivo,
       (SELECT count(*) FROM storage.objects o WHERE o.bucket_id = b.id) AS fotos,
       pg_size_pretty(COALESCE((SELECT sum((o.metadata->>'size')::bigint) FROM storage.objects o WHERE o.bucket_id = b.id), 0)) AS espaco_usado
FROM storage.buckets b
WHERE b.id = 'order-photos';
