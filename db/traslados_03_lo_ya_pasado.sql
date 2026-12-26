-- ============================================================================
-- Traslados (3): lo que ya se había pasado antes también queda en la tienda
-- donde está. Cambio de DATOS, de una sola vez.
--
-- POR QUÉ (decisión del dueño, 2026-12-26): traslados_02 cambia lo que se envíe
-- de ahora en adelante. Lo de antes seguía como «De Tienda de…», sin lápiz.
--
-- QUÉ HACE: cada producto activo con unidades en la tienda que NO es su dueña
-- pasa a ser de la tienda donde están, con las reglas de traslados_02:
--   * si en su tienda no queda ninguna, el mismo producto cambia de tienda;
--   * si quedan (o su conteo está en negativo), nace una copia propia con código
--     nuevo y el mismo precio, y las unidades pasan a ella. La etiqueta pegada
--     sigue sirviendo en la caja.
-- El historial de esos envíos apunta al producto nuevo. No crea ni borra unidades.
--
-- QUÉ NO TOCA: lo de un envío que todavía no se confirmó (cambia al confirmarlo),
-- lo que está en 0 (queda como constancia de lo vendido) y los −1 de ventas
-- cruzadas viejas (se revisan uno por uno).
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, con las tiendas
-- cerradas, después de un respaldo y de traslados_02. Cuántos productos son lo dice
-- «ya_pasado» en la verificación de traslados_02. Correrlo otra vez no repite nada.
--
-- PARA VOLVER ATRÁS: no hay un «deshacer» automático. Con el respaldo se sabe de
-- quién era cada uno; un producto suelto se regresa con ✏️ «Pasar a otra tienda» o
-- con un traslado.
-- ============================================================================

SET lock_timeout = '5s';

DROP TABLE IF EXISTS pg_temp.traslados_03;
CREATE TEMP TABLE traslados_03 (
  tienda text, codigo text, nombre text, como text, codigo_nuevo text, unidades integer, suma_antes bigint
);

DO $$
DECLARE
  r        record;
  v_sum    bigint;
  v_target uuid;
  v_kind   text;
  v_new    boolean;
BEGIN
  SELECT SUM(stock) INTO v_sum FROM public.store_stock;

  PERFORM 1 FROM public.product_groups WHERE id IN (
      SELECT p.parent_group_id FROM public.products p
        JOIN public.store_stock st ON st.product_id = p.id AND st.store_id <> p.owner_store_id
       WHERE p.is_active AND st.stock > 0)
    ORDER BY id FOR UPDATE;

  FOR r IN
    SELECT p.id, p.sku_barcode, p.name, p.owner_store_id, p.parent_group_id, st.store_id, st.stock, s.name AS tienda
      FROM public.products p
      JOIN public.store_stock st ON st.product_id = p.id AND st.store_id <> p.owner_store_id
      JOIN public.stores s ON s.id = st.store_id
     WHERE p.is_active AND s.is_active AND st.stock > 0
       AND NOT EXISTS (
         SELECT 1 FROM public.store_shipment_items si JOIN public.store_shipments h ON h.id = si.shipment_id
          WHERE si.product_id = p.id AND h.status = 'pendiente')
     ORDER BY p.id
  LOOP
    SELECT o_target, o_kind, o_created INTO v_target, v_kind, v_new
      FROM public._traslado_hacer_propio(r.id, r.owner_store_id, r.store_id,
             public._traslado_modelo_propio(r.parent_group_id, r.store_id, '-infinity', NULL),
             '-infinity', NULL);

    UPDATE public.store_shipment_items si
       SET target_product_id = v_target, match = v_kind
      FROM public.store_shipments h
     WHERE h.id = si.shipment_id AND h.to_store_id = r.store_id AND h.status <> 'deshecho'
       AND si.product_id = r.id AND si.match = 'origen' AND si.quantity > si.missing;

    INSERT INTO traslados_03
    SELECT r.tienda, r.sku_barcode, r.name, v_kind, NULLIF(p.sku_barcode, r.sku_barcode), r.stock, v_sum
      FROM public.products p WHERE p.id = v_target;
  END LOOP;

  IF (SELECT SUM(stock) FROM public.store_stock) IS DISTINCT FROM v_sum THEN
    RAISE EXCEPTION 'La suma de unidades cambió: no se aplicó nada.';
  END IF;
END $$;

-- ============================================================================
-- VERIFICACIÓN. Tiene que dar: suma_igual = true y siguen_ajenos = 0 (o los de un
-- envío sin confirmar). «productos» es la lista de lo que cambió: conviene
-- guardarla (tiene datos del negocio: no se sube al repositorio).
-- ============================================================================
SELECT jsonb_pretty(jsonb_build_object(
  'suma_igual', COALESCE((SELECT MAX(suma_antes) FROM traslados_03) = (SELECT SUM(stock) FROM public.store_stock), true),
  'siguen_ajenos', (SELECT COUNT(*) FROM public.products p
                      JOIN public.store_stock st ON st.product_id = p.id AND st.store_id <> p.owner_store_id
                     WHERE p.is_active AND st.stock > 0),
  'cambiaron_de_tienda', (SELECT COUNT(*) FROM traslados_03 WHERE como = 'paso'),
  'con_copia_propia', (SELECT COUNT(*) FROM traslados_03 WHERE como = 'copia'),
  'productos', (SELECT jsonb_agg(to_jsonb(x) - 'suma_antes' ORDER BY x.tienda, x.nombre) FROM traslados_03 x)
)) AS verificacion;
