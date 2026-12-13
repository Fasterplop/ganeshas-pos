-- ============================================================================
-- Buscar venta (1): escanear un producto y ver todas las ventas donde se
-- vendió, para hacer un cambio sin buscar el historial fecha por fecha.
--
-- POR QUÉ (pedido del dueño, 2026-12-13): para un cambio de producto, la
-- cajera tenía que revisar el historial día por día hasta dar con la venta
-- (sobre todo en las ventas a consumidor final, que no se encuentran por
-- cédula). Ahora escanea el producto que trae el cliente (o varios) y salen
-- las ventas completas, con el botón de cambio de siempre. El dueño decide en
-- Usuarios qué cajeros y vendedores tienen la sección.
--
-- QUÉ CREA O CAMBIA:
--   1. profiles.can_buscar_venta: el permiso. Nace apagado para todos; el
--      dueño lo enciende en Usuarios (cajeros y vendedores). El dueño no lo
--      necesita: siempre puede.
--   2. profiles_perm_guard (vivía en db/precios_bajar_01.sql): protege también
--      can_buscar_venta. Solo el dueño (o el service role, que es lo que usa
--      Usuarios) lo enciende. Desde ahora vive en este archivo; en el de antes
--      queda una nota que apunta aquí. El trigger ya existe: no se recrea.
--   3. Índice sale_items(product_id): hasta hoy no había índice por producto.
--   4. buscar_ventas_por_producto(p_store_id, p_product_ids, p_periodo,
--      p_cliente, p_limite, p_desde): las ventas de una tienda que tienen
--      alguno de esos productos (solo lectura).
--
-- REGLAS DE LA BÚSQUEDA:
--   * Cuentan las líneas con cantidad > 0: las de una venta y las nuevas de un
--     cambio (un cambio también se puede cambiar). Las devueltas (cantidad
--     negativa) no.
--   * Primero las ventas que tienen más de los productos escaneados; entre
--     ellas, la más reciente primero. `coincidencias` dice cuántos tiene.
--   * p_periodo: 'todas', 'este_mes', 'mes_pasado' o 'antes' (de antes del mes
--     pasado). El mes es el de Caracas, nunca current_date (la base corre en
--     UTC).
--   * p_cliente: si trae 3 dígitos o más, busca esos dígitos en la cédula de
--     la venta; además busca todas las palabras en el nombre del cliente (sin
--     tildes ni mayúsculas).
--   * Entre 1 y 10 productos; si no, INVALID_ARGUMENTS. Hasta 100 por página.
--   * `total` es cuántas ventas hay en total (para el «Ver más»).
--
-- QUIÉN PUEDE: el dueño, en cualquier tienda; un cajero o vendedor activo con
-- can_buscar_venta, solo en su tienda. Cualquier otro (o una llamada sin
-- sesión) recibe NOT_AUTHORIZED. La API anónima no puede ni llamarla.
--
-- ERRORES (el front los traduce en src/lib/buscarVenta.ts):
--   NOT_AUTHORIZED, INVALID_ARGUMENTS, PERMISSION_CHANGE_NOT_ALLOWED (guard).
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, con las
-- tiendas cerradas y después de un respaldo. Pide candados breves sobre
-- profiles y sale_items; el lock_timeout hace que se rinda en vez de encolar
-- la caja. Es idempotente: se puede volver a correr. Va antes que el front.
--
-- PARA VOLVER ATRÁS:
--   * Apagarlo basta para casi todo: en Usuarios, «No». O, para todos a la vez:
--       UPDATE public.profiles SET can_buscar_venta = false;
--   * Quitarlo del todo, EN ESTE ORDEN (la función del guard nombra la
--     columna: si se borra primero la columna, todo cambio de perfil falla):
--       1. Volver a crear profiles_perm_guard como estaba en el commit d850da0
--          (git show d850da0:db/precios_bajar_01.sql, solo la función).
--       2. DROP FUNCTION IF EXISTS public.buscar_ventas_por_producto(uuid, uuid[], text, text, int, int);
--          ALTER TABLE public.profiles DROP COLUMN IF EXISTS can_buscar_venta;
--          NOTIFY pgrst, 'reload schema';
--     El índice se puede dejar: no estorba.
-- El front degrada solo: sin este SQL, la pantalla dice qué archivo falta y
-- Usuarios no muestra la columna.
-- ============================================================================

SET lock_timeout = '5s';

-- ----------------------------------------------------------------------------
-- 1. El permiso.
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS can_buscar_venta boolean NOT NULL DEFAULT false;

-- ----------------------------------------------------------------------------
-- 2. Nadie se da a sí mismo los permisos. El trigger profiles_perm_guard ya
--    existe (db/novedades_01_…sql) y usa esta función: no hace falta volver a
--    crearlo.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.profiles_perm_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.can_raise_prices IS NOT DISTINCT FROM OLD.can_raise_prices
     AND NEW.can_lower_prices IS NOT DISTINCT FROM OLD.can_lower_prices
     AND NEW.phone_simple_mode IS NOT DISTINCT FROM OLD.phone_simple_mode
     AND NEW.can_fiar IS NOT DISTINCT FROM OLD.can_fiar
     AND NEW.can_buscar_venta IS NOT DISTINCT FROM OLD.can_buscar_venta THEN
    RETURN NEW;
  END IF;
  -- Usuarios (service role) y SQL Editor.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role::text = 'owner') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'PERMISSION_CHANGE_NOT_ALLOWED';
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Índice para buscar las líneas de un producto.
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS sale_items_product_id_idx
  ON public.sale_items (product_id)
  WHERE product_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 4. Las ventas de una tienda que tienen alguno de los productos.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.buscar_ventas_por_producto(
  p_store_id    uuid,
  p_product_ids uuid[],
  p_periodo     text DEFAULT 'todas',
  p_cliente     text DEFAULT NULL,
  p_limite      int  DEFAULT 30,
  p_desde       int  DEFAULT 0
)
RETURNS TABLE (sale_id uuid, created_at timestamptz, coincidencias int, total bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_uid      uuid := auth.uid();
  v_role     text;
  v_activo   boolean;
  v_permiso  boolean;
  v_tienda   uuid;
  v_ids      uuid[];
  v_periodo  text := COALESCE(NULLIF(btrim(p_periodo), ''), 'todas');
  v_limite   int  := LEAST(GREATEST(COALESCE(p_limite, 30), 1), 100);
  v_desde    int  := GREATEST(COALESCE(p_desde, 0), 0);
  -- Inicio del mes en curso y del mes pasado, en Caracas.
  v_mes      timestamptz := date_trunc('month', now() AT TIME ZONE 'America/Caracas') AT TIME ZONE 'America/Caracas';
  v_mes_ant  timestamptz := (date_trunc('month', now() AT TIME ZONE 'America/Caracas') - interval '1 month') AT TIME ZONE 'America/Caracas';
  v_cliente  text;
  v_palabras text[];
  v_digitos  text;
BEGIN
  -- Quién llama.
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
  SELECT p.role::text, COALESCE(p.is_active, true), p.can_buscar_venta, p.assigned_store_id
    INTO v_role, v_activo, v_permiso, v_tienda
    FROM public.profiles p
   WHERE p.id = v_uid;
  IF v_role IS NULL OR NOT v_activo THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
  IF v_role <> 'owner'
     AND (v_role NOT IN ('cashier', 'vendedor')
          OR NOT v_permiso
          OR v_tienda IS DISTINCT FROM p_store_id) THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;

  -- Qué pide.
  SELECT array_agg(DISTINCT x) INTO v_ids
    FROM unnest(p_product_ids) AS x
   WHERE x IS NOT NULL;
  IF p_store_id IS NULL
     OR v_ids IS NULL
     OR cardinality(v_ids) > 10
     OR v_periodo NOT IN ('todas', 'este_mes', 'mes_pasado', 'antes') THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  -- Cliente: minúsculas y sin tildes (no está la extensión unaccent).
  v_cliente := translate(lower(btrim(COALESCE(p_cliente, ''))),
                         'áéíóúüàèìòùâêîôûäëïöñ',
                         'aeiouuaeiouaeiouaeion');
  IF v_cliente = '' THEN
    v_cliente := NULL;
  ELSE
    v_palabras := regexp_split_to_array(v_cliente, '\s+');
    v_digitos  := regexp_replace(v_cliente, '\D', '', 'g');
    IF length(v_digitos) < 3 THEN
      v_digitos := NULL;
    END IF;
  END IF;

  RETURN QUERY
  WITH m AS (
    SELECT si.sale_id, COUNT(DISTINCT si.product_id)::int AS coincidencias
      FROM public.sale_items si
     WHERE si.product_id = ANY (v_ids)
       AND si.quantity > 0
     GROUP BY si.sale_id
  )
  SELECT s.id, s.created_at, m.coincidencias, COUNT(*) OVER ()
    FROM m
    JOIN public.sales s ON s.id = m.sale_id
    LEFT JOIN public.customers c
           ON c.document_id = s.customer_id AND c.store_id = s.store_id
   WHERE s.store_id = p_store_id
     AND (   v_periodo = 'todas'
          OR (v_periodo = 'este_mes'   AND s.created_at >= v_mes)
          OR (v_periodo = 'mes_pasado' AND s.created_at >= v_mes_ant AND s.created_at < v_mes)
          OR (v_periodo = 'antes'      AND s.created_at < v_mes_ant))
     AND (   v_cliente IS NULL
          OR (v_digitos IS NOT NULL
              AND regexp_replace(COALESCE(s.customer_id, ''), '\D', '', 'g') LIKE '%' || v_digitos || '%')
          OR (c.full_name IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM unnest(v_palabras) AS w
                 WHERE translate(lower(c.full_name),
                                 'áéíóúüàèìòùâêîôûäëïöñ',
                                 'aeiouuaeiouaeiouaeion') NOT LIKE '%' || w || '%')))
   ORDER BY m.coincidencias DESC, s.created_at DESC, s.id
   LIMIT v_limite OFFSET v_desde;
END;
$$;

-- Nunca la API anónima. El rol y la tienda se comprueban adentro.
REVOKE ALL ON FUNCTION public.buscar_ventas_por_producto(uuid, uuid[], text, text, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_ventas_por_producto(uuid, uuid[], text, text, int, int) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- ----------------------------------------------------------------------------
-- 5. Verificación. Esperado: columna = 1, con_permiso = 0 (la primera vez) y
--    guard_protege, trigger_permisos, indice, rpc y permisos_rpc en true.
-- ----------------------------------------------------------------------------
SELECT
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles'
      AND column_name = 'can_buscar_venta')                                                   AS columna,
  (SELECT COUNT(*) FROM public.profiles WHERE can_buscar_venta)                               AS con_permiso,
  (SELECT prosrc LIKE '%can_buscar_venta%' AND prosrc LIKE '%can_lower_prices%'
     FROM pg_proc WHERE oid = 'public.profiles_perm_guard()'::regprocedure)                   AS guard_protege,
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'profiles_perm_guard' AND NOT tgisinternal) AS trigger_permisos,
  to_regclass('public.sale_items_product_id_idx') IS NOT NULL                                 AS indice,
  (SELECT prosecdef FROM pg_proc
    WHERE oid = 'public.buscar_ventas_por_producto(uuid, uuid[], text, text, int, int)'::regprocedure) AS rpc,
  (    has_function_privilege('authenticated', 'public.buscar_ventas_por_producto(uuid, uuid[], text, text, int, int)', 'EXECUTE')
   AND NOT has_function_privilege('anon', 'public.buscar_ventas_por_producto(uuid, uuid[], text, text, int, int)', 'EXECUTE')) AS permisos_rpc;
