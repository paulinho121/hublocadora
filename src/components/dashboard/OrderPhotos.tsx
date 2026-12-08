import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { format, parseISO } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { Camera, ChevronLeft, ChevronRight, ImagePlus, Loader2, X } from 'lucide-react';
import { toast } from 'sonner';

import { supabase } from '@/lib/supabase';
import { friendlyError } from '@/lib/errors';

/**
 * Fotos do pedido, por etapa (V53 + V62). Servem de prova do que saiu da
 * locadora, do que chegou no cliente e do que voltou. Bucket privado
 * "order-photos", pasta <pedido>/<locadora>/ — só as partes do pedido veem.
 * Ninguém troca nem apaga as fotos pelo app.
 */

const BUCKET = 'order-photos';
export const MAX_PHOTOS_PER_STAGE = 10;

export type PhotoStage = 'dispatch' | 'receipt' | 'return_sent' | 'return_received';

export const PHOTO_STAGES: { id: PhotoStage; label: string; who: string }[] = [
  { id: 'dispatch', label: 'Saída', who: 'locadora' },
  { id: 'receipt', label: 'Chegada', who: 'cliente' },
  { id: 'return_sent', label: 'Devolução', who: 'cliente' },
  { id: 'return_received', label: 'Retorno', who: 'locadora' },
];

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

/** Envia as fotos de uma etapa e registra no pedido. Devolve quantas foram enviadas. */
export async function uploadOrderPhotos(groupKey: string, companyId: string, stage: PhotoStage, files: File[]) {
  let sent = 0;
  for (const file of files) {
    const blob = await compressImage(file);
    const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
    const path = `${groupKey}/${companyId}/${crypto.randomUUID()}.${ext}`;
    const { error: upErr } = await supabase.storage.from(BUCKET).upload(path, blob, { contentType: blob.type || file.type, upsert: false });
    if (upErr) throw upErr;
    const { error: rowErr } = await supabase.from('order_receipt_photos').insert({ group_key: groupKey, company_id: companyId, file_path: path, stage });
    if (rowErr) throw rowErr;
    sent++;
  }
  return sent;
}

export interface OrderPhoto {
  id: string;
  url: string;
  stage: PhotoStage;
  created_at: string;
}

export const orderPhotosKey = (groupKey: string, companyId: string) => ['receipt-photos', groupKey, companyId];

/** Fotos do pedido (todas as etapas), com link temporário para abrir */
export function useOrderPhotos(groupKey: string, companyId: string) {
  return useQuery({
    queryKey: orderPhotosKey(groupKey, companyId),
    queryFn: async (): Promise<OrderPhoto[]> => {
      const { data, error } = await supabase
        .from('order_receipt_photos')
        .select('id, file_path, created_at, stage')
        .eq('group_key', groupKey)
        .eq('company_id', companyId)
        .order('created_at');
      if (error) return [];
      const signed = await Promise.all((data || []).map(async (p: any) => {
        const { data: s } = await supabase.storage.from(BUCKET).createSignedUrl(p.file_path, 3600);
        return s?.signedUrl ? { id: p.id, url: s.signedUrl, stage: (p.stage || 'receipt') as PhotoStage, created_at: p.created_at } : null;
      }));
      return signed.filter(Boolean) as OrderPhoto[];
    },
    staleTime: 30 * 60_000,
    enabled: !!groupKey && !!companyId,
  });
}

const when = (iso: string) => format(parseISO(iso), "dd/MM 'às' HH:mm", { locale: ptBR });

/** Visualizador em tela cheia (funciona no app instalado, sem abrir outra aba) */
function PhotoViewer({ photos, index, onClose }: { photos: OrderPhoto[]; index: number; onClose: () => void }) {
  const [i, setI] = useState(index);
  const p = photos[i];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight') setI(n => Math.min(photos.length - 1, n + 1));
      if (e.key === 'ArrowLeft') setI(n => Math.max(0, n - 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [photos.length, onClose]);
  if (!p) return null;
  const stage = PHOTO_STAGES.find(s => s.id === p.stage);
  return createPortal(
    <div className="fixed inset-0 z-[200] bg-black/95 flex flex-col" role="dialog" aria-label="Foto do pedido">
      <div className="flex items-center justify-between gap-3 p-3 text-white" style={{ paddingTop: 'calc(env(safe-area-inset-top) + 12px)' }}>
        <p className="text-sm">
          <span className="font-semibold">{stage?.label}</span>
          <span className="text-white/60"> · {stage?.who} · {when(p.created_at)} · {i + 1}/{photos.length}</span>
        </p>
        <button onClick={onClose} aria-label="Fechar" className="h-10 w-10 rounded-full bg-white/10 flex items-center justify-center">
          <X className="h-5 w-5" />
        </button>
      </div>
      <div className="flex-1 min-h-0 flex items-center justify-center relative px-2">
        <img src={p.url} alt={`Foto ${stage?.label}`} className="max-h-full max-w-full object-contain" />
        {i > 0 && (
          <button onClick={() => setI(i - 1)} aria-label="Foto anterior" className="absolute left-2 h-11 w-11 rounded-full bg-white/10 text-white flex items-center justify-center">
            <ChevronLeft className="h-6 w-6" />
          </button>
        )}
        {i < photos.length - 1 && (
          <button onClick={() => setI(i + 1)} aria-label="Próxima foto" className="absolute right-2 h-11 w-11 rounded-full bg-white/10 text-white flex items-center justify-center">
            <ChevronRight className="h-6 w-6" />
          </button>
        )}
      </div>
      <div style={{ height: 'calc(env(safe-area-inset-bottom) + 12px)' }} />
    </div>,
    document.body,
  );
}

function Thumbs({ photos, all, onOpen }: { photos: OrderPhoto[]; all: OrderPhoto[]; onOpen: (index: number) => void }) {
  return (
    <>
      {photos.map(p => (
        <button key={p.id} type="button" onClick={() => onOpen(all.indexOf(p))}
          className="relative h-20 w-20 rounded-xl overflow-hidden border border-zinc-800 bg-zinc-900 shrink-0"
          aria-label={`Abrir foto de ${when(p.created_at)}`}>
          <img src={p.url} alt="" className="h-full w-full object-cover" loading="lazy" />
          <span className="absolute bottom-0 inset-x-0 bg-black/60 text-[10px] text-white text-center leading-4">{format(parseISO(p.created_at), 'dd/MM HH:mm')}</span>
        </button>
      ))}
    </>
  );
}

/**
 * Fotos de UMA etapa, com botão para tirar foto. Cada foto sobe na hora
 * (não dá para trocar nem apagar depois). Use `required` para pedir ao menos uma.
 */
export function StagePhotos({ groupKey, companyId, stage, title, hint, required, disabled }: {
  groupKey: string;
  companyId: string;
  stage: PhotoStage;
  title: string;
  hint?: string;
  required?: boolean;
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const { data: all = [], isLoading } = useOrderPhotos(groupKey, companyId);
  const photos = all.filter(p => p.stage === stage);
  const [uploading, setUploading] = useState(0);
  const [open, setOpen] = useState<number | null>(null);

  const add = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const images = Array.from(list)
      .filter(f => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name))
      .slice(0, Math.max(0, MAX_PHOTOS_PER_STAGE - photos.length));
    if (images.length === 0) return;
    setUploading(images.length);
    try {
      const sent = await uploadOrderPhotos(groupKey, companyId, stage, images);
      toast.success(sent === 1 ? 'Foto registrada no pedido.' : `${sent} fotos registradas no pedido.`);
    } catch (e) {
      toast.error(friendlyError(e, 'Não foi possível enviar a foto. Tente de novo.'));
    } finally {
      setUploading(0);
      queryClient.invalidateQueries({ queryKey: orderPhotosKey(groupKey, companyId) });
    }
  };

  const missing = required && !isLoading && photos.length === 0;

  return (
    <div className={`rounded-xl border p-3 space-y-2 ${missing ? 'border-amber-500/40 bg-amber-500/5' : 'border-zinc-800 bg-zinc-950/30'}`}>
      <div>
        <p className="text-sm font-semibold text-zinc-200 flex items-center gap-2">
          <Camera className="h-4 w-4 text-primary" /> {title}
          {required && <span className={`text-[11px] font-semibold ${photos.length ? 'text-emerald-400' : 'text-amber-300'}`}>{photos.length ? `${photos.length} ${photos.length === 1 ? 'foto' : 'fotos'}` : 'obrigatória'}</span>}
        </p>
        {hint && <p className="text-xs text-zinc-500 mt-0.5">{hint}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Thumbs photos={photos} all={photos} onOpen={setOpen} />
        {Array.from({ length: uploading }).map((_, n) => (
          <div key={`up-${n}`} className="h-20 w-20 rounded-xl border border-zinc-800 bg-zinc-900 flex items-center justify-center">
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          </div>
        ))}
        {photos.length + uploading < MAX_PHOTOS_PER_STAGE && (
          <label className={`h-20 w-20 rounded-xl border-2 border-dashed flex flex-col items-center justify-center gap-1 ${
            disabled || uploading ? 'opacity-50 border-zinc-700 text-zinc-500' : 'cursor-pointer border-zinc-700 text-zinc-400 hover:border-primary/50 hover:text-primary'
          }`}>
            <ImagePlus className="h-5 w-5" />
            <span className="text-[11px] font-semibold">Tirar foto</span>
            <input
              type="file"
              accept="image/*"
              capture="environment"
              multiple
              disabled={disabled || uploading > 0}
              onChange={e => { add(e.target.files); e.target.value = ''; }}
              className="hidden"
              aria-label={`Tirar foto: ${title}`}
            />
          </label>
        )}
      </div>
      {open !== null && <PhotoViewer photos={photos} index={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** Todas as fotos do pedido, separadas por etapa, para comparar o que saiu com o que voltou */
export function OrderPhotoGallery({ groupKey, companyId, title = 'Fotos do pedido' }: { groupKey: string; companyId: string; title?: string }) {
  const { data: all = [] } = useOrderPhotos(groupKey, companyId);
  const [open, setOpen] = useState<number | null>(null);
  if (all.length === 0) return null;
  // Ordem das etapas, para o visualizador seguir saída → chegada → devolução → retorno
  const ordered = PHOTO_STAGES.flatMap(s => all.filter(p => p.stage === s.id));

  return (
    <div className="space-y-2">
      <p className="text-sm font-semibold text-zinc-200 flex items-center gap-2"><Camera className="h-4 w-4 text-primary" /> {title}</p>
      <div className="space-y-3">
        {PHOTO_STAGES.map(s => {
          const photos = ordered.filter(p => p.stage === s.id);
          if (photos.length === 0) return null;
          return (
            <div key={s.id} className="space-y-1.5">
              <p className="text-xs text-zinc-500"><span className="font-semibold text-zinc-300">{s.label}</span> · fotos da {s.who}</p>
              <div className="flex gap-2 overflow-x-auto pb-1">
                <Thumbs photos={photos} all={ordered} onOpen={setOpen} />
              </div>
            </div>
          );
        })}
      </div>
      {open !== null && <PhotoViewer photos={ordered} index={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
