import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { format, parseISO } from 'date-fns';
import { Check, Copy, Loader2, Receipt, RefreshCw, XCircle } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { confirmAction } from '@/components/ui/confirm-dialog';
import { supabase } from '@/lib/supabase';
import { friendlyError } from '@/lib/errors';
import { addDaysStr, todayStr } from '@/lib/schedule';

/**
 * Cobrança do pedido por boleto Itaú (V59). A locadora gera o boleto do pedido
 * inteiro; o cliente vê a linha digitável / Pix e o "Pago" aparece sozinho.
 */

interface Boleto {
  id: string;
  amount: number;
  due_date: string;
  status: 'issuing' | 'issued' | 'paid' | 'cancelled' | 'error';
  environment: 'sandbox' | 'production';
  nosso_numero: string | null;
  linha_digitavel: string | null;
  pix_copia_cola: string | null;
  description: string | null;
  error_message: string | null;
  paid_at: string | null;
  paid_amount: number | null;
  paid_manually: boolean;
  created_at: string;
}

interface Payer {
  name: string; document: string; email: string;
  street: string; number: string; neighborhood: string; city: string; state: string; zip: string;
}

const EMPTY_PAYER: Payer = { name: '', document: '', email: '', street: '', number: '', neighborhood: '', city: '', state: '', zip: '' };
const COLUMNS = 'id, amount, due_date, status, environment, nosso_numero, linha_digitavel, pix_copia_cola, description, error_message, paid_at, paid_amount, paid_manually, created_at';

const brl = (v: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v);
const dmy = (d: string) => format(parseISO(d), 'dd/MM/yyyy');

/** Mensagem de erro da Edge Function (vem no corpo da resposta) */
async function invokeBoleto(body: Record<string, unknown>) {
  const { data, error } = await supabase.functions.invoke('itau-boleto', { body });
  if (error) {
    let msg = error.message;
    try {
      const ctx = (error as any).context;
      if (ctx && typeof ctx.json === 'function') msg = (await ctx.json())?.error || msg;
    } catch { /* mantém a mensagem padrão */ }
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

function CopyLine({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success(`${label} copiado.`);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.info(value);
    }
  };
  return (
    <div className="space-y-1">
      <p className="text-[11px] font-semibold text-zinc-500">{label}</p>
      <div className="flex items-stretch gap-2">
        <code className="flex-1 min-w-0 text-xs text-zinc-200 bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2.5 break-all">{value}</code>
        <Button type="button" variant="outline" onClick={copy} aria-label={`Copiar ${label}`} className="h-auto shrink-0 rounded-xl border-zinc-700 px-3 gap-1.5 text-xs font-semibold">
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />} {copied ? 'Copiado' : 'Copiar'}
        </Button>
      </div>
    </div>
  );
}

export function OrderBillingPanel({ items, role }: { items: any[]; role: 'renter' | 'provider' }) {
  const queryClient = useQueryClient();
  const first = items[0];
  const groupKey: string = first?.project_id || first?.id;
  const companyId: string = first?.company_id;
  const isProvider = role === 'provider';

  const { data: boletos, error } = useQuery({
    queryKey: ['order-boletos', groupKey, companyId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('order_boletos')
        .select(COLUMNS)
        .eq('group_key', groupKey)
        .eq('company_id', companyId)
        .order('created_at', { ascending: false });
      if (error) throw error;
      return (data || []) as Boleto[];
    },
    enabled: !!groupKey && !!companyId,
  });

  // Total do pedido desta locadora (itens que valem)
  const orderTotal = useMemo(
    () => items.filter(i => !['rejected', 'cancelled'].includes(i.status)).reduce((s, i) => s + Number(i.total_amount || 0), 0),
    [items],
  );
  const pickup: string | undefined = items.map(i => i.start_date).filter(Boolean).sort()[0];

  const [formOpen, setFormOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [due, setDue] = useState('');
  const [payer, setPayer] = useState<Payer>(EMPTY_PAYER);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['order-boletos', groupKey, companyId] });

  const openForm = async () => {
    const t = todayStr();
    setAmount(orderTotal > 0 ? orderTotal.toFixed(2).replace('.', ',') : '');
    setDue(pickup && pickup >= t ? pickup : addDaysStr(t, 3));
    setFormOpen(true);
    const { data } = await supabase.rpc('boleto_payer_defaults', { p_group_key: groupKey });
    if (data) setPayer({ ...EMPTY_PAYER, ...(data as Partial<Payer>) });
  };

  // Trocou de pedido: fecha o formulário
  useEffect(() => { setFormOpen(false); }, [groupKey]);

  const parsedAmount = Number(amount.replace(/\./g, '').replace(',', '.'));
  const docDigits = payer.document.replace(/\D/g, '');
  const zipDigits = payer.zip.replace(/\D/g, '');
  const formValid = parsedAmount > 0 && !!due && due >= todayStr()
    && payer.name.trim() && (docDigits.length === 11 || docDigits.length === 14)
    && payer.street.trim() && payer.neighborhood.trim() && payer.city.trim() && payer.state.trim().length === 2 && zipDigits.length === 8;

  const issue = async () => {
    if (!formValid) return;
    setBusy('issue');
    try {
      await invokeBoleto({ action: 'issue', group_key: groupKey, amount: parsedAmount, due_date: due, payer });
      toast.success('Boleto gerado. O cliente já pode pagar pelo pedido.');
      setFormOpen(false);
    } catch (e) {
      toast.error(friendlyError(e, 'Não foi possível gerar o boleto.'));
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const act = async (b: Boleto, kind: 'refresh' | 'paid' | 'cancel') => {
    if (kind === 'paid' && !(await confirmAction({
      title: 'Marcar como pago?',
      description: `Use só se o pagamento de ${brl(b.amount)} já caiu na conta (ex.: pago por fora). O cliente será avisado.`,
      confirmLabel: 'Marcar como pago',
    }))) return;
    if (kind === 'cancel' && !(await confirmAction({
      title: 'Cancelar este boleto?',
      description: 'O sistema pede a baixa no Itaú. Depois você pode gerar outro.',
      confirmLabel: 'Cancelar boleto',
      destructive: true,
    }))) return;

    setBusy(`${kind}:${b.id}`);
    try {
      if (kind === 'paid') {
        const { error } = await supabase.rpc('mark_boleto_paid', { p_boleto_id: b.id });
        if (error) throw error;
        toast.success('Boleto marcado como pago.');
      } else if (kind === 'cancel') {
        if (b.status === 'issued') {
          const res = await invokeBoleto({ action: 'cancel', boleto_id: b.id });
          if (res?.warning) toast.warning(res.warning); else toast.success('Boleto cancelado.');
        } else {
          const { error } = await supabase.rpc('cancel_boleto_local', { p_boleto_id: b.id });
          if (error) throw error;
          toast.success('Boleto cancelado.');
        }
      } else {
        const res = await invokeBoleto({ action: 'refresh', boleto_id: b.id });
        toast[res?.status === 'paid' ? 'success' : 'info'](res?.status === 'paid' ? 'Pagamento confirmado!' : 'Ainda não consta pagamento no Itaú.');
      }
    } catch (e) {
      toast.error(friendlyError(e, 'Não foi possível concluir.'));
    } finally {
      setBusy(null);
      refresh();
    }
  };

  // Sem a V59 a tabela não existe: some (o cliente nem sabe que existe)
  if (error) {
    return isProvider && /order_boletos|does not exist|schema cache/i.test(String((error as any)?.message || ''))
      ? <p className="text-xs text-zinc-500">Cobrança por boleto: falta rodar a migração V59 no Supabase.</p>
      : null;
  }
  if (!boletos) return null;

  const visible = isProvider ? boletos : boletos.filter(b => b.status === 'issued' || b.status === 'paid');
  const hasOpenOrPaid = boletos.some(b => ['issuing', 'issued', 'paid'].includes(b.status));
  const live = items.some(i => ['approved', 'active', 'completed'].includes(i.status));
  if (!isProvider && visible.length === 0) return null;
  if (isProvider && !live && visible.length === 0) return null;

  const statusChip = (b: Boleto) => {
    const overdue = b.status === 'issued' && b.due_date < todayStr();
    const map: Record<Boleto['status'], [string, string]> = {
      issuing: ['Gerando…', 'bg-zinc-800 text-zinc-300'],
      issued: overdue ? ['Vencido', 'bg-red-500/15 text-red-300'] : ['Em aberto', 'bg-amber-400/15 text-amber-200'],
      paid: ['Pago', 'bg-emerald-500/15 text-emerald-300'],
      cancelled: ['Cancelado', 'bg-zinc-800 text-zinc-400'],
      error: ['Não gerado', 'bg-red-500/15 text-red-300'],
    };
    const [label, cls] = map[b.status];
    return <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${cls}`}>{label}</span>;
  };

  const field = (key: keyof Payer, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="flex flex-col gap-1">
      <span className="text-[11px] font-semibold text-zinc-500">{label}</span>
      <input
        value={payer[key]}
        onChange={e => setPayer(p => ({ ...p, [key]: key === 'state' ? e.target.value.toUpperCase().slice(0, 2) : e.target.value }))}
        className="h-11 bg-zinc-950 border border-zinc-800 rounded-xl px-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50"
        {...props}
      />
    </label>
  );

  return (
    <section className="rounded-2xl border border-zinc-800 bg-zinc-900/30 p-5 md:p-6 space-y-4" aria-label="Cobrança do pedido">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-white flex items-center gap-2"><Receipt className="h-4 w-4 text-primary" /> Cobrança</h3>
          <p className="text-xs text-zinc-500 mt-0.5">
            {isProvider ? `Total do pedido: ${brl(orderTotal)} · boleto Itaú` : 'Pague pelo boleto ou pelo Pix do boleto.'}
          </p>
        </div>
        {isProvider && !hasOpenOrPaid && !formOpen && live && (
          <Button onClick={openForm} className="h-10 rounded-xl text-xs font-semibold gap-1.5">
            <Receipt className="h-3.5 w-3.5" /> Gerar boleto
          </Button>
        )}
      </div>

      {/* ── Lista de boletos ── */}
      {visible.map(b => (
        <div key={b.id} className="rounded-xl border border-zinc-800 p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-lg font-bold text-white">{brl(b.amount)}</span>
            {statusChip(b)}
            {b.environment === 'sandbox' && <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300">Teste</span>}
            <span className="text-xs text-zinc-500 ml-auto">
              {b.status === 'paid' && b.paid_at ? `Pago em ${format(new Date(b.paid_at), 'dd/MM/yyyy')}${b.paid_manually && isProvider ? ' (baixa manual)' : ''}` : `Vence em ${dmy(b.due_date)}`}
            </span>
          </div>

          {b.status === 'issued' && (
            <div className="space-y-3">
              {b.linha_digitavel && <CopyLine label="Linha digitável" value={b.linha_digitavel} />}
              {b.pix_copia_cola && <CopyLine label="Pix copia e cola" value={b.pix_copia_cola} />}
              {!b.linha_digitavel && !b.pix_copia_cola && (
                <p className="text-xs text-zinc-500">Boleto registrado no Itaú (nosso número {b.nosso_numero}). A linha digitável não veio na resposta: consulte no internet banking.</p>
              )}
            </div>
          )}

          {isProvider && b.status === 'error' && b.error_message && (
            <p className="text-xs text-red-300 break-words">{b.error_message}</p>
          )}

          {isProvider && (b.status === 'issued' || b.status === 'error') && (
            <div className="flex flex-wrap gap-2">
              {b.status === 'issued' && (
                <Button variant="outline" disabled={!!busy} onClick={() => act(b, 'refresh')} className="h-10 rounded-xl border-zinc-700 text-xs font-semibold gap-1.5">
                  {busy === `refresh:${b.id}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Consultar pagamento
                </Button>
              )}
              {b.status === 'issued' && (
                <Button variant="outline" disabled={!!busy} onClick={() => act(b, 'paid')} className="h-10 rounded-xl border-zinc-700 text-xs font-semibold gap-1.5">
                  <Check className="h-3.5 w-3.5" /> Marcar como pago
                </Button>
              )}
              {b.status === 'error' && (
                <Button variant="outline" disabled={!!busy} onClick={openForm} className="h-10 rounded-xl border-zinc-700 text-xs font-semibold gap-1.5">
                  <RefreshCw className="h-3.5 w-3.5" /> Tentar de novo
                </Button>
              )}
              <Button variant="ghost" disabled={!!busy} onClick={() => act(b, 'cancel')} className="h-10 rounded-xl text-zinc-400 hover:text-destructive text-xs font-semibold gap-1.5">
                {busy === `cancel:${b.id}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />} {b.status === 'error' ? 'Descartar' : 'Cancelar'}
              </Button>
            </div>
          )}
        </div>
      ))}

      {isProvider && visible.length === 0 && !formOpen && live && (
        <p className="text-sm text-zinc-500">Nenhum boleto gerado para este pedido.</p>
      )}

      {/* ── Gerar boleto ── */}
      {isProvider && formOpen && (
        <form onSubmit={e => { e.preventDefault(); issue(); }} className="rounded-xl border border-zinc-800 p-4 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-zinc-500">Valor (R$)</span>
              <input value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d.,]/g, ''))} inputMode="decimal"
                className="h-11 bg-zinc-950 border border-zinc-800 rounded-xl px-3 text-sm text-white focus:outline-none focus:border-primary/50" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-zinc-500">Vencimento</span>
              <input type="date" value={due} min={todayStr()} onChange={e => setDue(e.target.value)}
                className="h-11 bg-zinc-950 border border-zinc-800 rounded-xl px-3 text-sm text-white focus:outline-none focus:border-primary/50" />
            </label>
          </div>

          <div className="space-y-3">
            <p className="text-sm font-semibold text-white">Pagador</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {field('name', 'Nome ou razão social')}
              {field('document', 'CPF ou CNPJ', { inputMode: 'numeric' })}
              {field('street', 'Rua')}
              {field('number', 'Número')}
              {field('neighborhood', 'Bairro')}
              {field('city', 'Cidade')}
              {field('state', 'UF', { placeholder: 'SP' })}
              {field('zip', 'CEP', { inputMode: 'numeric' })}
            </div>
            <p className="text-xs text-zinc-500">O Itaú exige CPF/CNPJ e endereço completo do pagador. Confira antes de gerar.</p>
          </div>

          <div className="flex flex-col-reverse sm:flex-row gap-2 sm:justify-end">
            <Button type="button" variant="ghost" onClick={() => setFormOpen(false)} className="h-11 rounded-xl text-sm">Voltar</Button>
            <Button type="submit" disabled={!formValid || busy === 'issue'} className="h-11 rounded-xl font-semibold gap-2">
              {busy === 'issue' ? <><Loader2 className="h-4 w-4 animate-spin" /> Gerando no Itaú…</> : <><Receipt className="h-4 w-4" /> Gerar boleto de {parsedAmount > 0 ? brl(parsedAmount) : 'R$ —'}</>}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
