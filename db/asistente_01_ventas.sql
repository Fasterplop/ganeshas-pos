-- ============================================================================
-- Asistente (1): cuánto se vende de cada producto, qué pedir y qué no se vende.
--
-- POR QUÉ (pedido del dueño, 2026-12-10): buscar una línea («bolígrafo pro»)
-- y ver cuántos se vendieron, cuántos quedan y cuándo se acaba; tener la lista
-- de lo que conviene pedir, y preguntárselo a ChatGPT o a Gani (el chat del
-- POS). Las cuatro funciones de este archivo son la ÚNICA fuente de esas
-- cuentas: las usan la pantalla «Vendido y stock», el conector de ChatGPT
-- (/api/mcp) y Gani. Si una regla cambia, cambia aquí y cambia en los tres.
--
-- QUÉ CREA (solo lectura, no toca tablas):
--   ventas_por_producto(p_buscar, p_store_id, p_desde, p_hasta, p_limite)
--   que_pedir(p_store_id, p_ventana, p_horizonte, p_cubrir, p_limite)
--   sin_ventas(p_store_id, p_dias, p_limite)
--   resumen_ventas(p_store_id, p_desde, p_hasta, p_agrupar)
--
-- REGLAS DE LAS CUENTAS:
--   * «Vendidos» son unidades NETAS: las líneas devueltas en un cambio de
--     producto tienen cantidad negativa y restan (igual que Top Productos).
--   * Cuentan las ventas de la tienda pedida (sales.store_id). Con
--     p_store_id NULL, las de las dos tiendas, y el stock es la suma.
--   * El día es el de Caracas, nunca current_date (la base corre en UTC).
--   * Los productos rápidos (sin product_id) y los inactivos no entran.
--   * «Se acaba en» = stock / (vendidos ÷ días del período). Sin ventas en el
--     período no hay ritmo: queda NULL.
--
-- QUIÉN PUEDE: solo el dueño. Son SECURITY DEFINER (leen ventas de las dos
-- tiendas) y lo primero que hacen es comprobar el rol: un cajero que llame al
-- RPC con su sesión recibe NOT_AUTHORIZED aunque sepa el nombre. La
-- service_role (el servidor, para el conector de ChatGPT del dueño) no tiene
-- auth.uid() y pasa: ese conector ya exige un token del dueño.
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, después de
-- un respaldo. Idempotente (CREATE OR REPLACE). Va antes que el front.
--
-- PARA VOLVER ATRÁS:
--   DROP FUNCTION IF EXISTS public.ventas_por_producto(text, uuid, date, date, int);
--   DROP FUNCTION IF EXISTS public.que_pedir(uuid, int, int, int, int);
--   DROP FUNCTION IF EXISTS public.sin_ventas(uuid, int, int);
--   DROP FUNCTION IF EXISTS public.resumen_ventas(uuid, date, date, text);
--   DROP FUNCTION IF EXISTS public._asistente_solo_dueno();
--   DROP FUNCTION IF EXISTS public._asistente_patron(text);
--   DROP FUNCTION IF EXISTS public._asistente_norm(text);
-- El front degrada solo: la pantalla dice qué archivo falta.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- Ayudantes
-- ----------------------------------------------------------------------------

-- Corta si quien llama con sesión no es el dueño. Sin sesión (service_role)
-- pasa: la API anónima no puede llamar a estas funciones (ver GRANT abajo).
CREATE OR REPLACE FUNCTION public._asistente_solo_dueno()
RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND COALESCE(public.get_user_role(), '') <> 'owner' THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
END;
$$;

-- Minúsculas y sin tildes: «Bolígrafo» y «BOLIGRAFO» son lo mismo. Sin la
-- extensión unaccent (no está instalada en esta base), con translate.
CREATE OR REPLACE FUNCTION public._asistente_norm(p_texto text)
RETURNS text
LANGUAGE sql IMMUTABLE
AS $$
  SELECT translate(lower(COALESCE(p_texto, '')),
                   'áéíóúüàèìòùâêîôûäëïöñÁÉÍÓÚÜÀÈÌÒÙÑ',
                   'aeiouuaeiouaeiouaeionaeiouuaeioun');
$$;

-- «Bolígrafo  pro» -> '%boligrafo%pro%', para comparar con _asistente_norm
-- del nombre. Tolera espacios dobles (mismo criterio que ilikeWords en
-- src/lib/search.ts). Los comodines que escriba la persona (% y _) se toman
-- como texto.
CREATE OR REPLACE FUNCTION public._asistente_patron(p_buscar text)
RETURNS text
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_buscar IS NULL OR btrim(p_buscar) = '' THEN NULL
    ELSE '%' || regexp_replace(
                  replace(replace(replace(public._asistente_norm(btrim(p_buscar)), '\', '\\'), '%', '\%'), '_', '\_'),
                  '\s+', '%', 'g') || '%'
  END;
$$;


-- ----------------------------------------------------------------------------
-- 1. Vendidos y stock de los productos que coinciden con la búsqueda.
--    Sin búsqueda: los más vendidos del período.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ventas_por_producto(
  p_buscar   text,
  p_store_id uuid,
  p_desde    date,
  p_hasta    date,
  p_limite   int DEFAULT 50
)
RETURNS TABLE (
  product_id   uuid,
  nombre       text,
  codigo       text,
  talla        text,
  color        text,
  modelo       text,
  tienda_duena text,
  precio       numeric,
  vendidos     int,
  stock_aqui   int,
  stock_otra   int,
  por_dia      numeric,
  dias_alcanza numeric
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hoy    date := (now() AT TIME ZONE 'America/Caracas')::date;
  v_desde  date := COALESCE(p_desde, (now() AT TIME ZONE 'America/Caracas')::date - 29);
  v_hasta  date := COALESCE(p_hasta, (now() AT TIME ZONE 'America/Caracas')::date);
  v_dias   int;
  v_patron text := public._asistente_patron(p_buscar);
  v_limite int := LEAST(GREATEST(COALESCE(p_limite, 50), 1), 200);
BEGIN
  PERFORM public._asistente_solo_dueno();
  IF v_hasta > v_hoy THEN v_hasta := v_hoy; END IF;
  IF v_desde > v_hasta THEN RAISE EXCEPTION 'INVALID_PERIOD'; END IF;
  v_dias := v_hasta - v_desde + 1;

  RETURN QUERY
  WITH vend AS (
    SELECT si.product_id AS pid, SUM(si.quantity)::int AS qty
      FROM public.sale_items si
      JOIN public.sales s ON s.id = si.sale_id
     WHERE si.product_id IS NOT NULL
       AND (p_store_id IS NULL OR s.store_id = p_store_id)
       AND (s.created_at AT TIME ZONE 'America/Caracas')::date BETWEEN v_desde AND v_hasta
     GROUP BY si.product_id
  ),
  stk AS (
    SELECT ss.product_id AS pid,
           SUM(CASE WHEN p_store_id IS NULL OR ss.store_id = p_store_id THEN COALESCE(ss.stock, 0) ELSE 0 END)::int AS aqui,
           SUM(CASE WHEN p_store_id IS NOT NULL AND ss.store_id <> p_store_id THEN COALESCE(ss.stock, 0) ELSE 0 END)::int AS otra
      FROM public.store_stock ss
     GROUP BY ss.product_id
  ),
  cand AS (
    SELECT p.*
      FROM public.products p
     WHERE p.is_active IS NOT FALSE
       AND (v_patron IS NULL
            OR public._asistente_norm(p.name || ' ' || COALESCE(p.talla, '') || ' ' || COALESCE(p.color, '')) LIKE v_patron
            OR public._asistente_norm(p.sku_barcode) LIKE v_patron)
       -- Productos de esta tienda, o que esta tienda tiene o vendió.
       AND (p_store_id IS NULL
            OR p.owner_store_id = p_store_id
            OR EXISTS (SELECT 1 FROM public.store_stock x
                        WHERE x.product_id = p.id AND x.store_id = p_store_id AND x.stock > 0)
            OR EXISTS (SELECT 1 FROM vend v WHERE v.pid = p.id))
       -- Sin búsqueda, solo lo que se vendió (el ranking).
       AND (v_patron IS NOT NULL OR EXISTS (SELECT 1 FROM vend v WHERE v.pid = p.id AND v.qty > 0))
  )
  SELECT c.id,
         regexp_replace(btrim(c.name), '\s+', ' ', 'g'),
         c.sku_barcode::text,
         c.talla,
         c.color,
         g.name,
         st.name,
         public.effective_product_price(c.id),
         COALESCE(v.qty, 0),
         COALESCE(k.aqui, 0),
         COALESCE(k.otra, 0),
         ROUND(COALESCE(v.qty, 0)::numeric / v_dias, 2),
         CASE WHEN COALESCE(v.qty, 0) > 0
              THEN ROUND(GREATEST(COALESCE(k.aqui, 0), 0) / (v.qty::numeric / v_dias), 1)
         END
    FROM cand c
    LEFT JOIN vend v ON v.pid = c.id
    LEFT JOIN stk k ON k.pid = c.id
    LEFT JOIN public.product_groups g ON g.id = c.parent_group_id
    LEFT JOIN public.stores st ON st.id = c.owner_store_id
   ORDER BY COALESCE(v.qty, 0) DESC, c.name, c.talla NULLS FIRST, c.color NULLS FIRST
   LIMIT v_limite;
END;
$$;


-- ----------------------------------------------------------------------------
-- 2. Qué pedir: lo que al ritmo de las últimas p_ventana días se acaba en
--    p_horizonte días o menos, y cuánto pedir para cubrir p_cubrir días.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.que_pedir(
  p_store_id  uuid,
  p_ventana   int DEFAULT 30,
  p_horizonte int DEFAULT 15,
  p_cubrir    int DEFAULT 30,
  p_limite    int DEFAULT 100
)
RETURNS TABLE (
  product_id   uuid,
  nombre       text,
  codigo       text,
  talla        text,
  color        text,
  modelo       text,
  vendidos     int,
  stock_aqui   int,
  stock_otra   int,
  por_semana   numeric,
  dias_alcanza numeric,
  pedir        int
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hoy       date := (now() AT TIME ZONE 'America/Caracas')::date;
  v_ventana   int := LEAST(GREATEST(COALESCE(p_ventana, 30), 7), 365);
  v_horizonte int := LEAST(GREATEST(COALESCE(p_horizonte, 15), 1), 180);
  v_cubrir    int := LEAST(GREATEST(COALESCE(p_cubrir, 30), 1), 365);
  v_limite    int := LEAST(GREATEST(COALESCE(p_limite, 100), 1), 300);
BEGIN
  PERFORM public._asistente_solo_dueno();
  IF p_store_id IS NULL THEN RAISE EXCEPTION 'STORE_REQUIRED'; END IF;

  RETURN QUERY
  WITH vend AS (
    SELECT si.product_id AS pid, SUM(si.quantity)::int AS qty
      FROM public.sale_items si
      JOIN public.sales s ON s.id = si.sale_id
     WHERE si.product_id IS NOT NULL
       AND s.store_id = p_store_id
       AND (s.created_at AT TIME ZONE 'America/Caracas')::date > v_hoy - v_ventana
     GROUP BY si.product_id
    HAVING SUM(si.quantity) > 0
  ),
  base AS (
    SELECT p.id, p.name, p.sku_barcode, p.talla, p.color, p.parent_group_id,
           v.qty,
           GREATEST(COALESCE((SELECT x.stock FROM public.store_stock x
                               WHERE x.product_id = p.id AND x.store_id = p_store_id), 0), 0) AS aqui,
           COALESCE((SELECT SUM(GREATEST(COALESCE(x.stock, 0), 0)) FROM public.store_stock x
                      WHERE x.product_id = p.id AND x.store_id <> p_store_id), 0)::int AS otra,
           v.qty::numeric / v_ventana AS ritmo
      FROM vend v
      JOIN public.products p ON p.id = v.pid
     WHERE p.is_active IS NOT FALSE
  )
  SELECT b.id,
         regexp_replace(btrim(b.name), '\s+', ' ', 'g'),
         b.sku_barcode::text,
         b.talla,
         b.color,
         g.name,
         b.qty,
         b.aqui::int,
         b.otra,
         ROUND(b.ritmo * 7, 1),
         ROUND(b.aqui / b.ritmo, 1),
         GREATEST(CEIL(b.ritmo * v_cubrir - b.aqui), 0)::int
    FROM base b
    LEFT JOIN public.product_groups g ON g.id = b.parent_group_id
   WHERE b.aqui / b.ritmo <= v_horizonte
   ORDER BY b.aqui / b.ritmo, b.qty DESC, b.name
   LIMIT v_limite;
END;
$$;


-- ----------------------------------------------------------------------------
-- 3. Sin ventas: productos con stock en la tienda que no se venden desde hace
--    p_dias días (y que ya existían entonces: uno de la semana pasada no
--    cuenta). «total» repite en cada fila cuántos son en total, aunque la
--    lista venga cortada por p_limite.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sin_ventas(
  p_store_id uuid,
  p_dias     int DEFAULT 60,
  p_limite   int DEFAULT 200
)
RETURNS TABLE (
  product_id   uuid,
  nombre       text,
  codigo       text,
  talla        text,
  color        text,
  modelo       text,
  stock_aqui   int,
  precio       numeric,
  ultima_venta date,
  creado       date,
  total        int
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hoy    date := (now() AT TIME ZONE 'America/Caracas')::date;
  v_dias   int := LEAST(GREATEST(COALESCE(p_dias, 60), 7), 365);
  v_limite int := LEAST(GREATEST(COALESCE(p_limite, 200), 1), 500);
BEGIN
  PERFORM public._asistente_solo_dueno();
  IF p_store_id IS NULL THEN RAISE EXCEPTION 'STORE_REQUIRED'; END IF;

  RETURN QUERY
  WITH ult AS (
    SELECT si.product_id AS pid,
           MAX((s.created_at AT TIME ZONE 'America/Caracas')::date) AS dia
      FROM public.sale_items si
      JOIN public.sales s ON s.id = si.sale_id
     WHERE si.product_id IS NOT NULL
       AND si.quantity > 0
       AND s.store_id = p_store_id
     GROUP BY si.product_id
  ),
  lista AS (
    SELECT p.id, p.name, p.sku_barcode, p.talla, p.color, p.parent_group_id,
           x.stock, u.dia, (p.created_at AT TIME ZONE 'America/Caracas')::date AS creado
      FROM public.products p
      JOIN public.store_stock x ON x.product_id = p.id AND x.store_id = p_store_id
      LEFT JOIN ult u ON u.pid = p.id
     WHERE p.is_active IS NOT FALSE
       AND x.stock > 0
       AND (u.dia IS NULL OR u.dia <= v_hoy - v_dias)
       AND (p.created_at IS NULL OR (p.created_at AT TIME ZONE 'America/Caracas')::date <= v_hoy - v_dias)
  )
  SELECT l.id,
         regexp_replace(btrim(l.name), '\s+', ' ', 'g'),
         l.sku_barcode::text,
         l.talla,
         l.color,
         g.name,
         l.stock::int,
         public.effective_product_price(l.id),
         l.dia,
         l.creado,
         (COUNT(*) OVER ())::int
    FROM lista l
    LEFT JOIN public.product_groups g ON g.id = l.parent_group_id
   ORDER BY l.stock DESC, l.name
   LIMIT v_limite;
END;
$$;


-- ----------------------------------------------------------------------------
-- 4. Resumen de ventas por día o por mes, por tienda.
--    total_usd suma lo cobrado: las ventas, la diferencia pagada en los
--    cambios y los fiados (aunque todavía se deban). unidades es neto.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resumen_ventas(
  p_store_id uuid,
  p_desde    date,
  p_hasta    date,
  p_agrupar  text DEFAULT 'dia'
)
RETURNS TABLE (
  periodo   date,
  tienda    text,
  ventas    int,
  cambios   int,
  total_usd numeric,
  unidades  int
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hoy   date := (now() AT TIME ZONE 'America/Caracas')::date;
  v_desde date := COALESCE(p_desde, date_trunc('month', (now() AT TIME ZONE 'America/Caracas'))::date);
  v_hasta date := LEAST(COALESCE(p_hasta, (now() AT TIME ZONE 'America/Caracas')::date),
                        (now() AT TIME ZONE 'America/Caracas')::date);
  v_mes   boolean := lower(COALESCE(p_agrupar, 'dia')) = 'mes';
BEGIN
  PERFORM public._asistente_solo_dueno();
  IF v_desde > v_hasta THEN RAISE EXCEPTION 'INVALID_PERIOD'; END IF;
  IF v_hasta - v_desde > 731 THEN RAISE EXCEPTION 'PERIOD_TOO_LONG'; END IF;

  RETURN QUERY
  WITH s AS (
    SELECT x.id, x.store_id, x.kind, x.total_amount,
           CASE WHEN v_mes
                THEN date_trunc('month', (x.created_at AT TIME ZONE 'America/Caracas'))::date
                ELSE (x.created_at AT TIME ZONE 'America/Caracas')::date END AS per
      FROM public.sales x
     WHERE (p_store_id IS NULL OR x.store_id = p_store_id)
       AND (x.created_at AT TIME ZONE 'America/Caracas')::date BETWEEN v_desde AND v_hasta
  ),
  u AS (
    SELECT si.sale_id, SUM(si.quantity)::int AS q
      FROM public.sale_items si
     WHERE si.sale_id IN (SELECT id FROM s)
     GROUP BY si.sale_id
  )
  SELECT s.per,
         st.name,
         (COUNT(*) FILTER (WHERE s.kind = 'sale'))::int,
         (COUNT(*) FILTER (WHERE s.kind = 'exchange'))::int,
         ROUND(SUM(s.total_amount), 2),
         COALESCE(SUM(u.q), 0)::int
    FROM s
    JOIN public.stores st ON st.id = s.store_id
    LEFT JOIN u ON u.sale_id = s.id
   GROUP BY s.per, st.name
   ORDER BY s.per, st.name;
END;
$$;


-- ----------------------------------------------------------------------------
-- Permisos: nunca la API anónima. El rol se comprueba adentro.
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._asistente_solo_dueno() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._asistente_patron(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._asistente_norm(text) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.ventas_por_producto(text, uuid, date, date, int) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.que_pedir(uuid, int, int, int, int) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sin_ventas(uuid, int, int) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.resumen_ventas(uuid, date, date, text) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.ventas_por_producto(text, uuid, date, date, int) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.que_pedir(uuid, int, int, int, int) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sin_ventas(uuid, int, int) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resumen_ventas(uuid, date, date, text) TO authenticated, service_role;


-- ----------------------------------------------------------------------------
-- Verificación. Esperado: las cuatro en true y cerradas_para_anon = true.
-- ----------------------------------------------------------------------------
SELECT
  to_regprocedure('public.ventas_por_producto(text, uuid, date, date, int)') IS NOT NULL AS ventas_por_producto,
  to_regprocedure('public.que_pedir(uuid, int, int, int, int)') IS NOT NULL AS que_pedir,
  to_regprocedure('public.sin_ventas(uuid, int, int)') IS NOT NULL AS sin_ventas,
  to_regprocedure('public.resumen_ventas(uuid, date, date, text)') IS NOT NULL AS resumen_ventas,
  NOT (   has_function_privilege('anon', 'public.ventas_por_producto(text, uuid, date, date, int)', 'EXECUTE')
       OR has_function_privilege('anon', 'public.que_pedir(uuid, int, int, int, int)', 'EXECUTE')
       OR has_function_privilege('anon', 'public.sin_ventas(uuid, int, int)', 'EXECUTE')
       OR has_function_privilege('anon', 'public.resumen_ventas(uuid, date, date, text)', 'EXECUTE')) AS cerradas_para_anon;
