-- ============================================================================
-- Crediagro (1 de 2): el método de pago 'crediagro'.
--
-- POR QUÉ (propuesta «Crediagro en la caja» del 27-nov-2026, aprobada por el
-- dueño el 2026-12-23): la tienda empieza a cobrar con Crediagro, otra empresa
-- de compras en cuotas que funciona igual que Cashea: el cliente paga una
-- inicial en la tienda y Crediagro le paga el resto al comercio.
--
-- Va en un archivo aparte porque Postgres no deja USAR un valor nuevo de un
-- enum en la misma transacción que lo crea.
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, ESTE archivo primero y solo.
-- Después db/crediagro_02_interruptor.sql y después
-- db/ventas_correccion_02_inicial_cashea.sql (los dos enteros). Es idempotente.
-- No toca tablas ni datos: no pide candados sobre sales. Va antes que el front;
-- el front de antes sigue funcionando con él.
--
-- PARA VOLVER ATRÁS: Postgres no quita valores de un enum. No hace falta: con
-- el interruptor de cada tienda apagado (Usuarios), nadie lo usa.
-- ============================================================================

ALTER TYPE public.payment_method_type ADD VALUE IF NOT EXISTS 'crediagro';

NOTIFY pgrst, 'reload schema';

-- ----------------------------------------------------------------------------
-- Verificación. Esperado: metodo_crediagro = true.
-- (Se mira el catálogo: enum_range() no se puede usar en la misma transacción.)
-- ----------------------------------------------------------------------------
SELECT EXISTS (
  SELECT 1 FROM pg_enum
   WHERE enumtypid = 'public.payment_method_type'::regtype AND enumlabel = 'crediagro'
) AS metodo_crediagro;
