-- ============================================================================
-- Asistente (2): registro de uso de Gani, el chat del POS.
--
-- POR QUÉ: Gani usa la API de OpenAI con la cuenta del dueño, que se paga por
-- uso. Cada respuesta deja aquí cuántos tokens gastó, para ver el gasto por
-- persona y para poner un tope diario por usuario (lo aplica el servidor en
-- /api/asistente antes de llamar a OpenAI).
--
-- NO SE GUARDA el texto de las conversaciones: ni preguntas ni respuestas.
--
-- QUÉ CREA: la tabla assistant_usage, con sus políticas en este mismo
-- archivo (el event trigger ensure_rls le activa RLS al nacer: sin
-- políticas quedaría muda).
--   * Lee: solo el dueño.
--   * Escribe: nadie desde el navegador. Inserta el servidor con la clave de
--     servicio, que no pasa por RLS. Por eso no hay política de INSERT.
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, después de
-- un respaldo. Idempotente. Va antes que el front.
--
-- PARA VOLVER ATRÁS: DROP TABLE IF EXISTS public.assistant_usage;
-- Sin la tabla, Gani sigue respondiendo pero sin tope diario ni registro
-- (el servidor lo avisa en el log).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.assistant_usage (
  id            uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  profile_id    uuid        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  -- 'pos' = Gani dentro del POS. (ChatGPT lo paga la suscripción del dueño
  -- y no pasa por aquí.)
  channel       text        NOT NULL DEFAULT 'pos',
  created_at    timestamptz NOT NULL DEFAULT now(),
  model         text        NOT NULL,
  input_tokens  integer     NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens integer     NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  tool_calls    integer     NOT NULL DEFAULT 0 CHECK (tool_calls >= 0)
);

CREATE INDEX IF NOT EXISTS assistant_usage_profile_created_idx
  ON public.assistant_usage (profile_id, created_at DESC);

-- Políticas ANTES de activar RLS (ver cabecera de finanzas_01).
DROP POLICY IF EXISTS assistant_usage_select_owner ON public.assistant_usage;
CREATE POLICY assistant_usage_select_owner ON public.assistant_usage
  FOR SELECT TO authenticated
  USING (public.get_user_role() = 'owner');

ALTER TABLE public.assistant_usage ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.assistant_usage FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.assistant_usage FROM authenticated;
GRANT SELECT ON public.assistant_usage TO authenticated;

-- ----------------------------------------------------------------------------
-- Verificación. Esperado: tabla = true, rls = true, politicas = 1,
-- cajero_no_escribe = true.
-- ----------------------------------------------------------------------------
SELECT
  to_regclass('public.assistant_usage') IS NOT NULL AS tabla,
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.assistant_usage'::regclass) AS rls,
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'assistant_usage') AS politicas,
  NOT has_table_privilege('authenticated', 'public.assistant_usage', 'INSERT') AS cajero_no_escribe;
