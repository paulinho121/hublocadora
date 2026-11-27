import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Camera, ImagePlus, X } from 'lucide-react';

import { supabase } from '@/lib/supabase';

/**
 * Fotos do recebimento: o cliente anexa ao confirmar que recebeu o pedido
 * (estado do equipamento na chegada). Bucket privado "order-photos", pasta
 * <pedido>/<locadora>/ — só o cliente e a locadora do pedido veem (V53).
 */

const BUCKET = 'order-photos';
export const MAX_RECEIPT_PHOTOS = 6;

// Meta por foto: pequena o bastante para não pesar no banco, nítida o bastante para ver o equipamento
const TARGET_BYTES = 250 * 1024;
const MAX_BYTES = 1024 * 1024; // o bucket recusa acima disso (V54)
const ATTEMPTS = [
  { side: 1280, quality: 0.6 },
  { side: 1024, quality: 0.5 },
  { side: 800, quality: 0.4 },
];

function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  // WebP onde o navegador gera (≈30% menor); senão JPEG
  return new Promise(resolve => canvas.toBlob(webp => {
    if (webp && webp.type === 'image/webp') return resolve(webp);
    canvas.toBlob(resolve, 'image/jpeg', quality);
  }, 'image/webp', quality));
}

/**
 * Reduz a foto no aparelho antes de enviar: até 1280 px no lado maior, WebP/JPEG
 * comprimido, mirando ~250 KB. Nunca envia o original pesado.
 */
export async function compressImage(file: File): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`Não foi possível ler a foto "${file.name}". Tire outra foto ou escolha uma imagem JPG/PNG.`);
  }
  let best: Blob | null = null;
  for (const { side, quality } of ATTEMPTS) {
    const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await encode(canvas, quality);
    if (blob && (!best || blob.size < best.size)) best = blob;
    if (best && best.size <= TARGET_BYTES) break;
  }
  bitmap.close?.();
  if (!best || best.size > MAX_BYTES) {
    throw new Error(`A foto "${file.name}" ficou grande demais mesmo reduzida. Tire outra foto.`);
  }
  return best;
}

/** Envia as fotos e registra no pedido. Devolve quantas foram enviadas. */
export async function uploadReceiptPhotos(groupKey: string, companyId: string, files: File[]) {
  let sent = 0;
  for (const file of files) {
    const blob = await compressImage(file);
    const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
    const path = `${groupKey}/${companyId}/${crypto.randomUUID()}.${ext}`;
    const { error: upErr } = await supabase.storage.from(BUCKET).upload(path, blob, { contentType: blob.type || file.type, upsert: false });
    if (upErr) throw upErr;
    const { error: rowErr } = await supabase.from('order_receipt_photos').insert({ group_key: groupKey, company_id: companyId, file_path: path });
    if (rowErr) throw rowErr;
    sent++;
  }
  return sent;
}

/** Escolher fotos (câmera ou galeria), com miniaturas e botão de tirar */
export function ReceiptPhotoPicker({ files, onChange, disabled }: { files: File[]; onChange: (files: File[]) => void; disabled?: boolean }) {
  const [previews, setPreviews] = useState<string[]>([]);

  useEffect(() => {
    const urls = files.map(f => URL.createObjectURL(f));
    setPreviews(urls);
    return () => urls.forEach(u => URL.revokeObjectURL(u));
  }, [files]);

  const add = (list: FileList | null) => {
    if (!list) return;
    const images = Array.from(list).filter(f => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name));
    onChange([...files, ...images].slice(0, MAX_RECEIPT_PHOTOS));
  };

  return (
    <div className="space-y-2">
      <p className="text-sm text-zinc-300">
        Fotos do recebimento <span className="text-zinc-500">(opcional)</span>
      </p>
      <p className="text-xs text-zinc-500">Registre como os equipamentos chegaram. A locadora também vê as fotos.</p>
      <div className="flex flex-wrap gap-2">
        {previews.map((src, i) => (
          <div key={src} className="relative h-20 w-20 rounded-xl overflow-hidden border border-zinc-800 bg-zinc-900">
            <img src={src} alt={`Foto ${i + 1}`} className="h-full w-full object-cover" />
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChange(files.filter((_, n) => n !== i))}
              aria-label={`Tirar a foto ${i + 1}`}
              className="absolute top-1 right-1 h-6 w-6 rounded-full bg-black/70 text-white flex items-center justify-center"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        {files.length < MAX_RECEIPT_PHOTOS && (
          <label className={`h-20 w-20 rounded-xl border-2 border-dashed border-zinc-700 flex flex-col items-center justify-center gap-1 text-zinc-400 ${disabled ? 'opacity-50' : 'cursor-pointer hover:border-primary/50 hover:text-primary'}`}>
            <ImagePlus className="h-5 w-5" />
            <span className="text-[11px] font-semibold">Adicionar</span>
            <input
              type="file"
              accept="image/*"
              multiple
              disabled={disabled}
              onChange={e => { add(e.target.files); e.target.value = ''; }}
              className="hidden"
              aria-label="Adicionar fotos do recebimento"
            />
          </label>
        )}
      </div>
    </div>
  );
}

/** Fotos enviadas no recebimento (cliente e locadora veem) */
export function ReceiptPhotoGallery({ groupKey, companyId }: { groupKey: string; companyId: string }) {
  const { data: photos = [] } = useQuery({
    queryKey: ['receipt-photos', groupKey, companyId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('order_receipt_photos')
        .select('id, file_path, created_at')
        .eq('group_key', groupKey)
        .eq('company_id', companyId)
        .order('created_at');
      if (error) return [];
      const signed = await Promise.all((data || []).map(async p => {
        const { data: s } = await supabase.storage.from(BUCKET).createSignedUrl(p.file_path, 3600);
        return s?.signedUrl ? { id: p.id, url: s.signedUrl } : null;
      }));
      return signed.filter(Boolean) as { id: string; url: string }[];
    },
    staleTime: 30 * 60_000,
  });

  if (photos.length === 0) return null;

  return (
    <div className="space-y-2">
      <p className="text-sm font-semibold text-zinc-200 flex items-center gap-2"><Camera className="h-4 w-4 text-primary" /> Fotos do recebimento</p>
      <div className="flex flex-wrap gap-2">
        {photos.map((p, i) => (
          <a key={p.id} href={p.url} target="_blank" rel="noreferrer" className="h-20 w-20 rounded-xl overflow-hidden border border-zinc-800 bg-zinc-900" aria-label={`Abrir a foto ${i + 1}`}>
            <img src={p.url} alt={`Foto do recebimento ${i + 1}`} className="h-full w-full object-cover" loading="lazy" />
          </a>
        ))}
      </div>
    </div>
  );
}
