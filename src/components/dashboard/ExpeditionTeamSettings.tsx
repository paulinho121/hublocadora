import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Copy, Loader2, PackageCheck, Trash2, UserPlus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { confirmAction } from '@/components/ui/confirm-dialog';
import { supabase } from '@/lib/supabase';
import { friendlyError } from '@/lib/errors';

/**
 * Equipe de expedição (V57): a locadora cadastra o e-mail do funcionário. Ele
 * cria a conta com esse e-mail e entra direto no painel de expedição, sem ver
 * valores, financeiro, inventário ou configurações.
 */

interface StaffMember {
  id: string;
  email: string;
  full_name: string | null;
  user_id: string | null;
  accepted_at: string | null;
  created_at: string;
}

export function ExpeditionTeamSettings({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');

  const { data: members = [], isLoading, error } = useQuery({
    queryKey: ['expedition-team', companyId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('company_staff')
        .select('id, email, full_name, user_id, accepted_at, created_at')
        .eq('company_id', companyId)
        .order('created_at');
      if (error) throw error;
      return (data || []) as StaffMember[];
    },
  });

  const add = useMutation({
    mutationFn: async () => {
      const { error } = await supabase.rpc('add_expedition_member', { p_email: email.trim(), p_full_name: name.trim() || null });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('Pessoa adicionada. Envie o link de acesso para ela.');
      setEmail('');
      setName('');
      queryClient.invalidateQueries({ queryKey: ['expedition-team', companyId] });
    },
    onError: e => toast.error(friendlyError(e, 'Não foi possível adicionar.')),
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.rpc('remove_expedition_member', { p_member_id: id });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('Acesso removido.');
      queryClient.invalidateQueries({ queryKey: ['expedition-team', companyId] });
    },
    onError: e => toast.error(friendlyError(e, 'Não foi possível remover.')),
  });

  const accessLink = `${window.location.origin}/register`;
  const copyInvite = async (m: StaffMember) => {
    const text = `Olá${m.full_name ? `, ${m.full_name.split(' ')[0]}` : ''}! Seu acesso à expedição no CineHub está liberado. Crie sua conta com o e-mail ${m.email} em ${accessLink} (se já tiver conta, é só entrar).`;
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Convite copiado. Cole no WhatsApp ou e-mail.');
    } catch {
      toast.info(text);
    }
  };

  const emailValid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim());
  // Sem a migration V57 a tabela não existe
  const missing = !!error && /company_staff|does not exist|schema cache/i.test(String((error as any)?.message || ''));

  return (
    <section className="rounded-2xl border border-zinc-800 bg-zinc-900/30 p-5 md:p-6 space-y-5" aria-labelledby="expedition-team-title">
      <div className="flex items-start gap-3">
        <div className="h-10 w-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
          <PackageCheck className="h-5 w-5" />
        </div>
        <div>
          <h3 id="expedition-team-title" className="text-lg font-bold text-white">Equipe de expedição</h3>
          <p className="text-sm text-zinc-500">
            Quem separa, envia e recebe os equipamentos. Cada pessoa entra com o próprio login e vê só o painel de expedição: sem valores, financeiro ou inventário.
          </p>
        </div>
      </div>

      {missing ? (
        <p className="text-sm text-amber-200">Falta rodar a migração V57 no Supabase para ativar a equipe de expedição.</p>
      ) : (
        <>
          <form
            onSubmit={e => { e.preventDefault(); if (emailValid) add.mutate(); }}
            className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2"
          >
            <input value={name} onChange={e => setName(e.target.value)} placeholder="Nome (opcional)" aria-label="Nome do funcionário"
              className="h-11 bg-zinc-950 border border-zinc-800 rounded-xl px-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50" />
            <input value={email} onChange={e => setEmail(e.target.value)} type="email" inputMode="email" placeholder="E-mail do funcionário" aria-label="E-mail do funcionário"
              className="h-11 bg-zinc-950 border border-zinc-800 rounded-xl px-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50" />
            <Button type="submit" disabled={!emailValid || add.isPending} className="h-11 rounded-xl font-semibold gap-2">
              {add.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <><UserPlus className="h-4 w-4" /> Adicionar</>}
            </Button>
          </form>

          {isLoading ? (
            <div className="py-6 flex justify-center"><Loader2 className="h-5 w-5 animate-spin text-zinc-500" /></div>
          ) : members.length === 0 ? (
            <p className="text-sm text-zinc-500">Ninguém na equipe ainda.</p>
          ) : (
            <ul className="divide-y divide-zinc-800 rounded-xl border border-zinc-800">
              {members.map(m => (
                <li key={m.id} className="p-3 flex flex-col sm:flex-row sm:items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-white truncate">{m.full_name || m.email}</p>
                    <p className="text-xs text-zinc-500 truncate">
                      {m.full_name ? `${m.email} · ` : ''}
                      {m.user_id
                        ? <span className="text-emerald-400">Acesso ativo</span>
                        : <span className="text-amber-300">Aguardando criar a conta</span>}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    {!m.user_id && (
                      <Button variant="outline" onClick={() => copyInvite(m)} className="h-10 rounded-xl border-zinc-700 text-xs font-semibold gap-1.5">
                        <Copy className="h-3.5 w-3.5" /> Copiar convite
                      </Button>
                    )}
                    <Button variant="ghost" disabled={remove.isPending}
                      onClick={async () => {
                        const ok = await confirmAction({
                          title: `Remover ${m.full_name || m.email}?`,
                          description: 'A pessoa perde o acesso ao painel de expedição na hora.',
                          confirmLabel: 'Remover',
                          destructive: true,
                        });
                        if (ok) remove.mutate(m.id);
                      }}
                      aria-label={`Remover ${m.full_name || m.email}`}
                      className="h-10 rounded-xl text-zinc-400 hover:text-destructive text-xs font-semibold gap-1.5">
                      <Trash2 className="h-3.5 w-3.5" /> Remover
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-zinc-500">
            A pessoa cria a conta em <span className="text-zinc-300">{accessLink}</span> com o e-mail cadastrado aqui e entra direto na expedição.
          </p>
        </>
      )}
    </section>
  );
}
