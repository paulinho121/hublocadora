import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { MapPin, Store, Truck, User, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useTenant } from '@/contexts/TenantContext';

/**
 * "Como você quer receber o pedido?": aparece ao adicionar o primeiro item do
 * pedido. A escolha vale para o pedido inteiro e pode ser mudada no carrinho.
 */

export type DeliveryChoice = { method: 'pickup' | 'delivery'; address: string; contact: string };

interface DeliveryMethodDialogProps {
  equipmentName: string;
  initial?: Partial<DeliveryChoice>;
  onConfirm: (choice: DeliveryChoice) => void;
  onCancel: () => void;
}

export function DeliveryMethodDialog({ equipmentName, initial, onConfirm, onCancel }: DeliveryMethodDialogProps) {
  const { company, profile } = useTenant();
  const [method, setMethod] = useState<'pickup' | 'delivery' | null>(initial?.method ?? null);
  // Sugestões: o endereço da empresa e o nome de quem está usando
  const companyAddress = company
    ? [
        company.address_street, company.address_number, company.address_neighborhood,
        company.address_city && company.address_state ? `${company.address_city} - ${company.address_state}` : company.address_city || company.address_state,
      ].filter(Boolean).join(', ')
    : '';
  const [address, setAddress] = useState(initial?.address || companyAddress);
  const [contact, setContact] = useState(initial?.contact || profile?.full_name || '');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const incomplete = !method || (method === 'delivery' && (!address.trim() || !contact.trim()));

  const option = (m: 'pickup' | 'delivery', title: string, text: string, Icon: typeof Store) => (
    <button
      type="button"
      onClick={() => setMethod(m)}
      aria-pressed={method === m}
      className={`w-full flex items-start gap-3 p-4 rounded-2xl border text-left transition-colors ${
        method === m ? 'border-primary bg-primary/10' : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700'
      }`}
    >
      <span className={`h-10 w-10 rounded-xl flex items-center justify-center shrink-0 ${method === m ? 'bg-primary text-white' : 'bg-zinc-800 text-zinc-300'}`}>
        <Icon className="h-5 w-5" />
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-bold text-white">{title}</span>
        <span className="block text-xs text-zinc-400 mt-0.5 leading-snug">{text}</span>
      </span>
    </button>
  );

  return createPortal(
    <div className="fixed inset-0 z-[210] flex items-end sm:items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="delivery-method-title">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onCancel} />
      <div className="relative w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-3xl p-6 shadow-2xl animate-in fade-in slide-in-from-bottom-4 duration-200"
        style={{ marginBottom: 'env(safe-area-inset-bottom)' }}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="delivery-method-title" className="text-xl font-bold text-white">Como você quer receber o pedido?</h2>
            <p className="text-sm text-zinc-400 mt-1">Antes de adicionar {equipmentName}. Vale para o pedido inteiro.</p>
          </div>
          <button onClick={onCancel} aria-label="Fechar" className="h-10 w-10 -mr-2 -mt-1 rounded-xl flex items-center justify-center text-zinc-500 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-5 space-y-2">
          {option('pickup', 'Retirada na locadora', 'Você busca o equipamento na locadora, de segunda a sexta.', Store)}
          {option('delivery', 'Entrega no local', 'A locadora leva até o endereço da gravação.', Truck)}
        </div>

        {method === 'delivery' && (
          <div className="mt-4 space-y-2">
            <div className="relative">
              <MapPin className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
              <input
                value={address}
                onChange={e => setAddress(e.target.value)}
                placeholder="Endereço de entrega"
                aria-label="Endereço de entrega"
                className="w-full h-12 bg-zinc-900 border border-zinc-800 rounded-xl pl-9 pr-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50"
              />
            </div>
            <div className="relative">
              <User className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
              <input
                value={contact}
                onChange={e => setContact(e.target.value)}
                placeholder="Quem vai receber"
                aria-label="Quem vai receber"
                className="w-full h-12 bg-zinc-900 border border-zinc-800 rounded-xl pl-9 pr-3 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-primary/50"
              />
            </div>
          </div>
        )}

        <Button
          disabled={incomplete}
          onClick={() => method && onConfirm({ method, address: address.trim(), contact: contact.trim() })}
          className="mt-6 w-full h-12 rounded-2xl font-semibold"
        >
          {!method ? 'Escolha uma opção' : method === 'delivery' && incomplete ? 'Preencha o endereço e quem recebe' : 'Adicionar ao pedido'}
        </Button>
        <p className="mt-3 text-xs text-zinc-500 text-center">Dá para mudar depois, no carrinho.</p>
      </div>
    </div>,
    document.body,
  );
}
