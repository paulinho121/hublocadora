import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, ArrowRight, CalendarDays, CheckCircle2, LayoutDashboard } from 'lucide-react';
import { Button } from '@/components/ui/button';

/**
 * Popup depois de finalizar o pedido: confirma o envio e mostra ONDE os pedidos
 * ficam (Pedidos na barra de baixo, no celular; Meu painel › Pedidos, no computador).
 */

interface PlacedResult {
  name: string;
  success: boolean;
  error?: string;
}

interface OrderPlacedDialogProps {
  results: PlacedResult[];
  onViewOrders: () => void;
  onContinue: () => void;
}

export function OrderPlacedDialog({ results, onViewOrders, onContinue }: OrderPlacedDialogProps) {
  const failed = results.filter(r => !r.success);
  const sent = results.length - failed.length;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onContinue(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onContinue]);

  return createPortal(
    <div className="fixed inset-0 z-[210] flex items-end sm:items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="order-placed-title">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onContinue} />
      <div className="relative w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-3xl p-6 shadow-2xl animate-in fade-in slide-in-from-bottom-4 duration-300"
        style={{ marginBottom: 'env(safe-area-inset-bottom)' }}>
        <div className="text-center">
          <div className="w-16 h-16 rounded-full bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center mx-auto mb-4">
            <CheckCircle2 className="w-8 h-8 text-emerald-500" />
          </div>
          <h2 id="order-placed-title" className="text-2xl font-bold tracking-tight text-white">
            {failed.length === 0 ? 'Pedido enviado!' : 'Pedido enviado em parte'}
          </h2>
          <p className="text-sm text-zinc-400 mt-1.5">
            {sent} {sent === 1 ? 'equipamento enviado' : 'equipamentos enviados'} para aprovação.
            Você recebe uma notificação quando a locadora responder.
          </p>
        </div>

        {/* Onde ficam os pedidos */}
        <div className="mt-5 rounded-2xl border border-primary/30 bg-primary/5 p-4">
          <p className="text-sm font-semibold text-white mb-3">Onde acompanhar seus pedidos</p>

          {/* Celular: item "Pedidos" da barra de baixo */}
          <div className="md:hidden flex items-center gap-3">
            <span className="h-12 px-4 rounded-full bg-primary/15 text-primary flex items-center gap-2 font-semibold text-sm shrink-0 ring-2 ring-primary/40">
              <CalendarDays className="h-5 w-5" /> Pedidos
            </span>
            <p className="text-sm text-zinc-300 leading-snug">Toque em <strong className="text-white">Pedidos</strong>, na barra de baixo da tela.</p>
          </div>

          {/* Computador: Meu painel › Pedidos */}
          <div className="hidden md:flex items-center gap-3">
            <span className="h-11 px-3.5 rounded-xl bg-primary/15 text-primary flex items-center gap-2 font-semibold text-sm shrink-0 ring-2 ring-primary/40">
              <LayoutDashboard className="h-4 w-4" /> Meu painel
            </span>
            <p className="text-sm text-zinc-300 leading-snug">No topo da página, abra <strong className="text-white">Meu painel › Pedidos</strong>.</p>
          </div>

          <p className="text-xs text-zinc-500 mt-3">Lá você vê a aprovação, o contrato, a entrega e conversa com a locadora.</p>
        </div>

        {failed.length > 0 && (
          <div className="mt-4 space-y-2">
            {failed.map(r => (
              <div key={r.name} className="flex gap-2 p-3 rounded-xl border border-red-500/20 bg-red-500/5">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="text-xs font-bold text-white truncate">{r.name}</p>
                  <p className="text-[11px] text-red-400">{r.error ?? 'Não foi enviado.'} Continua no seu carrinho.</p>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="mt-6 flex flex-col gap-2">
          <Button autoFocus onClick={onViewOrders} className="w-full h-12 rounded-2xl font-semibold text-sm">
            Ver meus pedidos <ArrowRight className="w-4 h-4 ml-2" />
          </Button>
          <Button variant="ghost" onClick={onContinue} className="w-full h-12 rounded-2xl text-zinc-300 font-semibold text-sm">
            Continuar locando
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
