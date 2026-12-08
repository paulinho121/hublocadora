import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { format, parseISO, differenceInCalendarDays } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import {
  Boxes, Camera, CheckCircle2, ChevronDown, Inbox, MessageCircle, StickyNote, X, ClipboardCheck, ClipboardList, KeyRound, Loader2, LogOut, PackageCheck,
  PackageOpen, RefreshCw, RotateCcw, Search, Store, Truck, Volume2, VolumeX,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import CineHubLogo from '@/components/ui/cinehub-logo';
import { EmptyState } from '@/components/ui/empty-state';
import { confirmAction } from '@/components/ui/confirm-dialog';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { useAuth } from '@/contexts/AuthContext';
import { useTenant } from '@/contexts/TenantContext';
import { friendlyError } from '@/lib/errors';
import { ExpeditionAction, ExpeditionItem, orderCode, runExpeditionAction, useExpeditionOrders } from '@/lib/expedition';
import { playSound, setSoundsEnabled, soundsEnabled } from '@/lib/sounds';
import { todayStr } from '@/lib/schedule';
import { supabase } from '@/lib/supabase';
import { OrderChatSheet } from '@/components/dashboard/OrderChatLauncher';
import { ContractPanel } from '@/components/contracts/ContractPanel';
import { ExpeditionStock } from '@/components/expedition/ExpeditionStock';
import { OrderPhotoGallery, StagePhotos, useOrderPhotos } from '@/components/dashboard/OrderPhotos';

/**
 * Painel da EXPEDIÇÃO: o funcionário da locadora recebe o pedido (aprova ou
 * recusa, responde alterações), separa, anota o nº de série, contra-assina o
 * contrato, envia/entrega com o código do cliente e recebe as devoluções.
 * Sem valores (só o contrato, que mostra o que está sendo assinado).
 */

const STAGES = ['pending', 'picking', 'ready', 'shipped', 'delivered', 'confirmed'] as const;
type Stage = typeof STAGES[number];
const RETURN_ORDER = ['returned', 'collecting', 'in_transit', 'requested', 'not_started', 'cancelled', 'completed'];

type Bucket = 'novos' | 'separar' | 'enviar' | 'devolucoes' | 'concluidos';

interface OrderGroup {
  key: string;
  items: ExpeditionItem[];
  /** Itens que ainda andam (aprovados ou com o cliente) */
  live: ExpeditionItem[];
  stage: Stage | null;
  reverse: string;
  bucket: Bucket;
  lead: ExpeditionItem;
  /** Itens novos esperando aprovação */
  pending: ExpeditionItem[];
  /** Itens que o cliente pediu para tirar */
  removals: ExpeditionItem[];
  /** Troca de retirada ↔ entrega pedida pelo cliente */
  deliveryChange: ExpeditionItem['delivery_change'];
}

const dDate = (s?: string | null) => (s ? format(parseISO(s), "dd/MM (EEE)", { locale: ptBR }) : '—');

function buildGroups(items: ExpeditionItem[]): OrderGroup[] {
  const map = new Map<string, ExpeditionItem[]>();
  for (const i of items) {
    if (!map.has(i.group_key)) map.set(i.group_key, []);
    map.get(i.group_key)!.push(i);
  }
  return [...map.entries()].map(([key, list]) => {
    const live = list.filter(i => i.status === 'approved' || i.status === 'active');
    let stage: Stage | null = null;
    if (live.length) {
      let min = STAGES.length - 1;
      for (const i of live) {
        const idx = STAGES.indexOf((i.delivery?.status || 'pending') as Stage);
        min = Math.min(min, idx < 0 ? 0 : idx);
      }
      stage = STAGES[min];
    }
    // Devolução: a etapa mais "urgente" entre os itens com o cliente
    const active = live.filter(i => i.status === 'active');
    const reverse = active
      .map(i => i.delivery?.reverse_logistics_status || 'not_started')
      .sort((a, b) => RETURN_ORDER.indexOf(a) - RETURN_ORDER.indexOf(b))[0] || 'not_started';

    // Algo para responder (pedido novo, item acrescentado ou alteração) vem antes de tudo
    const pending = list.filter(i => i.status === 'pending');
    const removals = live.filter(i => !!i.removal_requested_at);
    const deliveryChange = list.find(i => i.delivery_change)?.delivery_change || null;

    let bucket: Bucket;
    if (pending.length || removals.length || deliveryChange) bucket = 'novos';
    else if (!stage) bucket = 'concluidos';
    else if (stage === 'pending' || stage === 'picking') bucket = 'separar';
    else if (stage === 'ready' || stage === 'shipped' || stage === 'delivered') bucket = 'enviar';
    else bucket = 'devolucoes';

    const lead = [...list].sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
    return { key, items: list, live, stage, reverse, bucket, lead, pending, removals, deliveryChange };
  });
}

/** Data que importa em cada aba: saída (novos/separar/enviar) ou devolução */
const keyDate = (g: OrderGroup) => (g.bucket === 'devolucoes' || g.bucket === 'concluidos' ? g.lead.end_date : g.lead.start_date);
const URGENT_RETURN = ['returned', 'collecting', 'in_transit', 'requested'];

/** Seção da lista: "Agir agora", "Atrasados", "Hoje", "Amanhã", dia da semana ou "Mais adiante" */
function sectionOf(g: OrderGroup, today: string): { id: string; label: string; tone?: string } {
  if (g.bucket === 'concluidos') return { id: 'all', label: '' };
  if (g.bucket === 'devolucoes' && URGENT_RETURN.includes(g.reverse)) return { id: '0-now', label: 'Agir agora', tone: 'text-amber-300' };
  const diff = differenceInCalendarDays(parseISO(keyDate(g)), parseISO(today));
  if (diff < 0) return { id: '1-late', label: 'Atrasados', tone: 'text-red-400' };
  if (diff === 0) return { id: '2-today', label: 'Hoje', tone: 'text-white' };
  if (diff === 1) return { id: '3-tomorrow', label: 'Amanhã' };
  if (diff < 7) return { id: `4-${keyDate(g)}`, label: format(parseISO(keyDate(g)), "EEEE, dd/MM", { locale: ptBR }) };
  return { id: '9-later', label: 'Mais adiante' };
}

const TABS: { id: Bucket; label: string; short?: string; icon: typeof ClipboardList; empty: string }[] = [
  { id: 'novos', label: 'Novos', icon: Inbox, empty: 'Nenhum pedido ou alteração para responder.' },
  { id: 'separar', label: 'Separar', icon: ClipboardList, empty: 'Nenhum pedido para separar agora.' },
  { id: 'enviar', label: 'Enviar', icon: Truck, empty: 'Nenhum pedido esperando envio ou retirada.' },
  { id: 'devolucoes', label: 'Devoluções', short: 'Retornos', icon: RotateCcw, empty: 'Nenhum equipamento com cliente.' },
  { id: 'concluidos', label: 'Concluídos', short: 'Feitos', icon: CheckCircle2, empty: 'Nada encerrado nos últimos 7 dias.' },
];

export default function Expedition() {
  const { expedition } = useTenant();
  const { signOut } = useAuth();
  const { data = [], isLoading, isFetching, refetch, error } = useExpeditionOrders(!!expedition);
  // Pedidos (fluxo do dia) ou Estoque (cadastro dos equipamentos)
  const [view, setView] = useState<'pedidos' | 'estoque'>('pedidos');
  const [tab, setTab] = useState<Bucket>('novos');
  const [query, setQuery] = useState('');
  // Lista compacta: um pedido aberto por vez
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [sounds, setSounds] = useState(soundsEnabled());

  const groups = useMemo(() => buildGroups(data), [data]);

  // Pedidos com mensagem nova do cliente (o tempo real também atualiza esta lista)
  const companyId = expedition?.company_id;
  const { data: unread = new Set<string>() } = useQuery({
    queryKey: ['order-messages-unread', 'expedition', companyId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('order_messages')
        .select('group_key')
        .eq('company_id', companyId!)
        .eq('sender_role', 'renter')
        .is('read_at', null);
      if (error) return new Set<string>();
      return new Set((data || []).map((m: any) => m.group_key as string));
    },
    enabled: !!companyId,
    refetchInterval: 15_000,
  });
  const counts = useMemo(() => {
    const c: Record<Bucket, number> = { novos: 0, separar: 0, enviar: 0, devolucoes: 0, concluidos: 0 };
    for (const g of groups) c[g.bucket]++;
    return c;
  }, [groups]);

  const today = todayStr();
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return groups
      .filter(g => g.bucket === tab)
      .filter(g => !q || [
        orderCode(g.key), g.lead.client_os_number, g.lead.renter_name, g.lead.project_name,
        ...g.items.map(i => i.equipment?.name), ...g.items.map(i => i.delivery?.serial_number),
      ].some(v => v && String(v).toLowerCase().includes(q)))
      .sort((a, b) => {
        if (tab === 'devolucoes') {
          // Quem precisa de ação primeiro (recebido, coleta, pedido), depois quem devolve antes
          const ua = URGENT_RETURN.includes(a.reverse) ? 0 : 1;
          const ub = URGENT_RETURN.includes(b.reverse) ? 0 : 1;
          if (ua !== ub) return ua - ub;
          return a.lead.end_date.localeCompare(b.lead.end_date);
        }
        if (tab === 'concluidos') return b.lead.end_date.localeCompare(a.lead.end_date);
        return a.lead.start_date.localeCompare(b.lead.start_date);
      });
  }, [groups, tab, query]);

  // Som quando chega pedido novo, item acrescentado ou alteração (a lista atualiza a cada 15s)
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (isLoading) return;
    const now = new Set(groups.filter(g => g.bucket === 'novos').map(g => g.key));
    if (seen.current && [...now].some(k => !seen.current!.has(k))) {
      playSound('order');
      toast.info('Pedido novo para responder.');
    }
    seen.current = now;
  }, [groups, isLoading]);

  const toggleSounds = () => {
    const next = !sounds;
    setSoundsEnabled(next);
    setSounds(next);
  };

  return (
    <div className="min-h-screen bg-background">
      {/* Topo */}
      <header className="sticky top-0 z-40 bg-background/95 backdrop-blur border-b border-zinc-800/60" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="max-w-5xl mx-auto px-4 h-16 flex items-center gap-3">
          <CineHubLogo className="text-xl shrink-0" />
          <div className="min-w-0 flex-1 border-l border-zinc-800 pl-3">
            <p className="text-sm font-bold text-white leading-tight">Expedição</p>
            <p className="text-xs text-zinc-500 truncate leading-tight">{expedition?.company_name}</p>
          </div>
          <button onClick={toggleSounds} aria-label={sounds ? 'Desligar sons' : 'Ligar sons'} title={sounds ? 'Sons ligados' : 'Sons desligados'}
            className="h-10 w-10 rounded-xl flex items-center justify-center text-zinc-400 hover:text-white hover:bg-zinc-900">
            {sounds ? <Volume2 className="h-5 w-5" /> : <VolumeX className="h-5 w-5" />}
          </button>
          <ThemeToggle />
          <button onClick={() => signOut()} aria-label="Sair" title="Sair"
            className="h-10 px-3 rounded-xl flex items-center gap-2 text-sm font-semibold text-zinc-400 hover:text-white hover:bg-zinc-900">
            <LogOut className="h-4 w-4" /> <span className="hidden sm:inline">Sair</span>
          </button>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 py-5 space-y-4 pb-[calc(env(safe-area-inset-bottom)+24px)]">
        <div>
          <h1 className="text-2xl font-bold text-white">Olá{expedition?.full_name ? `, ${expedition.full_name.split(' ')[0]}` : ''}</h1>
          <p className="text-sm text-zinc-500">
            {view === 'pedidos'
              ? 'Receba os pedidos, separe, assine o contrato, envie e receba de volta. A tela atualiza sozinha.'
              : 'Cadastre os equipamentos da locadora e ajuste a quantidade em estoque.'}
          </p>
        </div>

        {/* Pedidos | Estoque */}
        <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-zinc-900/60 border border-zinc-800" role="tablist" aria-label="Seção">
          {([
            { id: 'pedidos', label: 'Pedidos', icon: ClipboardList, badge: counts.novos },
            { id: 'estoque', label: 'Estoque', icon: Boxes, badge: 0 },
          ] as const).map(v => {
            const Icon = v.icon;
            const active = view === v.id;
            return (
              <button key={v.id} role="tab" aria-selected={active} onClick={() => setView(v.id)}
                className={`h-11 rounded-xl flex items-center justify-center gap-2 text-sm font-semibold transition-colors ${
                  active ? 'bg-primary text-white [--color-white:#fff]' : 'text-zinc-400 hover:text-white'
                }`}>
                <Icon className="h-4 w-4" /> {v.label}
                {v.badge > 0 && !active && <span className="h-2 w-2 rounded-full bg-amber-400" aria-label="pedido novo" />}
              </button>
            );
          })}
        </div>

        {view === 'estoque' && companyId && <ExpeditionStock companyId={companyId} />}

        {view === 'pedidos' && <>

        {/* Abas com contagem */}
        <nav className="grid grid-cols-5 gap-1.5 sm:gap-2" aria-label="Etapas da expedição">
          {TABS.map(t => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button key={t.id} onClick={() => setTab(t.id)} aria-pressed={active}
                className={`relative rounded-2xl border px-1 py-3 flex flex-col items-center gap-1 transition-colors ${
                  active ? 'bg-primary border-primary text-white [--color-white:#fff]' : 'bg-zinc-900/40 border-zinc-800 text-zinc-300 hover:border-zinc-700'
                }`}>
                <Icon className="h-5 w-5" />
                <span className="text-[11px] sm:text-xs font-semibold truncate max-w-full">
                  {t.short ? <><span className="sm:hidden">{t.short}</span><span className="hidden sm:inline">{t.label}</span></> : t.label}
                </span>
                {t.id === 'novos' && counts.novos > 0 && !active && (
                  <span className="absolute top-1.5 right-1.5 h-2.5 w-2.5 rounded-full bg-amber-400 animate-pulse" aria-hidden />
                )}
                <span className={`text-lg font-bold leading-none ${active ? 'text-white' : counts[t.id] ? 'text-white' : 'text-zinc-600'}`}>{counts[t.id]}</span>
              </button>
            );
          })}
        </nav>

        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
            <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Buscar pedido, OS, cliente, equipamento ou nº de série"
              aria-label="Buscar"
              className="w-full h-11 bg-zinc-900/40 border border-zinc-800 rounded-xl pl-9 pr-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50" />
          </div>
          <Button variant="outline" onClick={() => refetch()} disabled={isFetching} aria-label="Atualizar" className="h-11 w-11 p-0 rounded-xl border-zinc-800">
            <RefreshCw className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} />
          </Button>
        </div>

        {isLoading ? (
          <div className="py-20 flex justify-center"><Loader2 className="h-7 w-7 animate-spin text-primary" /></div>
        ) : error ? (
          <EmptyState icon={PackageOpen} title="Não foi possível carregar os pedidos" description={friendlyError(error)} action={{ label: 'Tentar de novo', onClick: () => refetch() }} />
        ) : visible.length === 0 ? (
          <EmptyState icon={TABS.find(t => t.id === tab)!.icon} title={query ? 'Nada encontrado' : TABS.find(t => t.id === tab)!.empty}
            description={query ? 'Tente outro termo de busca.' : 'Quando houver algo aqui, a lista atualiza sozinha.'} />
        ) : (
          <div className="space-y-5">
            {(() => {
              // Agrupa por seção mantendo a ordem da lista
              const sections: { id: string; label: string; tone?: string; groups: OrderGroup[] }[] = [];
              for (const g of visible) {
                const sec = sectionOf(g, today);
                const last = sections[sections.length - 1];
                if (last && last.id === sec.id) last.groups.push(g);
                else sections.push({ ...sec, groups: [g] });
              }
              return sections.map(sec => (
                <section key={sec.id} className="space-y-2" aria-label={sec.label || undefined}>
                  {sec.label && (
                    <h2 className={`text-xs font-bold uppercase tracking-wide px-1 flex items-center gap-2 ${sec.tone || 'text-zinc-500'}`}>
                      {sec.label}<span className="text-zinc-600 font-semibold">{sec.groups.length}</span>
                    </h2>
                  )}
                  <div className="rounded-2xl border border-zinc-800 bg-zinc-900/30 divide-y divide-zinc-800/80 overflow-hidden">
                    {sec.groups.map(g => (
                      <ExpeditionOrderCard key={g.key} group={g} today={today} unread={unread.has(g.key)}
                        expanded={openKey === g.key || visible.length === 1}
                        onToggle={() => setOpenKey(k => (k === g.key ? null : g.key))} />
                    ))}
                  </div>
                </section>
              ));
            })()}
          </div>
        )}
        </>}
      </main>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

function ExpeditionOrderCard({ group, today, unread, expanded, onToggle }: {
  group: OrderGroup; today: string; unread: boolean; expanded: boolean; onToggle: () => void;
}) {
  const queryClient = useQueryClient();
  const { lead, live, stage, reverse, bucket, pending, removals, deliveryChange } = group;
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState('');
  const [serials, setSerials] = useState<Record<string, string>>({});
  // Itens marcados como "sem nº de série" (por entrega)
  const [noSerial, setNoSerial] = useState<Record<string, boolean>>({});
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [chatOpen, setChatOpen] = useState(false);
  // Fotos de prova: saída (antes de despachar/entregar) e retorno (antes de encerrar)
  const { data: photos = [] } = useOrderPhotos(expanded ? group.key : '', lead.company_id);
  const dispatchPhotos = photos.filter(p => p.stage === 'dispatch').length;
  const returnPhotos = photos.filter(p => p.stage === 'return_received').length;

  const delivery = lead.delivery_method === 'delivery';
  const contractOk = live.every(i => !i.contract_required || i.contract_signed);
  const shown = bucket === 'concluidos' ? group.items : bucket === 'novos' ? [...live, ...pending] : live;
  const daysToReturn = differenceInCalendarDays(parseISO(lead.end_date), parseISO(today));
  // O app grava "Projeto: <nome>" nas observações: não repete o que já aparece no topo
  const cleanNotes = (lead.notes || '')
    .split('\n')
    .filter(l => !/^\s*projeto\s*:/i.test(l))
    .join('\n')
    .trim();

  const run = async (action: ExpeditionAction, success: string, opts?: { serials?: Record<string, { serial: string; none: boolean }>; token?: string; bookingId?: string }) => {
    setBusy(true);
    try {
      await runExpeditionAction(group.key, action, opts);
      toast.success(success);
      playSound(action === 'return_complete' || action === 'confirm_code' ? 'success' : 'status');
      setChecked({});
      setToken('');
    } catch (e) {
      toast.error(friendlyError(e, 'Não foi possível concluir. Atualize a tela e tente de novo.'));
    } finally {
      setBusy(false);
      queryClient.invalidateQueries({ queryKey: ['expedition-orders'] });
    }
  };

  const allChecked = shown.length > 0 && shown.every(i => checked[i.id]);
  // Separação: cada item precisa do nº de série ou da marcação "sem nº de série"
  const serialOf = (i: ExpeditionItem) => (i.delivery ? (serials[i.delivery.id] ?? i.delivery.serial_number ?? '').trim() : '');
  const noSerialOf = (i: ExpeditionItem) => (i.delivery ? (noSerial[i.delivery.id] ?? !!i.delivery.no_serial) : false);
  const missingSerial = shown.filter(i => i.delivery && !serialOf(i) && !noSerialOf(i)).length;
  const toggle = (id: string) => setChecked(prev => ({ ...prev, [id]: !prev[id] }));

  // ── Situação, em uma linha ──
  const status = (() => {
    if (bucket === 'concluidos') return { text: 'Locação encerrada', tone: 'text-emerald-400' };
    if (bucket === 'novos') {
      if (pending.length) return { text: live.length ? 'Itens acrescentados: aprovar' : 'Pedido novo: aprovar ou recusar', tone: 'text-amber-300' };
      if (removals.length) return { text: 'Cliente pediu para tirar item', tone: 'text-amber-300' };
      return { text: 'Cliente pediu troca de modalidade', tone: 'text-amber-300' };
    }
    switch (stage) {
      case 'pending': return { text: 'Novo: separar', tone: 'text-amber-300' };
      case 'picking': return { text: 'Em separação', tone: 'text-sky-300' };
      case 'ready': return contractOk
        ? { text: delivery ? 'Pronto para despachar' : 'Pronto para retirada', tone: 'text-emerald-400' }
        : { text: 'Aguardando contrato assinado', tone: 'text-amber-300' };
      case 'shipped': return { text: 'A caminho do cliente', tone: 'text-sky-300' };
      case 'delivered': return { text: 'Entregue: aguardando o cliente confirmar', tone: 'text-zinc-400' };
      default:
        if (reverse === 'returned') return { text: 'Recebido: conferir e encerrar', tone: 'text-amber-300' };
        if (reverse === 'collecting' || reverse === 'in_transit') return { text: 'Coleta em andamento', tone: 'text-sky-300' };
        if (reverse === 'requested') return { text: 'Cliente pediu a devolução', tone: 'text-amber-300' };
        if (daysToReturn < 0) return { text: `Devolução atrasada ${-daysToReturn} ${-daysToReturn === 1 ? 'dia' : 'dias'}`, tone: 'text-red-400' };
        if (daysToReturn === 0) return { text: 'Devolve hoje', tone: 'text-amber-300' };
        return { text: `Com o cliente · devolve em ${daysToReturn} ${daysToReturn === 1 ? 'dia' : 'dias'}`, tone: 'text-zinc-400' };
    }
  })();

  const pickupReturn = live.some(i => i.delivery?.return_method === 'pickup');
  const returnAddress = live.find(i => i.delivery?.reverse_logistics_address)?.delivery?.reverse_logistics_address;

  const tokenBox = (label: string) => (
    <div className="space-y-2">
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
          <input value={token} onChange={e => setToken(e.target.value.replace(/\D/g, '').slice(0, 4))}
            inputMode="numeric" placeholder="Código do cliente" aria-label="Código de 4 dígitos do cliente"
            className="w-full h-12 bg-zinc-950 border border-zinc-800 rounded-xl pl-9 pr-3 text-lg font-bold tracking-[0.3em] text-white placeholder:text-sm placeholder:font-normal placeholder:tracking-normal placeholder:text-zinc-500 focus:outline-none focus:border-primary/50" />
        </div>
        <Button disabled={busy || token.length < 4 || !contractOk || dispatchPhotos === 0} onClick={() => run('confirm_code', delivery ? 'Entrega confirmada.' : 'Retirada confirmada.', { token })}
          className="h-12 rounded-xl font-semibold px-6 bg-emerald-600 hover:bg-emerald-500 gap-2">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><CheckCircle2 className="h-4 w-4" /> {label}</>}
        </Button>
      </div>
      <p className="text-xs text-zinc-500">
        {dispatchPhotos === 0 ? 'Tire a foto da saída acima antes de confirmar. ' : ''}Peça ao cliente o código de 4 dígitos que aparece no pedido dele.
      </p>
    </div>
  );

  return (
    <article className={expanded ? 'bg-zinc-900/60' : ''}>
      {/* Linha compacta: toque para abrir o pedido */}
      <button onClick={onToggle} aria-expanded={expanded}
        className="w-full text-left px-3 sm:px-4 py-3 flex items-center gap-3 hover:bg-zinc-900/60 transition-colors">
        <span className={`h-10 w-10 rounded-xl flex items-center justify-center shrink-0 ${delivery ? 'bg-primary/10 text-primary' : 'bg-zinc-800 text-zinc-300'}`}
          title={delivery ? 'Entrega' : 'Retirada'}>
          {delivery ? <Truck className="h-4 w-4" /> : <Store className="h-4 w-4" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-bold text-white shrink-0">{orderCode(group.key)}</span>
            {lead.client_os_number && <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded-md bg-zinc-800 text-zinc-300 shrink-0 hidden sm:inline">OS {lead.client_os_number}</span>}
            {unread && <span className="h-2 w-2 rounded-full bg-amber-400 shrink-0" aria-label="mensagem nova" />}
            <span className="text-sm text-zinc-300 truncate">{lead.renter_name}</span>
          </span>
          <span className={`block text-xs truncate ${status.tone}`}>
            {status.text}
            <span className="text-zinc-500"> · {shown.length} {shown.length === 1 ? 'item' : 'itens'}</span>
          </span>
        </span>
        <span className="text-right shrink-0">
          <span className="block text-xs font-semibold text-zinc-300">
            {bucket === 'devolucoes' || bucket === 'concluidos' ? 'Devolução' : delivery ? 'Entrega' : 'Retirada'}
          </span>
          <span className="block text-xs text-zinc-500">{format(parseISO(keyDate(group)), 'dd/MM', { locale: ptBR })}</span>
        </span>
        <ChevronDown className={`h-4 w-4 text-zinc-500 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>

      {expanded && <div className="border-t border-zinc-800/70">
      {chatOpen && (
        <OrderChatSheet
          title={`Chat · ${orderCode(group.key)}`}
          threads={[{ groupKey: group.key, companyId: lead.company_id, name: lead.renter_name, unread }]}
          onClose={() => setChatOpen(false)}
          readOnly={bucket === 'concluidos'}
        />
      )}
      {/* Cabeçalho do pedido */}
      <div className="p-4 space-y-2">
        {lead.client_os_number && (
          <p className="text-xs text-zinc-500 sm:hidden">OS do cliente: <span className="text-zinc-300 font-semibold">{lead.client_os_number}</span></p>
        )}
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-base font-semibold text-white leading-snug">{lead.renter_name}</p>
            {lead.project_name && <p className="text-xs text-zinc-500">{lead.project_name}</p>}
          </div>
          {/* Chat com o cliente: sai em nome da locadora, com o nome de quem escreveu */}
          <button onClick={() => setChatOpen(true)}
            aria-label={unread ? 'Abrir o chat com o cliente: mensagem nova' : 'Abrir o chat com o cliente'}
            className={`relative shrink-0 h-10 px-3 rounded-xl border flex items-center gap-1.5 text-xs font-semibold transition-colors ${
              unread ? 'border-amber-400/50 bg-amber-400/10 text-amber-200' : 'border-zinc-800 text-zinc-300 hover:border-zinc-700 hover:text-white'
            }`}>
            <MessageCircle className="h-4 w-4" />
            {unread ? 'Mensagem nova' : 'Chat'}
            {unread && (
              <span className="absolute -top-1 -right-1 flex h-3 w-3" aria-hidden>
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                <span className="relative inline-flex h-3 w-3 rounded-full bg-amber-400" />
              </span>
            )}
          </button>
        </div>
        <div className="flex flex-col gap-1 text-sm text-zinc-300">
          <p className="flex items-start gap-2">
            {delivery ? <Truck className="h-4 w-4 text-primary shrink-0 mt-0.5" /> : <Store className="h-4 w-4 text-primary shrink-0 mt-0.5" />}
            <span>
              {delivery ? <>Entrega · {lead.delivery_address || 'endereço a confirmar'}</> : 'Retirada na locadora'}
              {delivery && lead.delivery_contact && <span className="text-zinc-500"> · recebe: {lead.delivery_contact}</span>}
            </span>
          </p>
          <p className="text-xs text-zinc-500">
            {delivery ? 'Entrega' : 'Retirada'} {dDate(lead.start_date)} · Devolução {dDate(lead.end_date)}
          </p>
          {cleanNotes && (
            <p className="flex items-start gap-2 text-xs text-zinc-400 mt-1">
              <StickyNote className="h-3.5 w-3.5 shrink-0 mt-0.5 text-zinc-500" />
              <span><span className="text-zinc-500">Observação do cliente:</span> {cleanNotes}</span>
            </p>
          )}
        </div>
      </div>

      {/* Itens */}
      <ul className="border-t border-zinc-800/70 divide-y divide-zinc-800/70">
        {shown.map(i => {
          const d = i.delivery;
          const picking = stage === 'picking' && bucket === 'separar';
          const checking = bucket === 'devolucoes' && reverse === 'returned';
          return (
            <li key={i.id} className="px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3">
              <div className="flex items-center gap-3 flex-1 min-w-0">
                {(picking || checking) && (
                  <input type="checkbox" checked={!!checked[i.id]} onChange={() => toggle(i.id)}
                    aria-label={`${checking ? 'Conferido' : 'Separado'}: ${i.equipment?.name}`}
                    className="h-6 w-6 shrink-0 accent-emerald-500 rounded" />
                )}
                <div className="w-12 h-12 rounded-xl bg-zinc-900 overflow-hidden shrink-0 flex items-center justify-center">
                  {i.equipment?.image
                    ? <img src={i.equipment.image} alt="" className="w-full h-full object-contain p-1" />
                    : <Camera className="h-5 w-5 text-zinc-500" />}
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-white leading-snug line-clamp-2">{i.equipment?.name}</p>
                  <p className="text-xs text-zinc-500">
                    {i.quantity || 1} un.{d?.serial_number ? ` · NS ${d.serial_number}` : d?.no_serial ? ' · sem nº de série' : ''}
                    {i.status === 'approved' && bucket === 'devolucoes' ? ' · item novo, ainda não saiu' : ''}
                  </p>
                  {bucket === 'novos' && i.status === 'pending' && (
                    <span className="inline-block mt-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-amber-400/15 text-amber-200">{live.length ? 'Acrescentado' : 'Novo'}</span>
                  )}
                  {bucket === 'novos' && i.removal_requested_at && (
                    <span className="inline-block mt-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-red-500/15 text-red-300">Cliente pediu para tirar</span>
                  )}
                </div>
              </div>
              {/* Responder item a item (quando há mais de um para responder) */}
              {bucket === 'novos' && i.status === 'pending' && pending.length > 1 && (
                <div className="flex gap-2 sm:shrink-0">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => run('approve', `${i.equipment?.name} aprovado.`, { bookingId: i.id })}
                    className="h-10 rounded-xl border-zinc-700 text-xs font-semibold gap-1.5 flex-1 sm:flex-none">
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /> Aprovar
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy}
                    onClick={async () => {
                      if (await confirmAction({ title: `Recusar ${i.equipment?.name}?`, description: 'O cliente é avisado e o item sai do pedido.', confirmLabel: 'Recusar', destructive: true })) {
                        run('reject', 'Item recusado.', { bookingId: i.id });
                      }
                    }}
                    className="h-10 rounded-xl text-zinc-400 hover:text-destructive text-xs font-semibold gap-1.5 flex-1 sm:flex-none">
                    <X className="h-3.5 w-3.5" /> Recusar
                  </Button>
                </div>
              )}
              {bucket === 'novos' && i.removal_requested_at && (
                <div className="flex gap-2 sm:shrink-0">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => run('removal_approve', 'Item removido do pedido.', { bookingId: i.id })}
                    className="h-10 rounded-xl border-zinc-700 text-xs font-semibold flex-1 sm:flex-none">
                    Aceitar remoção
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => run('removal_reject', 'Item mantido no pedido.', { bookingId: i.id })}
                    className="h-10 rounded-xl text-zinc-400 text-xs font-semibold flex-1 sm:flex-none">
                    Manter
                  </Button>
                </div>
              )}
              {picking && d?.id && (
                <div className="flex flex-col gap-1.5 sm:w-64 sm:shrink-0">
                  <input value={noSerialOf(i) ? '' : (serials[d.id] ?? d.serial_number ?? '')}
                    onChange={e => setSerials(prev => ({ ...prev, [d.id]: e.target.value }))}
                    disabled={noSerialOf(i)}
                    placeholder={noSerialOf(i) ? 'Sem nº de série' : (i.quantity || 1) > 1 ? 'Nº de série (separe por vírgula)' : 'Nº de série'}
                    aria-label={`Número de série: ${i.equipment?.name}`}
                    className="h-11 bg-zinc-950 border border-zinc-800 rounded-xl px-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50 disabled:opacity-50" />
                  <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer select-none">
                    <input type="checkbox" checked={noSerialOf(i)} onChange={e => setNoSerial(prev => ({ ...prev, [d.id]: e.target.checked }))}
                      className="h-4 w-4 accent-zinc-400" />
                    Não tem nº de série
                  </label>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {/* Responder: pedido novo, itens acrescentados, troca de modalidade */}
      {bucket === 'novos' && (pending.length > 0 || deliveryChange) && (
        <div className="border-t border-zinc-800/70 p-4 space-y-3 bg-zinc-950/30">
          {deliveryChange && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-2">
              <p className="text-sm text-amber-100">
                O cliente quer mudar para <strong>{deliveryChange.method === 'delivery' ? 'entrega no local' : 'retirada na locadora'}</strong>
                {deliveryChange.method === 'delivery' && deliveryChange.address ? <> · {deliveryChange.address}</> : null}
                {deliveryChange.method === 'delivery' && deliveryChange.contact ? <span className="text-amber-200/70"> · recebe: {deliveryChange.contact}</span> : null}.
              </p>
              <p className="text-xs text-amber-200/70">Se aceitar, o contrato é refeito e as duas partes assinam de novo.</p>
              <div className="flex flex-col sm:flex-row gap-2">
                <Button disabled={busy} onClick={() => run('delivery_change_approve', 'Modalidade alterada.')} className="h-11 rounded-xl text-xs font-semibold">
                  Aceitar troca
                </Button>
                <Button disabled={busy} variant="ghost" onClick={() => run('delivery_change_reject', 'Modalidade mantida.')} className="h-11 rounded-xl text-zinc-400 text-xs font-semibold">
                  Manter como está
                </Button>
              </div>
            </div>
          )}

          {pending.length > 0 && (
            <div className="flex flex-col sm:flex-row gap-2">
              <Button disabled={busy} onClick={() => run('approve', pending.length > 1 ? 'Itens aprovados. Já pode separar.' : 'Aprovado. Já pode separar.')}
                className="h-12 rounded-xl font-semibold gap-2 bg-emerald-600 hover:bg-emerald-500">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><CheckCircle2 className="h-4 w-4" /> {pending.length > 1 ? `Aprovar ${pending.length} itens` : 'Aprovar pedido'}</>}
              </Button>
              <Button disabled={busy} variant="ghost"
                onClick={async () => {
                  if (await confirmAction({
                    title: pending.length > 1 ? `Recusar os ${pending.length} itens?` : 'Recusar o pedido?',
                    description: 'O cliente é avisado. Se for falta de equipamento, avise pelo chat antes.',
                    confirmLabel: 'Recusar',
                    destructive: true,
                  })) run('reject', 'Recusado. O cliente foi avisado.');
                }}
                className="h-12 rounded-xl text-zinc-400 hover:text-destructive font-semibold">
                {pending.length > 1 ? 'Recusar todos' : 'Recusar'}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Ação da etapa */}
      {bucket !== 'concluidos' && bucket !== 'novos' && (
        <div className="border-t border-zinc-800/70 p-4 space-y-3 bg-zinc-950/30">
          {stage === 'pending' && (
            <Button disabled={busy} onClick={() => run('start_picking', 'Separação iniciada.')} className="w-full sm:w-auto h-12 rounded-xl font-semibold gap-2">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><ClipboardCheck className="h-4 w-4" /> Iniciar separação</>}
            </Button>
          )}

          {stage === 'picking' && (
            <>
              {(!allChecked || missingSerial > 0) && (
                <p className="text-xs text-zinc-500">
                  Marque cada item conforme separa e informe o nº de série (ou marque "Não tem nº de série"). Ele sai no contrato.
                  {missingSerial > 0 && <span className="text-amber-300"> Falta em {missingSerial} {missingSerial === 1 ? 'item' : 'itens'}.</span>}
                </p>
              )}
              <Button disabled={busy || !allChecked || missingSerial > 0}
                onClick={() => {
                  const payload = Object.fromEntries(shown.filter(i => i.delivery).map(i => [
                    i.delivery!.id,
                    { serial: noSerialOf(i) ? '' : serialOf(i), none: noSerialOf(i) },
                  ]));
                  run('finish_picking', 'Separação concluída. O contrato foi para assinatura.', { serials: payload });
                }}
                className="w-full sm:w-auto h-12 rounded-xl font-semibold gap-2 bg-emerald-600 hover:bg-emerald-500">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><PackageCheck className="h-4 w-4" /> Concluir separação</>}
              </Button>
            </>
          )}

          {/* Contrato: o cliente assina e a expedição contra-assina pela locadora (ou registra a via de papel) */}
          {stage === 'ready' && <ContractPanel bookings={group.items} role="provider" />}

          {/* Foto da saída: obrigatória para despachar ou entregar */}
          {((stage === 'ready' && contractOk) || stage === 'shipped') && (
            <StagePhotos groupKey={group.key} companyId={lead.company_id} stage="dispatch" required disabled={busy}
              title="Fotos da saída" hint="Fotografe os equipamentos (e o nº de série, se tiver) antes de sair. O cliente também vê." />
          )}

          {stage === 'ready' && contractOk && delivery && (
            <Button disabled={busy || dispatchPhotos === 0} onClick={() => run('ship', 'Pedido despachado.')} className="w-full sm:w-auto h-12 rounded-xl font-semibold gap-2">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><Truck className="h-4 w-4" /> Despachar pedido</>}
            </Button>
          )}

          {stage === 'ready' && contractOk && !delivery && tokenBox('Confirmar retirada')}
          {stage === 'shipped' && tokenBox('Confirmar entrega')}

          {stage === 'delivered' && (
            <p className="text-sm text-zinc-400">Entregue. Falta só o cliente confirmar o recebimento no app dele.</p>
          )}

          {/* ── Devoluções ── */}
          {stage === 'confirmed' && reverse === 'requested' && pickupReturn && (
            <div className="space-y-2">
              <p className="text-sm text-zinc-300">Coleta em: <span className="text-white">{returnAddress || lead.delivery_address || 'endereço do cliente'}</span></p>
              <div className="flex flex-col sm:flex-row gap-2">
                <Button disabled={busy} onClick={() => run('return_collect', 'Coleta iniciada.')} className="h-12 rounded-xl font-semibold gap-2">
                  <Truck className="h-4 w-4" /> Saí para coletar
                </Button>
                <Button disabled={busy} variant="outline" onClick={() => run('return_receive', 'Equipamento recebido. Agora confira.')} className="h-12 rounded-xl border-zinc-700 font-semibold">
                  Já recebi
                </Button>
              </div>
            </div>
          )}

          {stage === 'confirmed' && (reverse === 'collecting' || reverse === 'in_transit' || (reverse === 'requested' && !pickupReturn)) && (
            <Button disabled={busy} onClick={() => run('return_receive', 'Equipamento recebido. Agora confira.')} className="w-full sm:w-auto h-12 rounded-xl font-semibold gap-2">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><PackageCheck className="h-4 w-4" /> Recebi o equipamento</>}
            </Button>
          )}

          {stage === 'confirmed' && (reverse === 'not_started' || reverse === 'cancelled') && (
            <Button disabled={busy} variant="outline"
              onClick={async () => {
                const ok = await confirmAction({
                  title: 'Receber a devolução?',
                  description: 'O cliente ainda não pediu a devolução pelo app. Confirme só se o equipamento já está com vocês.',
                  confirmLabel: 'Sim, recebi',
                });
                if (ok) run('return_receive', 'Equipamento recebido. Agora confira.');
              }}
              className="w-full sm:w-auto h-12 rounded-xl border-zinc-700 font-semibold gap-2">
              <PackageCheck className="h-4 w-4" /> Cliente trouxe: receber devolução
            </Button>
          )}

          {stage === 'confirmed' && reverse === 'returned' && (
            <>
              <StagePhotos groupKey={group.key} companyId={lead.company_id} stage="return_received" required disabled={busy}
                title="Fotos do retorno" hint="Fotografe os equipamentos como voltaram. Compare com as fotos da saída abaixo." />
              <p className="text-xs text-zinc-500">
                {allChecked ? 'Tudo conferido.' : 'Confira cada item (e o nº de série) e marque.'}
                {returnPhotos === 0 ? ' Falta a foto do retorno.' : ''}
              </p>
              <Button disabled={busy || !allChecked || returnPhotos === 0} onClick={() => run('return_complete', 'Locação encerrada.')}
                className="w-full sm:w-auto h-12 rounded-xl font-semibold gap-2 bg-emerald-600 hover:bg-emerald-500">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><CheckCircle2 className="h-4 w-4" /> Conferido: encerrar locação</>}
              </Button>
            </>
          )}
        </div>
      )}

      {/* Fotos de todas as etapas: comparar o que saiu com o que chegou e voltou */}
      {photos.some(p => p.stage !== 'dispatch' || !(stage === 'ready' || stage === 'shipped')) && (
        <div className="border-t border-zinc-800/70 p-4">
          <OrderPhotoGallery groupKey={group.key} companyId={lead.company_id} />
        </div>
      )}
      </div>}
    </article>
  );
}
