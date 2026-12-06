-- ============================================================================
-- Códigos (1): el número de un código nuevo no se repite en la otra tienda.
--
-- POR QUÉ (lo notó el dueño el 2026-12-06): los códigos automáticos son
-- PREFIJO-6 dígitos (ROP-475567, JUG-…). El número se sorteaba mirando solo
-- los códigos con el MISMO prefijo, así que podían convivir ROP-123456 y
-- JUG-123456: dos productos distintos con el mismo número. Con unos miles de
-- códigos en cada tienda, cada código nuevo tenía alrededor de un 1 % de
-- caer en un número que ya usaba la otra.
--
-- Los códigos automáticos nacen en dos sitios:
--   * el inventario (src/lib/autoSku.ts), que ya compara con todos los
--     prefijos, sin SQL;
--   * los traslados, cuando la tienda destino no tiene esa talla y se crea la
--     variante: _traslado_variant_in_group, que se cambia aquí.
--
-- QUÉ CAMBIA: _traslado_variant_in_group (vivía en db/traslados_01.sql) solo
-- acepta un número que no tenga NINGUNA tienda, con ningún prefijo. El resto
-- de la función sigue igual. Desde ahora vive en este archivo; en
-- traslados_01 queda una nota que apunta aquí.
--
-- NO CAMBIA: los códigos que ya existen. Los números repetidos de antes se
-- listan con db/codigos_00_diagnostico.sql; cambiarlos obliga a reimprimir
-- etiquetas, así que se decide aparte. Un código escaneado (de fábrica) se
-- sigue respetando tal cual.
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, después de
-- un respaldo. No toca tablas: solo reemplaza una función. Es idempotente.
--
-- PARA VOLVER ATRÁS: volver a crear la función como estaba en el commit
-- a8fd50b (git show a8fd50b:db/traslados_01.sql, solo esa función).
-- ============================================================================

-- La variante del modelo p_group (de la tienda destino) que corresponde a la
-- pieza p_origin: misma talla (o la talla anotada) y mismo color. Si no hay,
-- la crea en ese modelo:
--   * nombre y categoría del modelo (todas las variantes llevan su nombre),
--   * precio de la tienda destino: el más común entre las variantes activas
--     del modelo; si no tiene, el precio por defecto del modelo,
--   * código nuevo con el prefijo de la tienda destino, igual que el
--     inventario (storePrefix en src/lib/stores.ts), y con un número que no
--     use ningún producto de ninguna tienda (pickFreeSkus en
--     src/lib/autoSku.ts hace la misma comprobación),
--   * sin etiqueta impresa (sale como «Nuevo»). La etiqueta de la pieza
--     enviada sigue sirviendo: la caja busca el gemelo.
-- Quien llama ya bloqueó el modelo, así dos envíos a la vez no crean dos
-- veces la misma variante.
CREATE OR REPLACE FUNCTION public._traslado_variant_in_group(
  p_group uuid, p_origin uuid, p_size text,
  OUT o_product uuid, OUT o_created boolean
)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  g          public.product_groups%ROWTYPE;
  o          public.products%ROWTYPE;
  v_talla    text;
  v_price    numeric;
  v_prefix   text;
  v_prefixes text[];
  v_num      text;
  v_sku      text;
BEGIN
  SELECT * INTO g FROM public.product_groups WHERE id = p_group;
  SELECT * INTO o FROM public.products WHERE id = p_origin;
  v_talla := COALESCE(NULLIF(btrim(COALESCE(p_size, '')), ''), o.talla);

  SELECT id INTO o_product
    FROM public.products
   WHERE parent_group_id = p_group
     AND COALESCE(is_active, false)
     AND public.traslado_norm(talla) = public.traslado_norm(v_talla)
     AND public.traslado_norm(color) = public.traslado_norm(o.color)
   ORDER BY created_at NULLS LAST, id
   LIMIT 1;

  IF o_product IS NOT NULL THEN
    o_created := false;
    RETURN;
  END IF;

  SELECT price INTO v_price
    FROM public.products
   WHERE parent_group_id = p_group AND COALESCE(is_active, false)
   GROUP BY price
   ORDER BY COUNT(*) DESC, price DESC
   LIMIT 1;
  v_price := COALESCE(v_price, g.default_price, o.price);

  -- El prefijo de cada tienda, con la misma regla que storePrefix: el de la
  -- tienda destino para el código y todos para comprobar el número.
  SELECT CASE
           WHEN lower(name) LIKE '%juguet%' THEN 'JUG'
           WHEN lower(name) LIKE '%ropa%' THEN 'ROP'
           ELSE COALESCE(NULLIF(upper(left(btrim(name), 3)), ''), 'GEN')
         END
    INTO v_prefix
    FROM public.stores WHERE id = g.owner_store_id;

  SELECT array_agg(DISTINCT CASE
           WHEN lower(name) LIKE '%juguet%' THEN 'JUG'
           WHEN lower(name) LIKE '%ropa%' THEN 'ROP'
           ELSE COALESCE(NULLIF(upper(left(btrim(name), 3)), ''), 'GEN')
         END)
    INTO v_prefixes
    FROM public.stores;
  v_prefixes := array_append(COALESCE(v_prefixes, '{}'), v_prefix);

  FOR i IN 1..25 LOOP
    v_num := (100000 + floor(random() * 900000))::int::text;
    v_sku := v_prefix || '-' || v_num;
    -- Ni con su prefijo ni con el de otra tienda (ROP-123456 y JUG-123456).
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM public.products
       WHERE sku_barcode IN (SELECT pre || '-' || v_num FROM unnest(v_prefixes) AS pre)
    );
    v_sku := NULL;
  END LOOP;
  IF v_sku IS NULL THEN
    RAISE EXCEPTION 'SKU_GENERATION_FAILED';
  END IF;

  INSERT INTO public.products (sku_barcode, name, category, price, is_active, owner_store_id, talla, color, parent_group_id)
  VALUES (v_sku, g.name, g.category, v_price, true, g.owner_store_id,
          NULLIF(btrim(COALESCE(v_talla, '')), ''), NULLIF(btrim(COALESCE(o.color, '')), ''), p_group)
  RETURNING id INTO o_product;

  -- El trigger de alta (on_product_created) crea las filas de stock; esto
  -- cubre el caso de que no estén.
  INSERT INTO public.store_stock (product_id, store_id, stock)
  SELECT o_product, s.id, 0 FROM public.stores s
  ON CONFLICT (product_id, store_id) DO NOTHING;

  o_created := true;
END;
$$;

-- Ayudante: solo lo llaman los RPC de traslados, nunca la API.
REVOKE ALL ON FUNCTION public._traslado_variant_in_group(uuid, uuid, text) FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- Verificación. Esperado: compara_prefijos = true, cerrada_para_la_api = true.
-- ----------------------------------------------------------------------------
SELECT
  (SELECT prosrc LIKE '%v_prefixes%' FROM pg_proc
    WHERE oid = 'public._traslado_variant_in_group(uuid, uuid, text)'::regprocedure) AS compara_prefijos,
  NOT (   has_function_privilege('authenticated', 'public._traslado_variant_in_group(uuid, uuid, text)', 'EXECUTE')
       OR has_function_privilege('anon', 'public._traslado_variant_in_group(uuid, uuid, text)', 'EXECUTE')) AS cerrada_para_la_api;
