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
-- 2. correct_sale
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.correct_sale(
  p_sale_id uuid,
  p_cambios jsonb,
  p_motivo  text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid       uuid := auth.uid();
  s           public.sales%ROWTYPE;
  k           text;
  v_simple    text[] := ARRAY['efectivo', 'zelle', 'pago_movil', 'punto_de_venta'];
  v_allowed   text[] := ARRAY['payment_method', 'payment_method_2', 'payment_amount_1', 'payment_amount_2',
                              'payment_ref', 'bcv_rate', 'customer_id', 'total_amount'];
  -- Valores nuevos (arrancan iguales a los de la venta)
  n_method    text;
  n_method2   text;
  n_amt1      numeric;
  n_amt2      numeric;
  n_ref       text;
  n_rate      numeric;
  n_customer  text;
  n_total     numeric;
  n_surcharge numeric;
  -- Qué cambió
  c_method    boolean;
  c_method2   boolean;
  c_amt1      boolean;
  c_amt2      boolean;
  c_ref       boolean;
  c_rate      boolean;
  c_customer  boolean;
  c_total     boolean;
  c_surcharge boolean;
  v_items     numeric;
  v_before    jsonb := '{}'::jsonb;
  v_after     jsonb := '{}'::jsonb;
BEGIN
  IF v_uid IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles
     WHERE id = v_uid AND role = 'owner' AND is_active IS NOT FALSE
  ) THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;

  IF p_motivo IS NULL OR char_length(btrim(p_motivo)) < 5 THEN
    RAISE EXCEPTION 'REASON_REQUIRED';
  END IF;

  IF p_cambios IS NULL OR jsonb_typeof(p_cambios) <> 'object' OR p_cambios = '{}'::jsonb THEN
    RAISE EXCEPTION 'NOTHING_TO_CHANGE';
  END IF;

  FOR k IN SELECT jsonb_object_keys(p_cambios) LOOP
    IF NOT (k = ANY (v_allowed)) THEN
      RAISE EXCEPTION 'FIELD_NOT_ALLOWED';
    END IF;
  END LOOP;

  SELECT * INTO s FROM public.sales WHERE id = p_sale_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SALE_NOT_FOUND';
  END IF;

  n_method    := s.payment_method::text;
  n_method2   := s.payment_method_2::text;
  n_amt1      := s.payment_amount_1;
  n_amt2      := s.payment_amount_2;
  n_ref       := s.payment_ref;
  n_rate      := s.bcv_rate;
  n_customer  := s.customer_id;
  n_total     := s.total_amount;
  n_surcharge := s.punto_de_venta_surcharge_usd;

  BEGIN
    IF p_cambios ? 'payment_method'   THEN n_method   := NULLIF(btrim(p_cambios->>'payment_method'), ''); END IF;
    IF p_cambios ? 'payment_method_2' THEN n_method2  := NULLIF(btrim(p_cambios->>'payment_method_2'), ''); END IF;
    IF p_cambios ? 'payment_amount_1' THEN n_amt1     := ROUND((p_cambios->>'payment_amount_1')::numeric, 2); END IF;
    IF p_cambios ? 'payment_amount_2' THEN n_amt2     := ROUND((p_cambios->>'payment_amount_2')::numeric, 2); END IF;
    IF p_cambios ? 'payment_ref'      THEN n_ref      := NULLIF(btrim(p_cambios->>'payment_ref'), ''); END IF;
    IF p_cambios ? 'bcv_rate'         THEN n_rate     := ROUND((p_cambios->>'bcv_rate')::numeric, 2); END IF;
    IF p_cambios ? 'customer_id'      THEN n_customer := NULLIF(btrim(p_cambios->>'customer_id'), ''); END IF;
    IF p_cambios ? 'total_amount'     THEN n_total    := ROUND((p_cambios->>'total_amount')::numeric, 2); END IF;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RAISE EXCEPTION 'INVALID_VALUE';
  END;

  -- Dejar de ser pago dividido vacía los montos.
  IF n_method2 IS NULL AND s.payment_method_2 IS NOT NULL THEN
    n_amt1 := NULL;
    n_amt2 := NULL;
  END IF;

  -- Sin Punto de Venta en el pago, no hay recargo.
  IF COALESCE(s.punto_de_venta_surcharge_usd, 0) > 0
     AND NOT ('punto_de_venta' = n_method OR 'punto_de_venta' = COALESCE(n_method2, '')) THEN
    n_surcharge := 0;
  END IF;

  c_method    := n_method    IS DISTINCT FROM s.payment_method::text;
  c_method2   := n_method2   IS DISTINCT FROM s.payment_method_2::text;
  c_amt1      := n_amt1      IS DISTINCT FROM s.payment_amount_1;
  c_amt2      := n_amt2      IS DISTINCT FROM s.payment_amount_2;
  c_ref       := n_ref       IS DISTINCT FROM s.payment_ref::text;
  c_rate      := n_rate      IS DISTINCT FROM s.bcv_rate;
  c_customer  := n_customer  IS DISTINCT FROM s.customer_id::text;
  c_total     := n_total     IS DISTINCT FROM s.total_amount;
  c_surcharge := n_surcharge IS DISTINCT FROM s.punto_de_venta_surcharge_usd;

  IF NOT (c_method OR c_method2 OR c_amt1 OR c_amt2 OR c_ref OR c_rate OR c_customer OR c_total OR c_surcharge) THEN
    RAISE EXCEPTION 'NOTHING_TO_CHANGE';
  END IF;

  -- Tipos de venta con correcciones limitadas.
  IF s.payment_method::text = 'fiado'
     AND (c_method OR c_method2 OR c_amt1 OR c_amt2 OR c_rate OR c_customer OR c_total OR c_surcharge) THEN
    RAISE EXCEPTION 'FIADO_ONLY_REF';
  END IF;

  IF s.kind = 'exchange'
     AND (c_method OR c_method2 OR c_amt1 OR c_amt2 OR c_customer OR c_total OR c_surcharge) THEN
    RAISE EXCEPTION 'EXCHANGE_ONLY_REF_RATE';
  END IF;

  IF 'cashea' IN (s.payment_method::text, COALESCE(s.payment_method_2::text, '')) AND (c_method OR c_method2) THEN
    RAISE EXCEPTION 'CASHEA_METHOD_LOCKED';
  END IF;

  -- Métodos.
  IF c_method AND (n_method IS NULL OR NOT (n_method = ANY (v_simple))) THEN
    RAISE EXCEPTION 'METHOD_NOT_ALLOWED';
  END IF;
  IF c_method2 AND n_method2 IS NOT NULL AND NOT (n_method2 = ANY (v_simple)) THEN
    RAISE EXCEPTION 'METHOD_NOT_ALLOWED';
  END IF;

  -- Total.
  IF c_total AND (n_total IS NULL OR n_total <= 0) THEN
    RAISE EXCEPTION 'INVALID_TOTAL';
  END IF;

  IF c_total AND EXISTS (
    SELECT 1
      FROM public.sale_items r
      JOIN public.sale_items o ON r.source_sale_item_id = o.id
     WHERE o.sale_id = s.id
  ) THEN
    RAISE EXCEPTION 'SALE_HAS_EXCHANGES';
  END IF;

  IF c_total OR c_surcharge THEN
    SELECT COALESCE(SUM(ROUND(i.quantity * i.unit_price, 2)), 0) INTO v_items
      FROM public.sale_items i
     WHERE i.sale_id = s.id;
    IF n_total > v_items - COALESCE(s.redemption_discount_usd, 0) + COALESCE(n_surcharge, 0) + 0.01 THEN
      RAISE EXCEPTION 'TOTAL_ABOVE_ITEMS';
    END IF;
  END IF;

  IF c_total AND COALESCE(s.cashea_initial_usd, 0) > n_total THEN
    RAISE EXCEPTION 'CASHEA_INITIAL_ABOVE_TOTAL';
  END IF;

  -- Pago dividido: métodos distintos y montos que cuadren con el total.
  IF n_method2 IS NOT NULL AND (c_method OR c_method2 OR c_amt1 OR c_amt2 OR c_total) THEN
    IF n_method2 = n_method THEN
      RAISE EXCEPTION 'SPLIT_SAME_METHOD';
    END IF;
    IF n_amt1 IS NULL OR n_amt2 IS NULL OR n_amt1 <= 0 OR n_amt2 <= 0
       OR ROUND(n_amt1 + n_amt2, 2) <> ROUND(n_total, 2) THEN
      RAISE EXCEPTION 'SPLIT_MISMATCH';
    END IF;
  END IF;

  -- Tasa y referencia.
  IF c_rate AND (n_rate IS NULL OR n_rate <= 0) THEN
    RAISE EXCEPTION 'INVALID_RATE';
  END IF;
  IF n_ref IS NOT NULL AND char_length(n_ref) > 50 THEN
    RAISE EXCEPTION 'REF_TOO_LONG';
  END IF;

  -- Cliente.
  IF c_customer THEN
    IF COALESCE(s.redemption_points, 0) > 0 THEN
      RAISE EXCEPTION 'CUSTOMER_REDEEMED';
    END IF;
    IF n_customer IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.customers
       WHERE document_id = n_customer AND store_id = s.store_id
    ) THEN
      RAISE EXCEPTION 'CUSTOMER_NOT_IN_STORE';
    END IF;
  END IF;

  -- Puntos y gasto del cliente (fiado y cambios no llegan aquí con estos campos).
  IF c_customer THEN
    IF s.customer_id IS NOT NULL THEN
      UPDATE public.customers
         SET total_spent   = GREATEST(COALESCE(total_spent, 0) - s.total_amount, 0),
             reward_points = GREATEST(COALESCE(reward_points, 0) - FLOOR(s.total_amount)::int, 0)
       WHERE document_id = s.customer_id AND store_id = s.store_id;
    END IF;
    IF n_customer IS NOT NULL THEN
      UPDATE public.customers
         SET total_spent   = COALESCE(total_spent, 0) + n_total,
             reward_points = COALESCE(reward_points, 0) + FLOOR(n_total)::int
       WHERE document_id = n_customer AND store_id = s.store_id;
    END IF;
  ELSIF c_total AND s.customer_id IS NOT NULL THEN
    UPDATE public.customers
       SET total_spent   = GREATEST(COALESCE(total_spent, 0) + (n_total - s.total_amount), 0),
           reward_points = GREATEST(COALESCE(reward_points, 0) + FLOOR(n_total)::int - FLOOR(s.total_amount)::int, 0)
     WHERE document_id = s.customer_id AND store_id = s.store_id;
  END IF;

  -- Antes y después, solo de lo que cambió.
  IF c_method    THEN v_before := v_before || jsonb_build_object('payment_method', s.payment_method);
                      v_after  := v_after  || jsonb_build_object('payment_method', n_method); END IF;
  IF c_method2   THEN v_before := v_before || jsonb_build_object('payment_method_2', s.payment_method_2);
                      v_after  := v_after  || jsonb_build_object('payment_method_2', n_method2); END IF;
  IF c_amt1      THEN v_before := v_before || jsonb_build_object('payment_amount_1', s.payment_amount_1);
                      v_after  := v_after  || jsonb_build_object('payment_amount_1', n_amt1); END IF;
  IF c_amt2      THEN v_before := v_before || jsonb_build_object('payment_amount_2', s.payment_amount_2);
                      v_after  := v_after  || jsonb_build_object('payment_amount_2', n_amt2); END IF;
  IF c_ref       THEN v_before := v_before || jsonb_build_object('payment_ref', s.payment_ref);
                      v_after  := v_after  || jsonb_build_object('payment_ref', n_ref); END IF;
  IF c_rate      THEN v_before := v_before || jsonb_build_object('bcv_rate', s.bcv_rate);
                      v_after  := v_after  || jsonb_build_object('bcv_rate', n_rate); END IF;
  IF c_customer  THEN v_before := v_before || jsonb_build_object('customer_id', s.customer_id);
                      v_after  := v_after  || jsonb_build_object('customer_id', n_customer); END IF;
  IF c_total     THEN v_before := v_before || jsonb_build_object('total_amount', s.total_amount);
                      v_after  := v_after  || jsonb_build_object('total_amount', n_total); END IF;
  IF c_surcharge THEN v_before := v_before || jsonb_build_object('punto_de_venta_surcharge_usd', s.punto_de_venta_surcharge_usd);
                      v_after  := v_after  || jsonb_build_object('punto_de_venta_surcharge_usd', n_surcharge); END IF;

  UPDATE public.sales
     SET payment_method               = n_method::public.payment_method_type,
         payment_method_2             = n_method2::public.payment_method_type,
         payment_amount_1             = n_amt1,
         payment_amount_2             = n_amt2,
         payment_ref                  = n_ref,
         bcv_rate                     = n_rate,
         customer_id                  = n_customer,
         total_amount                 = n_total,
         punto_de_venta_surcharge_usd = n_surcharge
   WHERE id = s.id;

  INSERT INTO public.sale_corrections (sale_id, store_id, corrected_by, reason, before, after)
  VALUES (s.id, s.store_id, v_uid, btrim(p_motivo), v_before, v_after);

  RETURN jsonb_build_object('sale_id', s.id, 'before', v_before, 'after', v_after);
END;
$$;

REVOKE ALL ON FUNCTION public.correct_sale(uuid, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.correct_sale(uuid, jsonb, text) TO authenticated;


-- ----------------------------------------------------------------------------
-- Verificación. Esperado: tabla = true, rls = true, politicas = 1,
-- funcion = true, cerrada_para_anon = true, cajero_no_escribe = true.
-- ----------------------------------------------------------------------------
SELECT
  to_regclass('public.sale_corrections') IS NOT NULL AS tabla,
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.sale_corrections'::regclass) AS rls,
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sale_corrections') AS politicas,
  to_regprocedure('public.correct_sale(uuid, jsonb, text)') IS NOT NULL AS funcion,
  NOT has_function_privilege('anon', 'public.correct_sale(uuid, jsonb, text)', 'EXECUTE') AS cerrada_para_anon,
  NOT has_table_privilege('authenticated', 'public.sale_corrections', 'INSERT') AS cajero_no_escribe;
