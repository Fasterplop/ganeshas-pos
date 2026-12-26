-- ============================================================================
-- Traslados (2): lo que pasas a la otra tienda ya es de esa tienda.
--
-- POR QUÉ (propuesta del 2026-12-22, aprobada por el dueño): lo que se enviaba
-- y la otra tienda no tenía llegaba como «De Tienda de…», sin lápiz: para
-- cambiarle el precio había que volver a la tienda anterior. Ahora, al
-- confirmar que llegó, queda como producto propio de la tienda que lo recibe.
--
-- QUÉ PASA AL CONFIRMAR («Todo llegó» o «Falta algo») con cada pieza que se
-- envió como «origen» (la otra tienda no lo tiene, o se eligió «aparte»):
--   * «paso»:  en la tienda que envió no queda ninguna. El MISMO producto cambia
--              de tienda dueña, con su código, y desaparece de la anterior.
--   * «copia»: allá quedan unidades (o su conteo está en negativo, o lo
--              eliminaron). Nace un producto propio con código nuevo, el mismo
--              nombre, categoría, talla, color y precio de salida. Desde ahí,
--              cada tienda cambia el suyo.
--   Con modelo (producto padre): si se va el modelo entero, cambia de tienda el
--   modelo; si no, la tienda que recibe estrena su propio padre, solo con las
--   tallas que llegaron.
--
-- LA ETIQUETA PEGADA SIGUE SIRVIENDO: la copia queda enlazada con su original
-- (product_twins) y la caja ya busca ese enlace. Si el original YA estaba
-- enlazado a otro producto de esa tienda y se eligió «aparte», el enlace viejo se
-- respeta y la copia necesita su etiqueta (la pantalla lo avisa al enviar).
--
-- ENLACE AUTOMÁTICO: los que crea este archivo llevan created_by NULL. La
-- pantalla lo usa para preguntar «ya existe, ¿unirlo?» la próxima vez; cuando
-- alguien dice que sí, el enlace pasa a llevar su nombre y no se pregunta más.
--
-- POR QUÉ AL CONFIRMAR Y NO AL ENVIAR: mientras el envío está pendiente, las
-- unidades siguen siendo del producto de origen y «Falta algo», «Enlazar» y
-- «Deshacer» funcionan igual que siempre. Una vez confirmado, un envío con algo
-- que cambió de tienda ya no se deshace (NOW_OWNED): se envía de vuelta.
--
-- NACIÓ DESPUÉS DE ENVIAR: con dos envíos del mismo producto a la vez, el primero
-- que se confirma crea la copia. El segundo se había enviado cuando no existía:
-- se suma a esa copia en vez de crear otra (se compara la fecha del enlace con
-- la del envío).
--
-- NO CAMBIA: send_shipment, relink_shipment_item, transfer_stock (la caja sigue
-- trayendo piezas de la otra tienda) ni move_product_to_store. La suma de
-- unidades de las dos tiendas no puede cambiar por confirmar un envío.
--
-- receive_shipment y undo_shipment vivían en db/traslados_01.sql; desde ahora viven
-- aquí. Antes se comprobó que las de producción (esquema del respaldo del
-- 2026-12-22) eran idénticas a las del repo.
--
-- ERRORES NUEVOS: NOW_OWNED:<código>. Los demás, los de traslados_01.
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, con las tiendas
-- cerradas y después de un respaldo. Requiere traslados_01 y codigos_01. Se
-- puede volver a correr. Después, desplegar el front. Lo que ya se había pasado
-- antes se convierte aparte: db/traslados_03_lo_ya_pasado.sql.
--
-- PARA VOLVER ATRÁS: lo que ya cambió de tienda se queda donde está (son productos
-- normales). Para que lo nuevo vuelva a llegar como antes, crear otra vez
-- receive_shipment y undo_shipment como estaban en el commit a52a61d
-- (git show a52a61d:db/traslados_01.sql, bloques 5 y 6) y:
--   DROP FUNCTION public.traslado_hace_propio();
--   DROP FUNCTION public._traslado_propios(uuid, uuid);
--   DROP FUNCTION public._traslado_regreso(uuid, uuid);
--   DROP FUNCTION public._traslado_hacer_propio(uuid, uuid, uuid, uuid, timestamptz, uuid);
--   DROP FUNCTION public._traslado_modelo_propio(uuid, uuid, timestamptz, uuid);
--   DROP FUNCTION public._traslado_codigo_nuevo(uuid);
--   NOTIFY pgrst, 'reload schema';
-- ============================================================================

SET lock_timeout = '5s';

-- ----------------------------------------------------------------------------
-- 1. Dos maneras nuevas de llegar, en el historial de cada pieza.
-- ----------------------------------------------------------------------------
ALTER TABLE public.store_shipment_items DROP CONSTRAINT IF EXISTS store_shipment_items_match_check;
ALTER TABLE public.store_shipment_items ADD CONSTRAINT store_shipment_items_match_check
  CHECK (match = ANY (ARRAY['vuelve'::text, 'enlazado'::text, 'mismo'::text, 'parecido'::text,
                            'elegido'::text, 'origen'::text, 'paso'::text, 'copia'::text]));

-- La pantalla pregunta si este archivo está aplicado (sin él, dice lo de antes).
CREATE OR REPLACE FUNCTION public.traslado_hace_propio()
RETURNS boolean LANGUAGE sql IMMUTABLE
AS $$ SELECT true $$;
REVOKE ALL ON FUNCTION public.traslado_hace_propio() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.traslado_hace_propio() TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. Ayudantes. Ninguno se llama por la API.
-- ----------------------------------------------------------------------------

-- Un código libre con el prefijo de la tienda, con un número que no use ninguna
-- (la misma regla que _traslado_variant_in_group, db/codigos_01_sin_repetir.sql,
-- y que storePrefix / pickFreeSkus en el front).
CREATE OR REPLACE FUNCTION public._traslado_codigo_nuevo(p_store uuid)
RETURNS text
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_prefix   text;
  v_prefixes text[];
  v_num      text;
BEGIN
  WITH pre AS (
    SELECT id, CASE
             WHEN lower(name) LIKE '%juguet%' THEN 'JUG'
             WHEN lower(name) LIKE '%ropa%' THEN 'ROP'
             ELSE COALESCE(NULLIF(upper(left(btrim(name), 3)), ''), 'GEN')
           END AS prefijo
      FROM public.stores)
  SELECT (SELECT prefijo FROM pre WHERE id = p_store), (SELECT array_agg(DISTINCT prefijo) FROM pre)
    INTO v_prefix, v_prefixes;

  FOR i IN 1..25 LOOP
    v_num := (100000 + floor(random() * 900000))::int::text;
    IF v_prefix IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.products
       WHERE sku_barcode IN (SELECT x || '-' || v_num FROM unnest(v_prefixes) AS x)
    ) THEN
      RETURN v_prefix || '-' || v_num;
    END IF;
  END LOOP;
  RAISE EXCEPTION 'SKU_GENERATION_FAILED';
END;
$$;

-- El padre que le toca en la tienda p_to a lo que viene del modelo p_group: el
-- enlazado después de p_since, o uno nuevo con el mismo nombre. Si ya había un
-- enlace más viejo, se respeta (se eligió «aparte»). Quien llama ya bloqueó p_group.
CREATE OR REPLACE FUNCTION public._traslado_modelo_propio(p_group uuid, p_to uuid, p_since timestamptz, p_user uuid)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  g      public.product_groups%ROWTYPE;
  v_link uuid;
  v_at   timestamptz;
  v_new  uuid;
BEGIN
  SELECT * INTO g FROM public.product_groups WHERE id = p_group;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF g.owner_store_id = p_to THEN RETURN g.id; END IF;

  SELECT gt.twin_group_id, gt.created_at INTO v_link, v_at
    FROM public.group_twins gt
    JOIN public.product_groups tg ON tg.id = gt.twin_group_id
   WHERE gt.group_id = p_group AND gt.twin_store_id = p_to
     AND tg.is_active AND tg.owner_store_id = p_to;
  IF v_link IS NOT NULL AND v_at > p_since THEN RETURN v_link; END IF;

  INSERT INTO public.product_groups (name, category, default_price, owner_store_id)
  VALUES (g.name, g.category, g.default_price, p_to)
  RETURNING id INTO v_new;

  IF v_link IS NULL THEN
    PERFORM public._traslado_link_groups(p_group, v_new, NULL);
  END IF;
  RETURN v_new;
END;
$$;

-- Lo que hay del producto p_product (de p_from) en la tienda p_to pasa a ser de
-- p_to. o_kind: «paso» (el mismo producto cambia de tienda) o «copia» (a uno propio:
-- o_created dice si nació ahora). p_group: el padre que le toca allá, o NULL.
CREATE OR REPLACE FUNCTION public._traslado_hacer_propio(
  p_product uuid, p_from uuid, p_to uuid, p_group uuid, p_since timestamptz, p_user uuid,
  OUT o_target uuid, OUT o_kind text, OUT o_created boolean
)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  p         public.products%ROWTYPE;
  v_link    uuid;
  v_at      timestamptz;
  v_left    integer;  -- lo que queda en la tienda que envió
  v_here    integer;  -- lo que hay en la que recibe
  v_pending integer;  -- de eso, lo de otros envíos sin confirmar
  v_move    integer;
BEGIN
  o_created := false;
  SELECT * INTO p FROM public.products WHERE id = p_product FOR UPDATE;
  IF p.owner_store_id = p_to THEN
    o_target := p.id; o_kind := 'paso';
    RETURN;
  END IF;

  SELECT t.twin_id, t.created_at INTO v_link, v_at
    FROM public.product_twins t
    JOIN public.products tp ON tp.id = t.twin_id
   WHERE t.product_id = p.id AND t.twin_store_id = p_to
     AND COALESCE(tp.is_active, false) AND tp.owner_store_id = p_to;

  INSERT INTO public.store_stock (product_id, store_id, stock)
  SELECT p.id, sid, 0 FROM (VALUES (p_from), (p_to)) AS t(sid)
  ON CONFLICT (product_id, store_id) DO NOTHING;

  PERFORM 1 FROM public.store_stock
    WHERE product_id IN (p.id, v_link) AND store_id IN (p_from, p_to)
    ORDER BY product_id, store_id
      FOR UPDATE;

  SELECT COALESCE(stock, 0) INTO v_left FROM public.store_stock WHERE product_id = p.id AND store_id = p_from;
  SELECT COALESCE(stock, 0) INTO v_here FROM public.store_stock WHERE product_id = p.id AND store_id = p_to;

  IF v_link IS NOT NULL AND v_at > p_since THEN
    -- Ya nació el suyo (otro envío, u otra talla de este): se suma.
    o_target := v_link;
    o_kind := 'copia';

  ELSIF COALESCE(p.is_active, false) AND v_left = 0 THEN
    -- No queda ninguna allá: el mismo producto cambia de tienda.
    UPDATE public.products SET owner_store_id = p_to, parent_group_id = p_group WHERE id = p.id;
    -- Sus enlaces eran con productos de la tienda que ahora es la suya.
    DELETE FROM public.product_twins
     WHERE (product_id = p.id AND twin_store_id = p_to) OR (twin_id = p.id AND twin_store_id = p_from);
    UPDATE public.product_offers SET store_id = p_to
     WHERE scope = 'product' AND product_id = p.id AND store_id = p_from;
    -- El padre que se quedó sin ninguna variante activa se da de baja.
    UPDATE public.product_groups g SET is_active = false
     WHERE g.id = p.parent_group_id AND g.owner_store_id = p_from
       AND NOT EXISTS (SELECT 1 FROM public.products v
                        WHERE v.parent_group_id = g.id AND COALESCE(v.is_active, false));
    o_target := p.id; o_kind := 'paso';
    RETURN;

  ELSE
    INSERT INTO public.products (sku_barcode, name, category, price, is_active, owner_store_id, talla, color, parent_group_id)
    VALUES (public._traslado_codigo_nuevo(p_to), p.name, p.category, p.price, true, p_to, p.talla, p.color, p_group)
    RETURNING id INTO o_target;
    INSERT INTO public.store_stock (product_id, store_id, stock)
    SELECT o_target, s.id, 0 FROM public.stores s
    ON CONFLICT (product_id, store_id) DO NOTHING;
    IF v_link IS NULL THEN
      PERFORM public._traslado_link_products(p.id, o_target, NULL);
    END IF;
    o_kind := 'copia';
    o_created := true;
  END IF;

  -- «copia»: las unidades pasan del producto de allá al propio, menos las de otros
  -- envíos sin confirmar (esas se pueden deshacer todavía).
  SELECT COALESCE(SUM(si.quantity - si.missing), 0) INTO v_pending
    FROM public.store_shipment_items si
    JOIN public.store_shipments s ON s.id = si.shipment_id
   WHERE si.product_id = p.id AND si.target_product_id = p.id AND si.match = 'origen'
     AND s.to_store_id = p_to AND s.status = 'pendiente';
  v_move := GREATEST(0, v_here - v_pending);
  UPDATE public.store_stock SET stock = COALESCE(stock, 0) - v_move WHERE product_id = p.id AND store_id = p_to;
  UPDATE public.store_stock SET stock = COALESCE(stock, 0) + v_move WHERE product_id = o_target AND store_id = p_to;
END;
$$;

-- Todo lo que llegó de un envío y la tienda no tenía pasa a ser suyo. Lo llama
-- receive_shipment con el envío ya confirmado. Devuelve cuántos de cada uno.
CREATE OR REPLACE FUNCTION public._traslado_propios(p_shipment uuid, p_user uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  s        public.store_shipments%ROWTYPE;
  r        record;
  v_groups jsonb := '{}'::jsonb;  -- modelo de origen → su padre en la tienda que recibe
  v_target uuid;
  v_kind   text;
  v_new    boolean;
  v_paso   integer := 0;
  v_copia  integer := 0;
BEGIN
  SELECT * INTO s FROM public.store_shipments WHERE id = p_shipment;

  -- Bloqueo en el orden de siempre: modelos, productos, stock.
  PERFORM 1 FROM public.product_groups
    WHERE id IN (SELECT p.parent_group_id
                   FROM public.store_shipment_items si JOIN public.products p ON p.id = si.product_id
                  WHERE si.shipment_id = s.id AND si.match = 'origen' AND si.quantity > si.missing)
    ORDER BY id
      FOR UPDATE;

  FOR r IN
    SELECT DISTINCT g.id, g.owner_store_id
      FROM public.store_shipment_items si
      JOIN public.products p ON p.id = si.product_id
      JOIN public.product_groups g ON g.id = p.parent_group_id
     WHERE si.shipment_id = s.id AND si.match = 'origen' AND si.quantity > si.missing
  LOOP
    -- ¿Se fue el modelo entero? Todas sus variantes activas vienen aquí y allá no
    -- queda ninguna unidad. Si ya nació uno enlazado después de enviar, no.
    IF r.owner_store_id = s.from_store_id
       AND NOT EXISTS (
         SELECT 1 FROM public.products v
           LEFT JOIN public.store_stock st ON st.product_id = v.id AND st.store_id = s.from_store_id
          WHERE v.parent_group_id = r.id AND COALESCE(v.is_active, false)
            AND (COALESCE(st.stock, 0) <> 0
                 OR NOT EXISTS (SELECT 1 FROM public.store_shipment_items x
                                 WHERE x.shipment_id = s.id AND x.product_id = v.id
                                   AND x.match = 'origen' AND x.quantity > x.missing)))
       AND NOT EXISTS (
         SELECT 1 FROM public.group_twins gt
          WHERE gt.group_id = r.id AND gt.twin_store_id = s.to_store_id AND gt.created_at > s.created_at)
    THEN
      UPDATE public.product_groups SET owner_store_id = s.to_store_id WHERE id = r.id;
      UPDATE public.product_offers SET store_id = s.to_store_id
       WHERE scope = 'group' AND group_id = r.id AND store_id = s.from_store_id;
      DELETE FROM public.group_twins WHERE group_id = r.id OR twin_group_id = r.id;
      v_groups := v_groups || jsonb_build_object(r.id::text, r.id);
    ELSE
      v_groups := v_groups || jsonb_build_object(
        r.id::text, public._traslado_modelo_propio(r.id, s.to_store_id, s.created_at, p_user));
    END IF;
  END LOOP;

  FOR r IN
    SELECT si.id, si.product_id, p.parent_group_id
      FROM public.store_shipment_items si JOIN public.products p ON p.id = si.product_id
     WHERE si.shipment_id = s.id AND si.match = 'origen' AND si.quantity > si.missing
     ORDER BY si.product_id, si.sort
  LOOP
    SELECT o_target, o_kind, o_created INTO v_target, v_kind, v_new
      FROM public._traslado_hacer_propio(r.product_id, s.from_store_id, s.to_store_id,
             (v_groups->>(r.parent_group_id::text))::uuid, s.created_at, p_user);

    UPDATE public.store_shipment_items
       SET target_product_id = v_target, match = v_kind, created_variant = v_new,
           target_stock_after = COALESCE((SELECT stock FROM public.store_stock
                                           WHERE product_id = v_target AND store_id = s.to_store_id), 0),
           target_price = (SELECT price FROM public.products WHERE id = v_target)
     WHERE id = r.id;

    IF v_kind = 'paso' THEN v_paso := v_paso + 1; ELSE v_copia := v_copia + 1; END IF;
  END LOOP;

  RETURN jsonb_build_object('pasaron', v_paso, 'copias', v_copia);
END;
$$;

-- El caso raro al revés: con dos envíos del mismo producto a la vez, el primero lo
-- cambió de tienda y del segundo vuelve algo («Falta algo» o «Deshacer»). Lo que
-- vuelve tampoco puede quedar como «De Tienda de…» en la tienda que envió.
CREATE OR REPLACE FUNCTION public._traslado_regreso(p_shipment uuid, p_user uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  s public.store_shipments%ROWTYPE;
  r record;
BEGIN
  SELECT * INTO s FROM public.store_shipments WHERE id = p_shipment;
  FOR r IN
    SELECT DISTINCT p.id, p.parent_group_id
      FROM public.store_shipment_items si
      JOIN public.products p ON p.id = si.product_id
      JOIN public.store_stock st ON st.product_id = p.id AND st.store_id = s.from_store_id
     WHERE si.shipment_id = s.id AND si.match IN ('origen', 'paso')
       AND p.owner_store_id = s.to_store_id AND st.stock > 0
     ORDER BY p.id
  LOOP
    PERFORM 1 FROM public.product_groups WHERE id = r.parent_group_id FOR UPDATE;
    PERFORM public._traslado_hacer_propio(r.id, s.to_store_id, s.from_store_id,
              public._traslado_modelo_propio(r.parent_group_id, s.from_store_id, '-infinity', p_user),
              '-infinity', p_user);
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public._traslado_codigo_nuevo(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._traslado_modelo_propio(uuid, uuid, timestamptz, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._traslado_hacer_propio(uuid, uuid, uuid, uuid, timestamptz, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._traslado_propios(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._traslado_regreso(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Recibir: «Todo llegó» (p_missing vacío) o «Falta algo»
--    (p_missing = [{ item_id, missing }]). Lo que falta vuelve al origen.
--    Lo que llegó y la tienda no tenía pasa a ser suyo (ver la cabecera).
--    Devuelve jsonb: { shipment_id, status, missing, propios: { pasaron, copias } }.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.receive_shipment(
  p_shipment_id uuid,
  p_missing     jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid      uuid := auth.uid();
  v_role     text;
  v_assigned uuid;
  v_active   boolean;
  s          public.store_shipments%ROWTYPE;
  it         record;
  v_total    integer := 0;
  v_now      integer;
  v_own      jsonb;
BEGIN
  SELECT role::text, assigned_store_id, is_active
    INTO v_role, v_assigned, v_active
    FROM public.profiles WHERE id = v_uid;
  IF v_role IS NULL OR NOT COALESCE(v_active, false) OR v_role NOT IN ('owner', 'cashier') THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
  IF p_shipment_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT * INTO s FROM public.store_shipments WHERE id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SHIPMENT_NOT_FOUND';
  END IF;
  IF v_role <> 'owner' AND v_assigned IS DISTINCT FROM s.to_store_id THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED_STORE';
  END IF;
  IF s.status <> 'pendiente' THEN
    RAISE EXCEPTION 'SHIPMENT_NOT_PENDING';
  END IF;

  IF p_missing IS NOT NULL AND jsonb_typeof(p_missing) <> 'array' THEN
    RAISE EXCEPTION 'MISSING_INVALID';
  END IF;

  -- Cada faltante es de una pieza de ESTE envío y no supera lo enviado.
  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(COALESCE(p_missing, '[]'::jsonb)) m
      LEFT JOIN public.store_shipment_items si
             ON si.id = NULLIF(m->>'item_id', '')::uuid AND si.shipment_id = s.id
     WHERE si.id IS NULL
        OR NULLIF(m->>'missing', '')::integer IS NULL
        OR (m->>'missing')::integer < 0
        OR (m->>'missing')::integer > si.quantity
  ) THEN
    RAISE EXCEPTION 'MISSING_INVALID';
  END IF;
  -- Cada pieza una sola vez: repetida, devolvería dos veces lo que falta.
  IF (SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(p_missing, '[]'::jsonb)))
     <> (SELECT COUNT(DISTINCT m->>'item_id') FROM jsonb_array_elements(COALESCE(p_missing, '[]'::jsonb)) m) THEN
    RAISE EXCEPTION 'MISSING_INVALID';
  END IF;

  -- Bloquear las filas que se tocan, en orden fijo.
  PERFORM 1
     FROM public.store_stock st
    WHERE (st.product_id, st.store_id) IN (
            SELECT si.target_product_id, s.to_store_id FROM public.store_shipment_items si WHERE si.shipment_id = s.id
            UNION
            SELECT si.product_id, s.from_store_id FROM public.store_shipment_items si WHERE si.shipment_id = s.id)
    ORDER BY st.product_id, st.store_id
      FOR UPDATE;

  FOR it IN
    SELECT si.*, (m->>'missing')::integer AS m_qty, tp.sku_barcode AS target_sku
      FROM jsonb_array_elements(COALESCE(p_missing, '[]'::jsonb)) m
      JOIN public.store_shipment_items si ON si.id = (m->>'item_id')::uuid
      JOIN public.products tp ON tp.id = si.target_product_id
     WHERE (m->>'missing')::integer > 0
     ORDER BY si.sort
  LOOP
    SELECT COALESCE(stock, 0) INTO v_now
      FROM public.store_stock WHERE product_id = it.target_product_id AND store_id = s.to_store_id;
    IF v_now - it.m_qty < LEAST(0, it.target_stock_after - it.quantity) THEN
      RAISE EXCEPTION 'SOLD_IN_DESTINATION:%', it.target_sku;
    END IF;

    UPDATE public.store_stock SET stock = COALESCE(stock, 0) - it.m_qty
     WHERE product_id = it.target_product_id AND store_id = s.to_store_id;
    UPDATE public.store_stock SET stock = COALESCE(stock, 0) + it.m_qty
     WHERE product_id = it.product_id AND store_id = s.from_store_id;
    UPDATE public.store_shipment_items SET missing = it.m_qty WHERE id = it.id;
    v_total := v_total + it.m_qty;
  END LOOP;

  UPDATE public.store_shipments
     SET status = CASE WHEN v_total > 0 THEN 'incompleto' ELSE 'recibido' END,
         received_by = v_uid,
         received_at = now()
   WHERE id = s.id;

  -- Una variante nueva de la que no llegó nada se da de baja.
  IF v_total > 0 THEN
    PERFORM public._traslado_cleanup_variant(si.target_product_id)
       FROM public.store_shipment_items si
      WHERE si.shipment_id = s.id AND si.created_variant AND si.missing > 0;
  END IF;

  v_own := public._traslado_propios(s.id, v_uid);
  IF v_total > 0 THEN
    PERFORM public._traslado_regreso(s.id, v_uid);
  END IF;

  RETURN jsonb_build_object(
    'shipment_id', s.id,
    'status', CASE WHEN v_total > 0 THEN 'incompleto' ELSE 'recibido' END,
    'missing', v_total,
    'propios', v_own);
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Deshacer: todo lo que llegó vuelve a la tienda de origen. Confirmado y con
--    algo que ya cambió de tienda, no se puede: se envía de vuelta.
--    Devuelve jsonb: { shipment_id, status, pieces }.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.undo_shipment(p_shipment_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid      uuid := auth.uid();
  v_role     text;
  v_assigned uuid;
  v_active   boolean;
  s          public.store_shipments%ROWTYPE;
  it         record;
  v_back     integer;
  v_now      integer;
  v_total    integer := 0;
  v_sku      text;
BEGIN
  SELECT role::text, assigned_store_id, is_active
    INTO v_role, v_assigned, v_active
    FROM public.profiles WHERE id = v_uid;
  IF v_role IS NULL OR NOT COALESCE(v_active, false) OR v_role NOT IN ('owner', 'cashier') THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
  IF p_shipment_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT * INTO s FROM public.store_shipments WHERE id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SHIPMENT_NOT_FOUND';
  END IF;
  IF s.status = 'deshecho' THEN
    RAISE EXCEPTION 'ALREADY_UNDONE';
  END IF;
  IF s.status <> 'pendiente' AND v_role <> 'owner' THEN
    RAISE EXCEPTION 'ONLY_OWNER_AFTER_RECEIVED';
  END IF;
  IF v_role <> 'owner' AND v_assigned IS DISTINCT FROM s.from_store_id THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED_STORE';
  END IF;

  IF s.status <> 'pendiente' THEN
    SELECT p.sku_barcode INTO v_sku
      FROM public.store_shipment_items si JOIN public.products p ON p.id = si.product_id
     WHERE si.shipment_id = s.id AND si.quantity > si.missing AND si.match IN ('paso', 'copia')
     ORDER BY si.sort LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'NOW_OWNED:%', v_sku;
    END IF;
  END IF;

  PERFORM 1
     FROM public.store_stock st
    WHERE (st.product_id, st.store_id) IN (
            SELECT si.target_product_id, s.to_store_id FROM public.store_shipment_items si WHERE si.shipment_id = s.id
            UNION
            SELECT si.product_id, s.from_store_id FROM public.store_shipment_items si WHERE si.shipment_id = s.id)
    ORDER BY st.product_id, st.store_id
      FOR UPDATE;

  FOR it IN
    SELECT si.*, tp.sku_barcode AS target_sku
      FROM public.store_shipment_items si
      JOIN public.products tp ON tp.id = si.target_product_id
     WHERE si.shipment_id = s.id AND si.quantity > si.missing
     ORDER BY si.sort
  LOOP
    v_back := it.quantity - it.missing;
    SELECT COALESCE(stock, 0) INTO v_now
      FROM public.store_stock WHERE product_id = it.target_product_id AND store_id = s.to_store_id;
    -- El destino no puede quedar por debajo de donde estaba antes del envío.
    IF v_now - v_back < LEAST(0, it.target_stock_after - it.quantity) THEN
      RAISE EXCEPTION 'SOLD_IN_DESTINATION:%', it.target_sku;
    END IF;

    UPDATE public.store_stock SET stock = COALESCE(stock, 0) - v_back
     WHERE product_id = it.target_product_id AND store_id = s.to_store_id;
    UPDATE public.store_stock SET stock = COALESCE(stock, 0) + v_back
     WHERE product_id = it.product_id AND store_id = s.from_store_id;
    v_total := v_total + v_back;
  END LOOP;

  UPDATE public.store_shipments
     SET status = 'deshecho', undone_by = v_uid, undone_at = now()
   WHERE id = s.id;

  PERFORM public._traslado_cleanup_variant(si.target_product_id)
     FROM public.store_shipment_items si
    WHERE si.shipment_id = s.id AND si.created_variant;

  PERFORM public._traslado_regreso(s.id, v_uid);

  RETURN jsonb_build_object('shipment_id', s.id, 'status', 'deshecho', 'pieces', v_total);
END;
$$;

REVOKE ALL ON FUNCTION public.receive_shipment(uuid, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.undo_shipment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.receive_shipment(uuid, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.undo_shipment(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- VERIFICACIÓN. Tiene que dar:
--   llegadas_nuevas, recibir, deshacer, abiertas y ayudantes_cerrados = true,
--   suma_stock_total = el mismo número que antes de correr el archivo.
-- «ya_pasado» es lo que db/traslados_03_lo_ya_pasado.sql convertiría: por tienda,
-- cuántos productos de la otra tienen unidades ahí, cuántos cambiarían de tienda
-- enteros y cuántos tendrían copia propia. Este archivo no los toca.
-- ============================================================================
SELECT jsonb_pretty(jsonb_build_object(
  'llegadas_nuevas', (SELECT pg_get_constraintdef(oid) LIKE '%paso%copia%' FROM pg_constraint
                       WHERE conrelid = 'public.store_shipment_items'::regclass AND conname = 'store_shipment_items_match_check'),
  'recibir', (SELECT prosrc LIKE '%_traslado_propios%' AND prosecdef FROM pg_proc
               WHERE oid = 'public.receive_shipment(uuid, jsonb)'::regprocedure),
  'deshacer', (SELECT prosrc LIKE '%NOW_OWNED%' AND prosecdef FROM pg_proc
                WHERE oid = 'public.undo_shipment(uuid)'::regprocedure),
  'abiertas', has_function_privilege('authenticated', 'public.receive_shipment(uuid, jsonb)', 'EXECUTE')
          AND has_function_privilege('authenticated', 'public.undo_shipment(uuid)', 'EXECUTE')
          AND has_function_privilege('authenticated', 'public.traslado_hace_propio()', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.receive_shipment(uuid, jsonb)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.undo_shipment(uuid)', 'EXECUTE'),
  'ayudantes_cerrados', (SELECT NOT bool_or(has_function_privilege('authenticated', oid, 'EXECUTE')
                                         OR has_function_privilege('anon', oid, 'EXECUTE'))
                           FROM pg_proc
                          WHERE pronamespace = 'public'::regnamespace
                            AND proname IN ('_traslado_codigo_nuevo', '_traslado_modelo_propio', '_traslado_hacer_propio',
                                            '_traslado_propios', '_traslado_regreso')),
  'suma_stock_total', (SELECT SUM(stock) FROM public.store_stock),
  'ya_pasado', (SELECT jsonb_agg(to_jsonb(x)) FROM (
      SELECT s.name AS tienda, COUNT(*) AS productos, SUM(st.stock) AS unidades,
             COUNT(*) FILTER (WHERE COALESCE(o.stock, 0) = 0) AS cambiarian_de_tienda,
             COUNT(*) FILTER (WHERE COALESCE(o.stock, 0) <> 0) AS tendrian_copia
        FROM public.products p
        JOIN public.store_stock st ON st.product_id = p.id AND st.store_id <> p.owner_store_id AND st.stock > 0
        JOIN public.stores s ON s.id = st.store_id
        LEFT JOIN public.store_stock o ON o.product_id = p.id AND o.store_id = p.owner_store_id
       WHERE p.is_active GROUP BY s.name ORDER BY s.name) x)
)) AS verificacion;
