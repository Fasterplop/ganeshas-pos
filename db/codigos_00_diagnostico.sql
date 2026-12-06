-- ============================================================================
-- Códigos (0): diagnóstico. SOLO LECTURA: no cambia nada.
--
-- Lista los números de código que usa más de un producto con distinto prefijo
-- (p. ej. ROP-123456 y JUG-123456). El mismo código entero no se puede
-- repetir (products.sku_barcode es UNIQUE); el número sí se podía, hasta
-- db/codigos_01_sin_repetir.sql y src/lib/autoSku.ts.
--
-- Una fila por número repetido:
--   numero, codigos, productos (tienda dueña: nombre · talla color; «(eliminado)»
--   si está dado de baja), activos (cuántos siguen en el inventario) y
--   numeros_repetidos_en_total (el mismo valor en todas las filas).
-- Sin filas: no hay ninguno repetido.
--
-- CÓMO USAR: pegarlo en el SQL Editor de Supabase y exportar el resultado.
-- El resultado tiene nombres de productos: no se sube al repositorio.
-- ============================================================================

WITH codigos AS (
  SELECT p.sku_barcode,
         substring(p.sku_barcode FROM '^[A-Za-z]+-([0-9]+)$') AS numero,
         p.name,
         NULLIF(concat_ws(' ', NULLIF(btrim(p.talla), ''), NULLIF(btrim(p.color), '')), '') AS variante,
         COALESCE(p.is_active, false) AS activo,
         COALESCE(s.name, 'sin tienda') AS tienda
    FROM public.products p
    LEFT JOIN public.stores s ON s.id = p.owner_store_id
),
repetidos AS (
  SELECT numero
    FROM codigos
   WHERE numero IS NOT NULL
   GROUP BY numero
  HAVING COUNT(*) > 1
)
SELECT c.numero,
       string_agg(c.sku_barcode, ' / ' ORDER BY c.sku_barcode) AS codigos,
       string_agg(c.tienda || ': ' || c.name
                  || COALESCE(' · ' || c.variante, '')
                  || CASE WHEN c.activo THEN '' ELSE ' (eliminado)' END,
                  ' / ' ORDER BY c.sku_barcode) AS productos,
       COUNT(*) FILTER (WHERE c.activo) AS activos,
       COUNT(*) OVER () AS numeros_repetidos_en_total
  FROM codigos c
  JOIN repetidos r USING (numero)
 GROUP BY c.numero
 ORDER BY activos DESC, c.numero;
