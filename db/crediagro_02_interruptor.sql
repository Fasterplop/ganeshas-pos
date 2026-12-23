-- ============================================================================
-- Crediagro (2 de 2): el interruptor por tienda y la regla de «una sola
-- financiera por venta».
--
-- POR QUÉ (propuesta «Crediagro en la caja» del 27-nov-2026, aprobada por el
-- dueño el 2026-12-23): Crediagro se enciende por tienda en Usuarios (No / Sí),
-- como el 💲 del precio por modelo, y una venta va por Cashea o por Crediagro,
-- no por las dos.
--
-- QUÉ CREA:
--   1. store_settings.crediagro_enabled: ¿sale el botón «Crediagro» en la caja
--      de esta tienda? Nace ENCENDIDO en las dos tiendas. La lee cualquier
--      usuario con sesión (política que ya existe) y la cambia solo la pantalla
--      Usuarios, con el service role, después de comprobar que pide el dueño.
--      Es comodidad, no seguridad: apagarlo quita el botón, pero la base no
--      rechaza una venta con Crediagro (una venta nunca se bloquea porque el
--      dueño apagó el interruptor con la caja abierta).
--   2. sales_una_financiera_check: en un pago dividido no pueden ir Cashea y
--      Crediagro juntos. Hace falta porque comparten las columnas de la
--      inicial: con las dos, no se sabría de cuál es.
--
-- LA INICIAL NO LLEVA COLUMNAS NUEVAS: una venta con Crediagro usa las mismas
-- de Cashea (cashea_initial_usd, cashea_initial_method, cashea_initial_method_2,
-- cashea_initial_amount_2). De qué financiera es lo dice el método de pago de
-- la venta. En el front: financieraDe() en src/lib/cashea.ts.
--
-- NO TOCA: ventas, montos, puntos ni las políticas. Las ventas con Cashea
-- quedan igual.
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, después de
-- db/crediagro_01_enum.sql (si falta, este se detiene y lo dice). Es
-- idempotente. Pide un candado breve sobre store_settings y sales (ALTER
-- TABLE): con lock_timeout se rinde en vez de encolar la caja; si pasa, se
-- vuelve a correr. Va antes que el front.
--
-- PARA VOLVER ATRÁS:
--   ALTER TABLE public.sales DROP CONSTRAINT IF EXISTS sales_una_financiera_check;
--   ALTER TABLE public.store_settings DROP COLUMN IF EXISTS crediagro_enabled;
--   NOTIFY pgrst, 'reload schema';
-- Sin la columna, el botón desaparece de la caja. Las ventas ya cobradas con
-- Crediagro se quedan, y los reportes las siguen mostrando.
-- ============================================================================

SET lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
     WHERE enumtypid = 'public.payment_method_type'::regtype AND enumlabel = 'crediagro'
  ) THEN
    RAISE EXCEPTION 'Falta correr primero db/crediagro_01_enum.sql';
  END IF;
END $$;

-- 1. Interruptor por tienda.
ALTER TABLE public.store_settings
  ADD COLUMN IF NOT EXISTS crediagro_enabled boolean NOT NULL DEFAULT true;

INSERT INTO public.store_settings (store_id)
SELECT id FROM public.stores
ON CONFLICT (store_id) DO NOTHING;

-- 2. Una sola financiera por venta. Se compara como texto; ninguna venta de
--    antes la puede incumplir, porque 'crediagro' no existía.
ALTER TABLE public.sales DROP CONSTRAINT IF EXISTS sales_una_financiera_check;
ALTER TABLE public.sales ADD CONSTRAINT sales_una_financiera_check CHECK (
  payment_method_2 IS NULL
  OR NOT (
    (payment_method::text = 'cashea'    AND payment_method_2::text = 'crediagro')
    OR
    (payment_method::text = 'crediagro' AND payment_method_2::text = 'cashea')
  )
);

COMMENT ON COLUMN public.sales.cashea_initial_usd IS
  'Inicial pagada en tienda de la financiera de la venta: Cashea o Crediagro, según payment_method / payment_method_2.';

NOTIFY pgrst, 'reload schema';

-- ----------------------------------------------------------------------------
-- Verificación. Esperado: columna y regla en true, y tiendas_encendidas igual
-- a tiendas (2).
-- ----------------------------------------------------------------------------
SELECT
  EXISTS (SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'store_settings'
             AND column_name = 'crediagro_enabled')                             AS columna,
  EXISTS (SELECT 1 FROM pg_constraint
           WHERE conrelid = 'public.sales'::regclass
             AND conname = 'sales_una_financiera_check' AND convalidated)       AS regla,
  (SELECT COUNT(*) FROM public.store_settings WHERE crediagro_enabled)          AS tiendas_encendidas,
  (SELECT COUNT(*) FROM public.stores)                                          AS tiendas;
