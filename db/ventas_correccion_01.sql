-- ============================================================================
-- Ventas: el dueño corrige una venta mal anotada, con motivo y registro.
--
-- POR QUÉ (pedido del dueño, 2026-12-10): a veces la cajera anota mal un dato
-- (Pago móvil en vez de Zelle, una referencia incompleta, el cliente, la tasa
-- o el total). Hasta hoy la única salida era anular la venta y cobrarla de
-- nuevo. Ahora el dueño la corrige desde el Historial de transacciones.
--
-- QUÉ CREA:
--   * sale_corrections: una fila por corrección, con lo que decía la venta y
--     lo que quedó (solo los campos que cambiaron), quién, cuándo y por qué.
--     Sin FK a sales A PROPÓSITO: si después se anula la venta, el registro
--     de la corrección no se pierde ni bloquea la anulación.
--   * correct_sale(p_sale_id, p_cambios jsonb, p_motivo): el único camino
--     para corregir. En la base nadie puede hacer UPDATE directo sobre sales
--     (no hay política de UPDATE), así que no hay otra puerta.
--     Desde el 2026-12-15 vive en db/ventas_correccion_02_inicial_cashea.sql,
--     que además corrige cómo se pagó la inicial de Cashea. Lo que sigue
--     describe la versión de este archivo; las reglas vigentes están allá.
--
-- QUÉ SE PUEDE CORREGIR (claves de p_cambios):
--   payment_method, payment_method_2, payment_amount_1, payment_amount_2,
--   payment_ref, bcv_rate, customer_id, total_amount.
--
-- REGLAS:
--   * Solo el dueño (activo). Motivo obligatorio, de 5 caracteres o más.
--   * Métodos nuevos: efectivo, zelle, pago_movil o punto_de_venta. A fiado,
--     Cashea o «cambio» no se pasa corrigiendo.
--   * Fiado: solo la referencia (lo demás lo llevan los abonos).
--   * Un cambio de producto (kind = 'exchange'): solo referencia y tasa.
--   * Cashea: el método queda fijo; la inicial no puede superar el total.
--   * Pago dividido: métodos distintos y montos que sumen el total. Si deja de
--     ser dividido, los montos quedan vacíos.
--   * Si ya no queda Punto de Venta en el pago, el recargo pasa a 0 (y queda
--     anotado). Pasar A Punto de Venta no agrega recargo.
--   * Total: mayor que 0, y sin que el descuento implícito quede negativo:
--     total <= Σ líneas − canje + recargo (manualDiscountOf en
--     src/lib/exchange.ts). Una venta con cambios no cambia de total: el
--     crédito de esos cambios se calculó con él (creditRatio).
--   * Puntos y gasto del cliente, con la regla de la caja y de
--     delete_sale_and_revert (1 punto por cada $1 entero del total):
--       - cambia el total: gasto ± diferencia; puntos + FLOOR(nuevo) − FLOOR(viejo);
--       - cambia el cliente: se le quitan al viejo y se le dan al nuevo, en la
--         fila de la tienda de la venta. No se puede si la venta canjeó puntos
--         (salieron del saldo del cliente original) ni si el cliente nuevo no
--         está registrado en esa tienda.
--     Nunca quedan por debajo de 0.
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, después de
-- un respaldo. Idempotente. Va antes que el front.
--
-- PARA VOLVER ATRÁS:
--   DROP FUNCTION IF EXISTS public.correct_sale(uuid, jsonb, text);
--   DROP TABLE IF EXISTS public.sale_corrections;
-- (Las correcciones ya hechas se quedan en sales: deshacer una es corregirla
-- de vuelta con los valores de «before».) Sin el SQL, el botón Corregir dice
-- qué archivo falta.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1. Registro de correcciones
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sale_corrections (
  id           uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  sale_id      uuid        NOT NULL,
  store_id     uuid        NOT NULL REFERENCES public.stores(id),
  corrected_by uuid        NOT NULL REFERENCES public.profiles(id),
  corrected_at timestamptz NOT NULL DEFAULT now(),
  reason       text        NOT NULL CHECK (char_length(btrim(reason)) >= 5),
  before       jsonb       NOT NULL,
  after        jsonb       NOT NULL
);

CREATE INDEX IF NOT EXISTS sale_corrections_sale_idx ON public.sale_corrections (sale_id, corrected_at);

-- Políticas ANTES de activar RLS (event trigger ensure_rls, ver finanzas_01).
-- Solo el dueño lee. Nadie escribe desde la API: solo correct_sale.
DROP POLICY IF EXISTS sale_corrections_select_owner ON public.sale_corrections;
CREATE POLICY sale_corrections_select_owner ON public.sale_corrections
  FOR SELECT TO authenticated
  USING (public.get_user_role() = 'owner');

ALTER TABLE public.sale_corrections ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.sale_corrections FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.sale_corrections FROM authenticated;
GRANT SELECT ON public.sale_corrections TO authenticated;


-- ----------------------------------------------------------------------------
-- 2. correct_sale vive desde el 2026-12-15 en db/ventas_correccion_02_inicial_cashea.sql
--    (versión vigente, que corrige también cómo se pagó la inicial de Cashea).
--    Volver a correr este archivo no la toca. En una base nueva, aplicar este
--    archivo y después ese.
-- ----------------------------------------------------------------------------


-- ----------------------------------------------------------------------------
-- Verificación. Esperado: tabla = true, rls = true, politicas = 1,
-- cajero_no_escribe = true. (La de la función está en el archivo 02.)
-- ----------------------------------------------------------------------------
SELECT
  to_regclass('public.sale_corrections') IS NOT NULL AS tabla,
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.sale_corrections'::regclass) AS rls,
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sale_corrections') AS politicas,
  NOT has_table_privilege('authenticated', 'public.sale_corrections', 'INSERT') AS cajero_no_escribe;
