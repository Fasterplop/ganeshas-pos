-- ============================================================================
-- Inventario (0): DIAGNÓSTICO del «Costo del inventario». Solo lee, no cambia
-- nada.
--
-- POR QUÉ (2026-12-26): el dueño vio subir de golpe el costo del inventario y
-- quiere saber si es un error. Ese número es precio × stock de la tienda que
-- se está viendo, y no queda historial de los cambios de stock: con esto se ve
-- cuánto da hoy, qué productos pesan más y qué entró o cambió de precio desde
-- una fecha, para compararlo con un respaldo.
--
-- QUÉ DEVUELVE (un solo JSON):
--   * totales: por tienda, con la misma fórmula que la tarjeta del inventario
--     (lo propio activo, más lo de la otra tienda con unidades aquí).
--   * por_categoria: lo mismo, partido por categoría.
--   * mas_valor: los 30 productos que más suman. Un stock o un precio mal
--     escrito sale aquí arriba.
--   * nuevos, precios, vendido, traslados: lo que pasó desde la fecha.
--
-- CÓMO CORRERLO: en el SQL Editor de Supabase, el archivo ENTERO, a cualquier
-- hora (es una lectura corta). Para otra fecha, cambiarla en «desde». El
-- resultado tiene cifras del negocio: no se sube al repositorio.
-- PARA VOLVER ATRÁS: nada que deshacer.
-- ============================================================================
WITH desde AS (
  -- La hora del último respaldo de la base.
  SELECT timestamptz '2026-12-23 01:19:00+00' AS t
),
filas AS (
  SELECT s.name AS tienda, p.id, p.sku_barcode, p.name, p.talla, p.color, p.category::text AS categoria,
         p.price, COALESCE(st.stock, 0) AS stock, p.price * COALESCE(st.stock, 0) AS valor,
         p.created_at, p.owner_store_id = st.store_id AS propio
    FROM public.products p
    JOIN public.store_stock st ON st.product_id = p.id
    JOIN public.stores s ON s.id = st.store_id
   WHERE p.is_active
     AND (p.owner_store_id = st.store_id OR st.stock > 0)
)
SELECT jsonb_pretty(jsonb_build_object(
  'hora', to_char(now() AT TIME ZONE 'America/Caracas', 'YYYY-MM-DD HH24:MI'),
  'totales', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.tienda) FROM (
      SELECT tienda, COUNT(*) AS productos, SUM(stock) AS unidades, ROUND(SUM(valor), 2) AS valor
        FROM filas GROUP BY tienda) x),
  'por_categoria', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.tienda, x.valor DESC) FROM (
      SELECT tienda, categoria, SUM(stock) AS unidades, ROUND(SUM(valor)) AS valor
        FROM filas GROUP BY tienda, categoria) x),
  'mas_valor', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.valor DESC) FROM (
      SELECT tienda, sku_barcode AS codigo, name AS nombre, talla, price AS precio, stock, ROUND(valor) AS valor
        FROM filas ORDER BY valor DESC LIMIT 30) x),
  'nuevos', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.valor DESC) FROM (
      SELECT f.tienda, COUNT(*) AS productos, SUM(f.stock) AS unidades, ROUND(SUM(f.valor)) AS valor,
             ROUND(MAX(f.valor)) AS el_mayor
        FROM filas f, desde d WHERE f.propio AND f.created_at > d.t GROUP BY f.tienda) x),
  'precios', (SELECT jsonb_build_object(
      'cambios_de_cajeras', COUNT(*),
      'efecto_en_el_valor', ROUND(COALESCE(SUM((c.new_price - c.old_price) * COALESCE(st.stock, 0)), 0)))
        FROM public.price_changes c
        CROSS JOIN desde d
        JOIN public.products p ON p.id = c.product_id
        LEFT JOIN public.store_stock st ON st.product_id = p.id AND st.store_id = p.owner_store_id
       WHERE c.created_at > d.t),
  'ajustes_masivos', (SELECT COUNT(*) FROM public.price_adjustments a, desde d WHERE a.created_at > d.t),
  'vendido', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.tienda) FROM (
      SELECT s.name AS tienda, SUM(si.quantity) AS unidades, ROUND(SUM(p.price * si.quantity)) AS valor
        FROM public.sale_items si
        JOIN public.sales sa ON sa.id = si.sale_id
        JOIN public.stores s ON s.id = sa.store_id
        JOIN public.products p ON p.id = si.product_id
        CROSS JOIN desde d
       WHERE sa.created_at > d.t GROUP BY s.name) x),
  'traslados', (SELECT jsonb_build_object('envios', COUNT(*), 'piezas', COALESCE(SUM(h.pieces), 0))
                  FROM public.store_shipments h, desde d WHERE h.created_at > d.t)
)) AS diagnostico;
