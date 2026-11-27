-- ==============================================================================
-- CINEHUB DATABASE MIGRATION
-- V55_VERIFIED_COMPANIES
--
-- SELO DE VERIFICADA: o admin do CineHub dá (ou tira) o selo de verificada de uma
-- locadora. O selo é público (aparece no marketplace e na página do produto), mas
-- só o admin muda: a própria locadora não consegue se autoverificar.
--
-- Rode depois da V54. Pode rodar mais de uma vez.
-- ==============================================================================


-- ── 1. Colunas (públicas para leitura) ─────────────────────────────────────────
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS is_verified boolean NOT NULL DEFAULT false;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS verified_at timestamptz;

-- A V38 libera a leitura de companies coluna por coluna
GRANT SELECT (is_verified, verified_at) ON public.companies TO anon, authenticated;


-- ── 2. Proteção (V39) + o selo só muda pelo admin ──────────────────────────────
CREATE OR REPLACE FUNCTION public.protect_company_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER  -- precisa ver o current_user de quem chamou (ver is_direct_api_call)
SET search_path = public
AS $$
BEGIN
    IF NOT public.is_direct_api_call() OR public.cinehub_is_admin() THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        NEW.status := 'pending';
        NEW.parent_company_id := NULL;
        NEW.owner_id := auth.uid();
        NEW.is_verified := false;
        NEW.verified_at := NULL;
    ELSE
        NEW.status := OLD.status;
        NEW.parent_company_id := OLD.parent_company_id;
        NEW.owner_id := OLD.owner_id;
        NEW.is_verified := OLD.is_verified;
        NEW.verified_at := OLD.verified_at;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_company_fields ON public.companies;
CREATE TRIGGER trg_protect_company_fields
    BEFORE INSERT OR UPDATE ON public.companies
    FOR EACH ROW EXECUTE FUNCTION public.protect_company_fields();


-- ── 3. Dar ou tirar o selo (só admin) ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_set_company_verified(p_company_id uuid, p_verified boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner uuid;
    v_name text;
BEGIN
    IF NOT public.cinehub_is_admin() THEN
        RAISE EXCEPTION 'Apenas administradores podem dar o selo de verificada.';
    END IF;

    UPDATE public.companies
       SET is_verified = p_verified,
           verified_at = CASE WHEN p_verified THEN now() ELSE NULL END
     WHERE id = p_company_id
    RETURNING owner_id, name INTO v_owner, v_name;

    IF v_name IS NULL THEN
        RAISE EXCEPTION 'Locadora não encontrada.';
    END IF;

    IF p_verified AND v_owner IS NOT NULL THEN
        INSERT INTO public.notifications (user_id, title, message, type)
        VALUES (v_owner, 'Locadora verificada',
                v_name || ' recebeu o selo de verificada do CineHub. Ele aparece para os clientes no marketplace.',
                'system');
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_company_verified(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_company_verified(uuid, boolean) TO authenticated;


-- ── 4. Conferência ──────────────────────────────────────────────────────────────
SELECT name, status, is_verified FROM public.companies ORDER BY name;
