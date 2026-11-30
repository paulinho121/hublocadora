// Edge Function: boletos do pedido pela API de Cobrança do Itaú (V59)
//
// Ações (POST JSON, com o login da locadora no cabeçalho Authorization):
//   { action: "issue",   group_key, amount, due_date, payer, description? }
//   { action: "refresh", boleto_id }      → consulta no Itaú e marca "Pago"
//   { action: "cancel",  boleto_id }      → pede a baixa no Itaú e cancela aqui
//
// Segredos (Supabase → Edge Functions → Secrets). Nunca vão para o app:
//   ITAU_ENV               "sandbox" (padrão) ou "production"
//   ITAU_CLIENT_ID         client_id da credencial de Cobrança
//   ITAU_CLIENT_SECRET     client_secret
//   ITAU_ID_BENEFICIARIO   agência (4) + conta (7) + DAC (1), só números
//   ITAU_CARTEIRA          carteira de cobrança (padrão 109)
//   ITAU_CERT / ITAU_KEY   certificado e chave privada (PEM) — exigidos em produção
//   ITAU_PIX_KEY           opcional: chave Pix para emitir boleto com QR Code Pix
//   ITAU_TOKEN_URL, ITAU_BOLETOS_URL, ITAU_BOLETOS_PIX_URL, ITAU_CONSULTA_URL
//                          opcionais: trocam os endereços padrão (confira no portal do Itaú)

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const env = (k: string, d = "") => (Deno.env.get(k) ?? d).trim();
const ENV = env("ITAU_ENV", "sandbox") === "production" ? "production" : "sandbox";

const DEFAULTS = {
  production: {
    token: "https://sts.itau.com.br/api/oauth/token",
    boletos: "https://api.itau.com.br/cash_management/v2/boletos",
    boletosPix: "https://secure.api.itau/pix_recebimentos_conciliacoes/v2/boletos_pix",
    consulta: "https://secure.api.cloud.itau.com.br/boletoscash/v2/boletos",
  },
  sandbox: {
    token: "https://devportal.itau.com.br/api/jwt",
    boletos: "https://sandbox.devportal.itau.com.br/itau-ep9-gtw-cash-management-ext-v2/v2/boletos",
    boletosPix: "https://sandbox.devportal.itau.com.br/itau-ep9-gtw-pix-recebimentos-conciliacoes-v2-ext/v2/boletos_pix",
    consulta: "https://sandbox.devportal.itau.com.br/itau-ep9-gtw-cash-management-ext-v2/v2/boletos",
  },
}[ENV];

const URLS = {
  token: env("ITAU_TOKEN_URL", DEFAULTS.token),
  boletos: env("ITAU_BOLETOS_URL", DEFAULTS.boletos),
  boletosPix: env("ITAU_BOLETOS_PIX_URL", DEFAULTS.boletosPix),
  consulta: env("ITAU_CONSULTA_URL", DEFAULTS.consulta),
};

const CARTEIRA = env("ITAU_CARTEIRA", "109");
const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");
/** Valor no formato do Itaú: 17 dígitos, centavos sem vírgula (R$ 123,45 → 00000000000012345) */
const money17 = (v: number) => String(Math.round(v * 100)).padStart(17, "0");
const today = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10); // horário de Brasília

// ── Conexão com o Itaú (mTLS quando há certificado) ──────────────────────────
let httpClient: unknown = undefined;
function itauClient() {
  if (httpClient !== undefined) return httpClient;
  const cert = env("ITAU_CERT").replace(/\\n/g, "\n");
  const key = env("ITAU_KEY").replace(/\\n/g, "\n");
  if (!cert || !key) {
    if (ENV === "production") throw new Error("Falta o certificado do Itaú (ITAU_CERT e ITAU_KEY) nos segredos do Supabase.");
    httpClient = null;
    return httpClient;
  }
  // deno-lint-ignore no-explicit-any
  const D = Deno as any;
  if (typeof D.createHttpClient !== "function") throw new Error("Este servidor não aceita certificado digital (mTLS).");
  httpClient = D.createHttpClient({ cert, key, certChain: cert, privateKey: key });
  return httpClient;
}

async function itauFetch(url: string, init: RequestInit) {
  const client = itauClient();
  // deno-lint-ignore no-explicit-any
  return await fetch(url, client ? ({ ...init, client } as any) : init);
}

let cachedToken: { value: string; exp: number } | null = null;
async function itauToken() {
  if (cachedToken && cachedToken.exp > Date.now() + 30_000) return cachedToken.value;
  const id = env("ITAU_CLIENT_ID");
  const secret = env("ITAU_CLIENT_SECRET");
  if (!id || !secret) throw new Error("Faltam as credenciais do Itaú (ITAU_CLIENT_ID e ITAU_CLIENT_SECRET) nos segredos do Supabase.");

  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret });
  const res = await itauFetch(URLS.token, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Itaú recusou o acesso (token ${res.status}): ${text.slice(0, 300)}`);
  const data = JSON.parse(text);
  cachedToken = { value: data.access_token, exp: Date.now() + (Number(data.expires_in) || 300) * 1000 };
  return cachedToken.value;
}

async function itauHeaders() {
  return {
    Authorization: `Bearer ${await itauToken()}`,
    "x-itau-apikey": env("ITAU_CLIENT_ID"),
    "x-itau-correlationID": crypto.randomUUID(),
    "x-itau-flowID": crypto.randomUUID(),
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/** Procura um campo em qualquer nível da resposta (o formato varia entre versões da API) */
function findKey(obj: unknown, keys: string[]): string | null {
  if (!obj || typeof obj !== "object") return null;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (keys.includes(k) && (typeof v === "string" || typeof v === "number") && String(v).length > 0) return String(v);
  }
  for (const v of Object.values(obj as Record<string, unknown>)) {
    const found = findKey(v, keys);
    if (found) return found;
  }
  return null;
}

// ── Servidor ─────────────────────────────────────────────────────────────────
serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);

  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
  const authHeader = req.headers.get("Authorization") ?? "";
  const asUser = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), {
    global: { headers: { Authorization: authHeader } },
  });

  try {
    const { data: userData } = await asUser.auth.getUser();
    const user = userData?.user;
    if (!user) return json({ error: "Entre na sua conta." }, 401);

    const { data: myCompany } = await asUser.rpc("get_my_company_id");
    if (!myCompany) return json({ error: "Só a locadora pode gerar boletos." }, 403);
    const { data: manages } = await asUser.rpc("cinehub_manages_company", { p_company_id: myCompany });
    if (!manages) return json({ error: "Só o responsável pela locadora pode gerar boletos." }, 403);

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");

    // ── Emitir ──
    if (action === "issue") {
      const groupKey = String(body.group_key || "");
      const amount = Number(body.amount);
      const dueDate = String(body.due_date || "");
      const payer = body.payer || {};
      if (!groupKey || !(amount > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
        return json({ error: "Informe valor e vencimento." }, 400);
      }
      if (dueDate < today()) return json({ error: "O vencimento não pode ser antes de hoje." }, 400);

      const doc = digits(payer.document);
      if (doc.length !== 11 && doc.length !== 14) return json({ error: "CPF ou CNPJ do pagador inválido." }, 400);
      const zip = digits(payer.zip);
      if (!payer.name || !payer.street || !payer.neighborhood || !payer.city || String(payer.state || "").length !== 2 || zip.length !== 8) {
        return json({ error: "Preencha nome e endereço completo do pagador (com CEP e UF)." }, 400);
      }

      // O pedido é desta locadora?
      const { data: items } = await admin
        .from("bookings")
        .select("id, renter_id, project_id, status")
        .eq("company_id", myCompany)
        .or(`project_id.eq.${groupKey},id.eq.${groupKey}`);
      const order = (items || []).filter((b: any) => (b.project_id || b.id) === groupKey);
      if (order.length === 0) return json({ error: "Pedido não encontrado na sua locadora." }, 404);

      const beneficiario = digits(env("ITAU_ID_BENEFICIARIO"));
      if (beneficiario.length !== 12) {
        return json({ error: "Configure ITAU_ID_BENEFICIARIO (agência 4 + conta 7 + DAC 1) nos segredos do Supabase." }, 500);
      }

      const { data: nosso } = await admin.rpc("next_boleto_nosso_numero");
      const orderCode = `ORD-${groupKey.slice(0, 8).toUpperCase()}`;
      const description = String(body.description || `Locação ${orderCode}`).slice(0, 80);

      const { data: row, error: insErr } = await admin.from("order_boletos").insert({
        group_key: groupKey,
        company_id: myCompany,
        renter_id: order[0].renter_id,
        amount: Math.round(amount * 100) / 100,
        due_date: dueDate,
        status: "issuing",
        environment: ENV,
        nosso_numero: nosso,
        payer: { ...payer, document: doc, zip },
        description,
        created_by: user.id,
      }).select("id").single();
      if (insErr) throw insErr;

      const pessoa = doc.length === 11
        ? { codigo_tipo_pessoa: "F", numero_cadastro_pessoa_fisica: doc }
        : { codigo_tipo_pessoa: "J", numero_cadastro_nacional_pessoa_juridica: doc };

      const pixKey = env("ITAU_PIX_KEY");
      const payload: Record<string, unknown> = {
        etapa_processo_boleto: env("ITAU_ETAPA", "efetivacao"),
        codigo_canal_operacao: "API",
        beneficiario: { id_beneficiario: beneficiario },
        dado_boleto: {
          descricao_instrumento_cobranca: "boleto",
          tipo_boleto: "a vista",
          codigo_carteira: CARTEIRA,
          valor_total_titulo: money17(amount),
          codigo_especie: "01",
          data_emissao: today(),
          indicador_pagamento_parcial: false,
          quantidade_maximo_parcial: 0,
          pagador: {
            pessoa: { nome_pessoa: String(payer.name).slice(0, 50), tipo_pessoa: pessoa },
            endereco: {
              nome_logradouro: `${payer.street}${payer.number ? `, ${payer.number}` : ""}`.slice(0, 45),
              nome_bairro: String(payer.neighborhood).slice(0, 15),
              nome_cidade: String(payer.city).slice(0, 20),
              sigla_UF: String(payer.state).toUpperCase(),
              numero_CEP: zip,
            },
          },
          dados_individuais_boleto: [{
            numero_nosso_numero: nosso,
            data_vencimento: dueDate,
            valor_titulo: money17(amount),
            texto_uso_beneficiario: orderCode.slice(0, 25),
            texto_seu_numero: groupKey.replace(/-/g, "").slice(0, 10).toUpperCase(),
          }],
          lista_mensagem_cobranca: [{ mensagem: description }],
        },
        ...(pixKey ? { dados_qrcode: { chave: pixKey } } : {}),
      };

      try {
        const res = await itauFetch(pixKey ? URLS.boletosPix : URLS.boletos, {
          method: "POST",
          headers: await itauHeaders(),
          body: JSON.stringify(payload),
        });
        const text = await res.text();
        let data: unknown = null;
        try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 2000) }; }

        if (!res.ok) {
          const msg = findKey(data, ["mensagem", "message", "detail", "campo"]) || `HTTP ${res.status}`;
          await admin.from("order_boletos").update({
            status: "error", error_message: `Itaú: ${msg}`.slice(0, 500), provider_response: data, updated_at: new Date().toISOString(),
          }).eq("id", row.id);
          return json({ error: `O Itaú recusou o boleto: ${msg}`, boleto_id: row.id }, 502);
        }

        const linha = findKey(data, ["numero_linha_digitavel", "linha_digitavel"]);
        const barras = findKey(data, ["codigo_barras", "numero_codigo_barras"]);
        const pix = findKey(data, ["emv", "pix_copia_e_cola", "copia_e_cola", "qrcode_copia_cola"]);

        await admin.from("order_boletos").update({
          status: "issued",
          linha_digitavel: linha,
          codigo_barras: barras,
          pix_copia_cola: pix,
          provider_response: data,
          error_message: null,
          updated_at: new Date().toISOString(),
        }).eq("id", row.id);
        return json({ ok: true, boleto_id: row.id });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await admin.from("order_boletos").update({
          status: "error", error_message: msg.slice(0, 500), updated_at: new Date().toISOString(),
        }).eq("id", row.id);
        return json({ error: msg, boleto_id: row.id }, 502);
      }
    }

    // ── Consultar / cancelar ──
    if (action === "refresh" || action === "cancel") {
      const { data: boleto } = await admin.from("order_boletos").select("*").eq("id", String(body.boleto_id || "")).maybeSingle();
      if (!boleto || boleto.company_id !== myCompany) return json({ error: "Boleto não encontrado." }, 404);
      const beneficiario = digits(env("ITAU_ID_BENEFICIARIO"));

      if (action === "refresh") {
        if (boleto.status !== "issued") return json({ ok: true, status: boleto.status });
        const qs = new URLSearchParams({ id_beneficiario: beneficiario, codigo_carteira: CARTEIRA, nosso_numero: boleto.nosso_numero });
        const res = await itauFetch(`${URLS.consulta}?${qs}`, { method: "GET", headers: await itauHeaders() });
        const text = await res.text();
        if (!res.ok) return json({ error: `Não foi possível consultar no Itaú (HTTP ${res.status}).` }, 502);
        let data: unknown = null;
        try { data = JSON.parse(text); } catch { data = null; }
        const situacao = (findKey(data, ["situacao_geral_boleto", "status_vencimento", "situacao"]) || "").toLowerCase();
        const pago = findKey(data, ["valor_pago_total_cobranca", "valor_pago", "valor_total_recebido"]);

        if (situacao.includes("pag") || situacao.includes("liquid")) {
          await admin.from("order_boletos").update({
            status: "paid",
            paid_at: new Date().toISOString(),
            paid_amount: pago ? (/[.,]/.test(pago) ? parseFloat(pago.replace(",", ".")) : Number(pago) / 100) : boleto.amount,
            updated_at: new Date().toISOString(),
          }).eq("id", boleto.id);
          return json({ ok: true, status: "paid" });
        }
        if (situacao.includes("baix")) {
          await admin.from("order_boletos").update({ status: "cancelled", updated_at: new Date().toISOString() }).eq("id", boleto.id);
          return json({ ok: true, status: "cancelled" });
        }
        return json({ ok: true, status: "issued", situacao });
      }

      // cancel
      if (boleto.status === "paid") return json({ error: "Boleto já pago não pode ser cancelado." }, 400);
      let warning: string | null = null;
      if (boleto.status === "issued") {
        try {
          const idBoleto = `${beneficiario}${CARTEIRA}${boleto.nosso_numero}`;
          const res = await itauFetch(`${URLS.boletos}/${idBoleto}/baixa`, {
            method: "PATCH", headers: await itauHeaders(), body: JSON.stringify({}),
          });
          if (!res.ok) warning = `O Itaú não confirmou a baixa (HTTP ${res.status}). Dê baixa também no internet banking.`;
        } catch (e) {
          warning = `Não foi possível pedir a baixa no Itaú: ${e instanceof Error ? e.message : e}. Dê baixa no internet banking.`;
        }
      }
      await admin.from("order_boletos").update({ status: "cancelled", updated_at: new Date().toISOString() }).eq("id", boleto.id);
      return json({ ok: true, status: "cancelled", warning });
    }

    return json({ error: "Ação desconhecida." }, 400);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return json({ error: msg }, 500);
  }
});
