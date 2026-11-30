import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, MessageCircle, Send } from 'lucide-react';
import { toast } from 'sonner';

import { supabase } from '@/lib/supabase';
import { useAuth } from '@/contexts/AuthContext';
import { friendlyError } from '@/lib/errors';

/**
 * Chat do pedido: conversa entre o cliente e uma locadora dentro de um pedido
 * (group_key = project_id do pedido, ou o próprio item). Tempo real.
 */

interface OrderMessage {
  id: string;
  group_key: string;
  company_id: string;
  sender_id: string;
  body: string;
  created_at: string;
  read_at: string | null;
  /** Lado de quem escreveu (V58) */
  sender_role?: 'renter' | 'provider' | null;
  /** Ex.: "João (Expedição)" (V58) */
  sender_label?: string | null;
}

interface OrderChatProps {
  groupKey: string;
  companyId: string;
  /** Com quem a pessoa está falando (nome da locadora ou do cliente) */
  counterpartName: string;
  /** Pedido encerrado: só leitura */
  readOnly?: boolean;
}

const timeLabel = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const hh = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return sameDay ? hh : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')} ${hh}`;
};

export function OrderChat({ groupKey, companyId, counterpartName, readOnly = false }: OrderChatProps) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const queryKey = ['order-messages', groupKey, companyId];

  const { data: messages = [], isLoading, error } = useQuery({
    queryKey,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('order_messages')
        .select('*')
        .eq('group_key', groupKey)
        .eq('company_id', companyId)
        .order('created_at', { ascending: true });
      if (error) throw error;
      return (data || []) as OrderMessage[];
    },
  });

  // Meu lado na conversa: a locadora e a expedição ficam do mesmo lado
  const { data: myRole } = useQuery({
    queryKey: ['order-chat-role', groupKey, companyId],
    queryFn: async () => {
      const { data, error } = await supabase.rpc('order_chat_role', { p_group_key: groupKey, p_company_id: companyId });
      if (error) return null;
      return (data as 'renter' | 'provider' | null) || null;
    },
    staleTime: 5 * 60_000,
  });
  const isMine = (m: OrderMessage) =>
    m.sender_id === user?.id || (!!myRole && !!m.sender_role && m.sender_role === myRole);

  // Mensagens novas chegam na hora
  useEffect(() => {
    const channel = supabase
      .channel(`order-chat-${groupKey}-${companyId}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'order_messages', filter: `group_key=eq.${groupKey}` }, () => {
        queryClient.invalidateQueries({ queryKey });
      })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [groupKey, companyId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Abriu a conversa (ou chegou mensagem): marca como lidas e rola para o fim
  const unreadFromOther = messages.some(m => !isMine(m) && !m.read_at);
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
    if (unreadFromOther) {
      supabase.rpc('mark_order_messages_read', { p_group_key: groupKey, p_company_id: companyId })
        .then(() => queryClient.invalidateQueries({ queryKey: ['order-messages-unread'] }));
    }
  }, [messages.length, unreadFromOther]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      // Pela função do banco: confere se a pessoa participa do pedido
      const { error } = await supabase.rpc('send_order_message', { p_group_key: groupKey, p_company_id: companyId, p_body: body });
      if (error) throw error;
      setText('');
      queryClient.invalidateQueries({ queryKey });
    } catch (e) {
      toast.error(friendlyError(e, 'Não foi possível enviar a mensagem.'));
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="rounded-2xl border border-zinc-800 bg-zinc-900/30 overflow-hidden" aria-label={`Conversa com ${counterpartName}`}>
      <div className="flex items-center gap-2 px-4 py-3 border-b border-zinc-800">
        <MessageCircle className="h-4 w-4 text-primary" />
        <p className="text-sm font-semibold text-zinc-100 truncate">Conversa com {counterpartName}</p>
      </div>

      <div ref={listRef} className="max-h-80 min-h-[120px] overflow-y-auto px-4 py-3 space-y-2" aria-live="polite">
        {isLoading ? (
          <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-primary" /></div>
        ) : error ? (
          <p className="text-sm text-zinc-500 text-center py-6">O chat ainda não está disponível.</p>
        ) : messages.length === 0 ? (
          <p className="text-sm text-zinc-500 text-center py-6">Nenhuma mensagem ainda. Tire dúvidas sobre o pedido por aqui.</p>
        ) : (
          messages.map(m => {
            const mine = isMine(m);
            // Quem escreveu, quando não fui eu: "João (Expedição)"
            const who = m.sender_id !== user?.id ? m.sender_label : null;
            return (
              <div key={m.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[80%] rounded-2xl px-3.5 py-2 ${mine ? 'bg-primary text-white rounded-br-md' : 'bg-zinc-800/80 text-zinc-100 rounded-bl-md'}`}>
                  {who && <p className={`text-[11px] font-semibold mb-0.5 ${mine ? 'text-white/80' : 'text-zinc-400'}`}>{who}</p>}
                  <p className="text-sm whitespace-pre-wrap break-words">{m.body}</p>
                  <p className={`text-[10px] mt-0.5 text-right ${mine ? 'text-white/70' : 'text-zinc-500'}`}>
                    {timeLabel(m.created_at)}{mine && m.read_at ? ' · lida' : ''}
                  </p>
                </div>
              </div>
            );
          })
        )}
      </div>

      {readOnly ? (
        <p className="p-3 border-t border-zinc-800 text-xs text-zinc-500 text-center">Pedido encerrado: a conversa fica só para leitura.</p>
      ) : (
      <form
        onSubmit={e => { e.preventDefault(); send(); }}
        className="flex items-end gap-2 p-3 border-t border-zinc-800"
      >
        <textarea
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
          rows={1}
          maxLength={2000}
          placeholder="Escreva uma mensagem…"
          aria-label="Mensagem"
          className="flex-1 resize-none max-h-32 bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50"
        />
        <button
          type="submit"
          disabled={!text.trim() || sending}
          aria-label="Enviar mensagem"
          className="h-11 w-11 shrink-0 rounded-xl bg-primary text-white flex items-center justify-center disabled:opacity-40"
        >
          {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
        </button>
      </form>
      )}
    </section>
  );
}
