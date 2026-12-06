-- ============================================================================
-- Precio por modelo: cambiar de una vez el precio de TODAS las variantes de un
-- producto padre.
--
-- POR QUÉ (propuesta del 17-nov-2026, $15, aprobada por Gerardo):
--   Hoy el precio se cambia talla por talla (CHEMIS POLO NIÑO tiene 92
--   variantes: 92 veces). Con el ícono 💲 de la fila del modelo se cambian
--   todas juntas. Gerardo decide en Usuarios en qué tienda se usa: por ahora
--   NO la quiere en la Tienda de Juguetes.
--
-- QUÉ CREA:
--   1. store_settings: un interruptor por tienda (model_price_enabled). Todo
--      usuario con sesión lo LEE (el inventario decide si muestra el 💲); nadie
--      lo escribe por la API: lo cambia la pantalla Usuarios con el service
--      role, después de comprobar que quien pide es el dueño. Nace APAGADO en
--      todas las tiendas: Gerardo lo enciende en la tienda que quiera.
--   2. price_changes.batch_id y price_changes.group_id: las subidas de un
--      modelo hechas por un cajero comparten batch_id, y Novedades las muestra
--      como UNA línea («6 variantes»), no una por talla. group_id va sin llave
--      foránea a propósito: price_changes ya apunta a products, y con otra
--      llave a product_groups PostgREST la vería como tabla puente entre las
--      dos y cualquier embed products → product_groups pasaría a ser ambiguo.
--   3. set_model_price(modelo, modo, valor, cuántas variantes vio la pantalla):
--        modo 'same' → todas las variantes al precio `valor`;
--        modo 'add'  → a cada variante se le suma `valor` (negativo = bajar).
--      Todo o nada: cambian todas o ninguna. Reglas:
--        * el dueño sube o baja; un cajero con «Subir precios» solo sube: si
--          alguna variante bajaría, no cambia ninguna (PRICE_NOT_HIGHER);
--        * la tienda del modelo tiene que tener el interruptor encendido,
--          también para el dueño (FEATURE_DISABLED);
--        * si el modelo ya no tiene las variantes que vio la pantalla (alguien
--          agregó o borró una mientras tanto), no cambia nada (MODEL_CHANGED);
--        * las variantes que ya tienen el precio nuevo no se tocan, y si no
--          cambia ninguna es NOTHING_TO_CHANGE;
--        * también actualiza product_groups.default_price (el precio con el
--          que nacen las tallas nuevas del modelo, p. ej. en Traslados).
--      Las subidas de un cajero quedan en price_changes, como las de
--      raise_product_price; las del dueño no van a sus propias Novedades.
--
-- No toca raise_product_price, el trigger products_price_guard ni el ajuste
-- masivo de precios: este RPC pasa por el mismo guard con la misma bandera
-- (app.price_raise) que raise_product_price.
--
-- ERRORES (RAISE EXCEPTION, el front los traduce en src/lib/modelPrice.ts):
--   NOT_AUTHORIZED, INVALID_ARGUMENTS, GROUP_NOT_FOUND, GROUP_INACTIVE,
--   FEATURE_DISABLED, NO_VARIANTS, MODEL_CHANGED, PRICE_OUT_OF_RANGE,
--   NOTHING_TO_CHANGE, PRICE_NOT_HIGHER.
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO. Antes:
-- respaldo (node scripts/backup-db.mjs). Es idempotente: se puede volver a
-- correr. Pide un candado breve sobre price_changes (ALTER TABLE); el
-- lock_timeout hace que se rinda en vez de encolar la caja.
--
-- PARA VOLVER ATRÁS (sin borrar el historial):
--   DROP FUNCTION public.set_model_price(uuid, text, numeric, integer);
--   DROP TABLE public.store_settings;
--   NOTIFY pgrst, 'reload schema';
-- Las dos columnas de price_changes pueden quedarse: nadie más las escribe.
-- ============================================================================

SET lock_timeout = '5s';

-- ----------------------------------------------------------------------------
-- 1. Interruptor por tienda. La política va ANTES del ENABLE: el event
--    trigger ensure_rls activa la RLS en cada CREATE TABLE, y una tabla con
--    RLS y sin políticas queda muda (lista vacía, sin error).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.store_settings (
  store_id            uuid        PRIMARY KEY REFERENCES public.stores(id) ON DELETE CASCADE,
  model_price_enabled boolean     NOT NULL DEFAULT false,
  updated_at          timestamptz NOT NULL DEFAULT now()
);

DROP POLICY IF EXISTS "store_settings_select_authenticated" ON public.store_settings;
CREATE POLICY "store_settings_select_authenticated" ON public.store_settings
  FOR SELECT TO authenticated USING (true);

ALTER TABLE public.store_settings ENABLE ROW LEVEL SECURITY;

-- Sin políticas de escritura ya nadie escribe por la API; además se quitan los
-- permisos de tabla, por si algún día alguien agrega una política de más.
REVOKE ALL ON public.store_settings FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.store_settings FROM authenticated;
GRANT SELECT ON public.store_settings TO authenticated;

-- Una fila por tienda, apagada. Las tiendas que se creen después no tienen
-- fila (= apagada) hasta que el dueño toque su interruptor.
INSERT INTO public.store_settings (store_id)
SELECT id FROM public.stores
ON CONFLICT (store_id) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 2. Lote y modelo en el historial de subidas.
-- ----------------------------------------------------------------------------
ALTER TABLE public.price_changes
  ADD COLUMN IF NOT EXISTS batch_id uuid,
  ADD COLUMN IF NOT EXISTS group_id uuid;

CREATE INDEX IF NOT EXISTS price_changes_batch_id_idx
  ON public.price_changes (batch_id) WHERE batch_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. Precio del modelo. Devuelve jsonb:
--    { group_id, variants, changed, mode, value }
-- ----------------------------------------------------------------------------
-- La función set_model_price(uuid, text, numeric, integer) vive ahora en
-- db/precios_bajar_01.sql (versión vigente: con el permiso «Subir y bajar»,
-- el cajero también baja).

REVOKE ALL ON FUNCTION public.set_model_price(uuid, text, numeric, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_model_price(uuid, text, numeric, integer) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- ----------------------------------------------------------------------------
-- 4. Verificación. Esperado: rls_activa = true, politicas = 1,
--    filas_por_tienda = tiendas, encendidas = 0, columnas_nuevas = 2,
--    rpc = true.
-- ----------------------------------------------------------------------------
SELECT
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.store_settings'::regclass)              AS rls_activa,
  (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'store_settings')   AS politicas,
  (SELECT COUNT(*) FROM public.store_settings)                                                     AS filas_por_tienda,
  (SELECT COUNT(*) FROM public.stores)                                                             AS tiendas,
  (SELECT COUNT(*) FROM public.store_settings WHERE model_price_enabled)                            AS encendidas,
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'price_changes'
      AND column_name IN ('batch_id', 'group_id'))                                                  AS columnas_nuevas,
  (SELECT prosecdef FROM pg_proc
    WHERE oid = 'public.set_model_price(uuid, text, numeric, integer)'::regprocedure)              AS rpc;
