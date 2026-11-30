import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageCircle, X } from 'lucide-react';

import { OrderChat } from './OrderChat';

/**
 * Botão "Chat" fixo no canto da tela (dentro do pedido), fácil de achar. Abre a
 * conversa com a locadora/cliente; um ponto avisa mensagem nova. Se o pedido tem
 * mais de uma locadora, escolhe com quem falar.
 */

export interface ChatThread {
  groupKey: string;
  companyId: string;
  /** Com quem é a conversa */
  name: string;
  unread: boolean;
}

export function OrderChatLauncher({ threads }: { threads: ChatThread[] }) {
  const [open, setOpen] = useState(false);
  const anyUnread = threads.some(t => t.unread);

  if (threads.length === 0) return null;

  return createPortal(
    <>
      {/* Botão flutuante (acima da barra de baixo no celular) */}
      {!open && (
        <button
          onClick={() => setOpen(true)}
          aria-label={anyUnread ? 'Abrir o chat do pedido: mensagem nova' : 'Abrir o chat do pedido'}
          className="fixed right-4 md:right-8 z-[70] h-14 pl-4 pr-5 rounded-full bg-primary text-white shadow-[0_10px_30px_rgba(225,29,72,0.35)] flex items-center gap-2 font-semibold text-sm hover:bg-primary/90 active:scale-95 transition-all bottom-[calc(env(safe-area-inset-bottom)+96px)] md:bottom-8"
        >
          <MessageCircle className="h-5 w-5" />
          Chat
          {anyUnread && (
            <span className="absolute -top-1 -right-1 flex h-4 w-4" aria-hidden>
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
              <span className="relative inline-flex h-4 w-4 rounded-full bg-amber-400 ring-2 ring-white" />
            </span>
          )}
        </button>
      )}

      {open && <OrderChatSheet threads={threads} onClose={() => setOpen(false)} />}
    </>,
    document.body,
  );
}

/** Conversa: de baixo para cima no celular, na lateral no computador */
export function OrderChatSheet({ threads, onClose, title = 'Chat do pedido', readOnly = false }: {
  threads: ChatThread[];
  onClose: () => void;
  title?: string;
  readOnly?: boolean;
}) {
  const [active, setActive] = useState(0);
  const thread = threads[Math.min(active, threads.length - 1)];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!thread) return null;

  return createPortal(
        <div className="fixed inset-0 z-[160]" role="dialog" aria-modal="true" aria-label="Chat do pedido">
          <div className="absolute inset-0 bg-black/50 backdrop-blur-[2px]" onClick={() => onClose()} />
          <div className="absolute inset-x-0 bottom-0 md:inset-x-auto md:right-6 md:bottom-6 md:w-[420px] max-h-[85vh] flex flex-col bg-zinc-950 border border-zinc-800 rounded-t-3xl md:rounded-3xl shadow-2xl animate-in slide-in-from-bottom-4 fade-in duration-200"
            style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
            <div className="flex items-center justify-between gap-3 px-4 pt-4 pb-2">
              <p className="text-base font-bold text-white">{title}</p>
              <button onClick={() => onClose()} aria-label="Fechar o chat" className="h-10 w-10 -mr-2 rounded-xl flex items-center justify-center text-zinc-500 hover:text-white">
                <X className="h-5 w-5" />
              </button>
            </div>
            {threads.length > 1 && (
              <div className="flex gap-2 px-4 pb-3 overflow-x-auto">
                {threads.map((t, i) => (
                  <button
                    key={`${t.groupKey}:${t.companyId}`}
                    onClick={() => setActive(i)}
                    className={`relative shrink-0 h-9 px-3 rounded-full text-xs font-semibold border ${i === active ? 'bg-primary text-white border-primary' : 'border-zinc-800 text-zinc-300'}`}
                  >
                    {t.name}
                    {t.unread && i !== active && <span className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-amber-400" aria-label="mensagem nova" />}
                  </button>
                ))}
              </div>
            )}
            <div className="flex-1 min-h-0 overflow-y-auto px-3 pb-3">
              <OrderChat key={`${thread.groupKey}:${thread.companyId}`} groupKey={thread.groupKey} companyId={thread.companyId} counterpartName={thread.name} readOnly={readOnly} />
            </div>
          </div>
        </div>,
    document.body,
  );
}
