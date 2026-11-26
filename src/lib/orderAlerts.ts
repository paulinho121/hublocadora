import { useEffect, useState } from 'react';

/**
 * "Pedido novo ainda não visto": depois de finalizar um pedido, o app destaca
 * onde ficam os pedidos (Pedidos na barra de baixo / Meu painel no topo) até a
 * pessoa abrir a lista. Guardado no aparelho.
 */

const KEY = 'cinehub-new-order';
const EVENT = 'cinehub-new-order-change';

function read() {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}

function write(on: boolean) {
  try {
    if (on) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch { /* sem armazenamento: só nesta tela */ }
  window.dispatchEvent(new Event(EVENT));
}

export const markNewOrder = () => write(true);
export const clearNewOrder = () => { if (read()) write(false); };

export function useNewOrderFlag() {
  const [on, setOn] = useState(read);
  useEffect(() => {
    const sync = () => setOn(read());
    window.addEventListener(EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return on;
}
