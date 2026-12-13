-- ============================================================================
-- Novedades (1): subir precios sin poder bajarlos, modo teléfono por cuenta,
-- Novedades del dueño.
--
-- POR QUÉ (propuesta del 17-oct-2026, aprobada por el dueño):
--   * La cajera de mayor rango (reposición «Todas») tiene que poder SUBIR el
--     precio de un producto, nunca bajarlo, y el dueño tiene que enterarse.
--   * Esa misma cuenta, con un solo correo, ve todo en la computadora y en el
--     teléfono escáner solo Consultar precio y la caja.
--   * La cuenta la usan dos personas: su nombre pasa a decirlo.
--
-- QUÉ CREA:
--   1. profiles.can_raise_prices   — permiso «Subir precios» (Usuarios).
--      profiles.phone_simple_mode  — «En el teléfono: precio y caja».
--      profiles.novedades_seen_at  — hasta dónde vio el dueño sus Novedades.
--   2. price_changes: una fila por cada subida hecha por un cajero. Solo la
--      lee el dueño. Nadie la escribe desde fuera: solo el RPC de abajo.
--   3. raise_product_price(producto, precio nuevo): la ÚNICA forma en que un
--      no-dueño cambia un precio. Exige can_raise_prices y que el precio
--      nuevo sea MAYOR. El % de una oferta se aplica solo sobre el nuevo.
--   4. Trigger products_price_guard: cualquier otro cambio de precio que no
--      venga del dueño (o del SQL Editor / service role) se rechaza. Hoy
--      `products` tiene políticas USING (true): sin esto, un cajero podía
--      cambiar (y bajar) un precio desde la consola del navegador.
--      Ningún flujo de cajero escribe price hoy: el ajuste masivo y su
--      deshacer son del dueño; move_product_to_store y register_exchange no
--      tocan el precio.
--   5. Trigger profiles_perm_guard: nadie salvo el dueño (o el service role,
--      que es lo que usa la pantalla Usuarios) cambia esas dos banderas.
--   6. mark_novedades_seen(): el dueño marca sus Novedades como vistas.
--   7. (Ya no está en el archivo.) El 2026-10-18 este archivo renombró la
--      cuenta compartida de la cajera de mayor rango y le encendió los dos
--      permisos. Fue un cambio de datos de una sola vez y ya está hecho; se
--      quitó para no publicar nombres en el repositorio. Hoy esos permisos se
--      cambian en Usuarios.
--
-- Las Novedades de transferencias leen stock_transfers, que ya existe (su
-- nota es el motivo). Este archivo no toca transfer_stock ni
-- move_product_to_store.
--
-- ERRORES (RAISE EXCEPTION, el front los traduce en src/lib/novedades.ts):
--   NOT_AUTHORIZED, INVALID_ARGUMENTS, PRODUCT_NOT_FOUND, PRODUCT_INACTIVE,
--   PRICE_NOT_HIGHER, PRICE_CHANGE_NOT_ALLOWED, PERMISSION_CHANGE_NOT_ALLOWED.
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, con las
-- tiendas cerradas y las pestañas de Advisors y Table Editor cerradas (los
-- triggers piden un candado breve sobre products y profiles; el lock_timeout
-- hace que se rinda en vez de encolar la caja). Antes: respaldo
-- (node scripts/backup-db.mjs). Es idempotente: se puede volver a correr.
--
-- PARA VOLVER ATRÁS (sin borrar el historial):
--   DROP TRIGGER products_price_guard ON public.products;
--   DROP TRIGGER profiles_perm_guard ON public.profiles;
--   DROP FUNCTION public.raise_product_price(uuid, numeric);
--   DROP FUNCTION public.mark_novedades_seen();
--   NOTIFY pgrst, 'reload schema';
-- ============================================================================

SET lock_timeout = '5s';

-- ----------------------------------------------------------------------------
-- 1. Columnas nuevas en profiles.
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS can_raise_prices  boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS phone_simple_mode boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS novedades_seen_at timestamptz;

-- ----------------------------------------------------------------------------
-- 2. Historial de subidas de precio. Las políticas van ANTES del ENABLE: el
--    event trigger ensure_rls activa la RLS en cada CREATE TABLE y una tabla
--    con RLS y sin políticas queda muda (lista vacía, sin error).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.price_changes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id  uuid        NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  old_price   numeric     NOT NULL,
  -- db/precios_bajar_01.sql cambia este CHECK por <>: también se anotan bajadas.
  new_price   numeric     NOT NULL CHECK (new_price > old_price),
  changed_by  uuid        NOT NULL REFERENCES public.profiles(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS price_changes_created_at_idx ON public.price_changes (created_at DESC);

DROP POLICY IF EXISTS "price_changes_select_owner" ON public.price_changes;
CREATE POLICY "price_changes_select_owner" ON public.price_changes
  FOR SELECT TO authenticated USING (
    EXISTS (SELECT 1 FROM public.profiles p
             WHERE p.id = auth.uid() AND p.role::text = 'owner')
  );

ALTER TABLE public.price_changes ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 3. Subir un precio. Devuelve jsonb: { product_id, old_price, new_price }.
-- ----------------------------------------------------------------------------
-- La función raise_product_price(uuid, numeric) vive ahora en db/precios_bajar_01.sql
-- (versión vigente: con el permiso «Subir y bajar», también baja).

REVOKE ALL ON FUNCTION public.raise_product_price(uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.raise_product_price(uuid, numeric) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Ningún cambio de precio fuera del dueño o del RPC de arriba.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.products_price_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- SQL Editor y service role: sin usuario de la app.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF current_setting('app.price_raise', true) = '1' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role::text = 'owner') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'PRICE_CHANGE_NOT_ALLOWED';
END;
$$;

DROP TRIGGER IF EXISTS products_price_guard ON public.products;
CREATE TRIGGER products_price_guard
  BEFORE UPDATE OF price ON public.products
  FOR EACH ROW
  WHEN (NEW.price IS DISTINCT FROM OLD.price)
  EXECUTE FUNCTION public.products_price_guard();

-- ----------------------------------------------------------------------------
-- 5. Nadie se da a sí mismo los permisos nuevos.
-- ----------------------------------------------------------------------------
-- La función profiles_perm_guard() vive ahora en db/buscar_venta_01.sql
-- (versión vigente, que también protege can_fiar, can_lower_prices y
-- can_buscar_venta).

DROP TRIGGER IF EXISTS profiles_perm_guard ON public.profiles;
CREATE TRIGGER profiles_perm_guard
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.profiles_perm_guard();

-- ----------------------------------------------------------------------------
-- 6. El dueño marca sus Novedades como vistas. Devuelve la hora guardada.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.mark_novedades_seen()
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
BEGIN
  UPDATE public.profiles
     SET novedades_seen_at = v_now
   WHERE id = auth.uid() AND role::text = 'owner';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
  RETURN v_now;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_novedades_seen() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_novedades_seen() TO authenticated;

-- 7. (Quitado: el cambio de nombre de la cuenta compartida se hizo una sola
--    vez el 2026-10-18. Ver la cabecera.)

NOTIFY pgrst, 'reload schema';

-- ----------------------------------------------------------------------------
-- 8. Verificación. Esperado: columnas = 3, rls_activa = true,
--    politicas_price_changes = 1, los 2 RPC y los 2 triggers en true,
--    con_subir_precios y con_modo_telefono: los que se hayan encendido en
--    Usuarios (al aplicarlo por primera vez, 1 y 1).
--    politicas_de_profiles es solo para leerla (no está en db/).
-- ----------------------------------------------------------------------------
SELECT
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles'
      AND column_name IN ('can_raise_prices', 'phone_simple_mode', 'novedades_seen_at'))       AS columnas,
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.price_changes'::regclass)          AS rls_activa,
  (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'price_changes') AS politicas_price_changes,
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.raise_product_price(uuid, numeric)'::regprocedure) AS rpc_subir_precio,
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.mark_novedades_seen()'::regprocedure)   AS rpc_novedades_vistas,
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'products_price_guard' AND NOT tgisinternal) AS trigger_precios,
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'profiles_perm_guard' AND NOT tgisinternal)  AS trigger_permisos,
  (SELECT COUNT(*) FROM public.profiles WHERE can_raise_prices)                               AS con_subir_precios,
  (SELECT COUNT(*) FROM public.profiles WHERE phone_simple_mode)                              AS con_modo_telefono,
  (SELECT string_agg(policyname || ' [' || cmd || '] ' || COALESCE(qual, '') || ' / ' || COALESCE(with_check, ''), E'\n')
     FROM pg_policies WHERE schemaname = 'public' AND tablename = 'profiles')                 AS politicas_de_profiles;
