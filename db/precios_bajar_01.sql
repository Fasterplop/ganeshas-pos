-- ============================================================================
-- Precios (2): permiso «Subir y bajar» para un cajero, que el dueño enciende y
-- apaga en Usuarios.
--
-- POR QUÉ (pedido del dueño, 2026-12-06): un cajero con «Subir precios» solo
-- podía subir (db/novedades_01_precios_y_telefono.sql); bajar era solo del
-- dueño. El dueño quiere que, por un tiempo, la cajera de mayor rango también
-- pueda bajar, y quitárselo él mismo desde Usuarios cuando termine.
--
-- QUÉ CREA O CAMBIA:
--   1. profiles.can_lower_prices. Nace apagado para todos. En Usuarios, la
--      columna «Precios» pasa a tres opciones: No / Subir / Subir y bajar.
--      Bajar exige también can_raise_prices: esta bandera sola no deja cambiar
--      ningún precio.
--   2. price_changes: el CHECK (new_price > old_price) pasa a
--      (new_price <> old_price). Las bajadas se anotan como las subidas y el
--      dueño las ve en Novedades.
--   3. raise_product_price (vivía en db/novedades_01_…sql): con el permiso,
--      acepta un precio menor. Sin él, igual que antes (PRICE_NOT_HIGHER).
--      Mismo nombre y mismos argumentos: el front de hoy sigue funcionando
--      mientras no se despliegue el nuevo.
--   4. set_model_price (vivía en db/precio_modelo_01.sql): con el permiso, el
--      cajero también baja el precio de un modelo. Todo lo que cambia va a
--      Novedades en el mismo lote.
--   5. profiles_perm_guard (vivía en db/fiado_02_schema.sql): protege también
--      can_lower_prices. Solo el dueño (o el service role, que es lo que usa
--      Usuarios) lo enciende.
--   Las tres funciones viven desde ahora en este archivo. En los archivos de
--   antes queda una nota que apunta aquí.
--
-- NO CAMBIA: products_price_guard (el trigger que rechaza cualquier otro
-- cambio de precio que no sea del dueño), el ajuste masivo (solo el dueño), las
-- ofertas ni el precio por modelo apagado en una tienda (FEATURE_DISABLED).
--
-- ERRORES (el front los traduce en src/lib/novedades.ts y src/lib/modelPrice.ts):
--   los de siempre, y NOTHING_TO_CHANGE en raise_product_price (mismo precio,
--   con el permiso de bajar; sin él sigue siendo PRICE_NOT_HIGHER).
--
-- CÓMO APLICAR: en el SQL Editor de Supabase, el archivo ENTERO, con las
-- tiendas cerradas y después de un respaldo. Pide candados breves sobre
-- profiles y price_changes; el lock_timeout hace que se rinda en vez de
-- encolar la caja. Es idempotente: se puede volver a correr. Después,
-- desplegar el front.
--
-- PARA VOLVER ATRÁS:
--   * Apagarlo basta para casi todo: en Usuarios, «Subir» o «No». O, para
--     todos a la vez:  UPDATE public.profiles SET can_lower_prices = false;
--   * Quitarlo del todo: volver a crear las tres funciones como estaban en el
--     commit a8fd50b (git show a8fd50b:db/novedades_01_precios_y_telefono.sql,
--     …:db/precio_modelo_01.sql y …:db/fiado_02_schema.sql, solo la función),
--     y DESPUÉS
--       ALTER TABLE public.profiles DROP COLUMN can_lower_prices;
--       NOTIFY pgrst, 'reload schema';
--     El CHECK de price_changes se puede dejar: no estorba. Volver al de antes
--     solo se puede si no hay ninguna bajada anotada.
-- ============================================================================

SET lock_timeout = '5s';

-- ----------------------------------------------------------------------------
-- 1. La bandera. Nace en false para todos.
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS can_lower_prices boolean NOT NULL DEFAULT false;

-- ----------------------------------------------------------------------------
-- 2. Las bajadas también se anotan. El CHECK de antes no tiene nombre propio
--    (en producción se llama price_changes_check): se busca por lo que dice.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'public.price_changes'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) ILIKE '%new_price > old_price%'
  LOOP
    EXECUTE format('ALTER TABLE public.price_changes DROP CONSTRAINT %I', c.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.price_changes DROP CONSTRAINT IF EXISTS price_changes_price_differs;
ALTER TABLE public.price_changes
  ADD CONSTRAINT price_changes_price_differs CHECK (new_price <> old_price);

-- ----------------------------------------------------------------------------
-- 3. Cambiar el precio de un producto. Devuelve jsonb:
--    { product_id, old_price, new_price }.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.raise_product_price(
  p_product_id uuid,
  p_new_price  numeric
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role      text;
  v_active    boolean;
  v_can_raise boolean;
  v_can_lower boolean;
  v_old       numeric;
  v_p_active  boolean;
  v_new       numeric := round(p_new_price, 2);
BEGIN
  -- 1. Autorización: el dueño, o un cajero activo con «Subir precios». Va
  --    aquí dentro porque la clave anónima viaja en el navegador.
  SELECT role::text, is_active, can_raise_prices, can_lower_prices
    INTO v_role, v_active, v_can_raise, v_can_lower
    FROM public.profiles
   WHERE id = auth.uid();

  IF v_role IS NULL OR COALESCE(v_active, false) = false THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
  IF NOT (v_role = 'owner' OR (v_role = 'cashier' AND COALESCE(v_can_raise, false))) THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
  -- Bajar: el dueño, o el cajero con «Subir y bajar» (ya se comprobó arriba
  -- que tiene también «Subir precios»).
  v_can_lower := v_role = 'owner' OR COALESCE(v_can_lower, false);

  -- 2. Argumentos (tope de cordura contra un dedazo de ceros de más).
  IF p_product_id IS NULL OR v_new IS NULL OR v_new <= 0 OR v_new > 100000 THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  -- 3. El producto, bloqueado: dos cambios a la vez no pisan el "antes".
  SELECT price, COALESCE(is_active, false)
    INTO v_old, v_p_active
    FROM public.products
   WHERE id = p_product_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
  END IF;
  IF NOT v_p_active THEN
    RAISE EXCEPTION 'PRODUCT_INACTIVE';
  END IF;

  -- 4. Hacia arriba siempre; hacia abajo, solo con el permiso. Sin el permiso,
  --    el mismo precio da PRICE_NOT_HIGHER, como antes.
  IF v_new = v_old THEN
    IF NOT v_can_lower THEN
      RAISE EXCEPTION 'PRICE_NOT_HIGHER';
    END IF;
    RAISE EXCEPTION 'NOTHING_TO_CHANGE';
  END IF;
  IF v_new < v_old AND NOT v_can_lower THEN
    RAISE EXCEPTION 'PRICE_NOT_HIGHER';
  END IF;

  -- 5. La bandera (local a esta transacción) deja pasar este UPDATE por el
  --    trigger products_price_guard.
  PERFORM set_config('app.price_raise', '1', true);
  UPDATE public.products SET price = v_new WHERE id = p_product_id;
  PERFORM set_config('app.price_raise', '', true);

  -- Lo que cambia el dueño no va a sus propias Novedades.
  IF v_role <> 'owner' THEN
    INSERT INTO public.price_changes (product_id, old_price, new_price, changed_by)
    VALUES (p_product_id, v_old, v_new, auth.uid());
  END IF;

  RETURN jsonb_build_object('product_id', p_product_id, 'old_price', v_old, 'new_price', v_new);
END;
$$;

REVOKE ALL ON FUNCTION public.raise_product_price(uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.raise_product_price(uuid, numeric) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Precio del modelo. Devuelve jsonb:
--    { group_id, variants, changed, mode, value }
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_model_price(
  p_group_id       uuid,
  p_mode           text,
  p_value          numeric,
  p_expected_count integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role      text;
  v_active    boolean;
  v_can_raise boolean;
  v_can_lower boolean;
  v_store     uuid;
  v_g_active  boolean;
  v_default   numeric;
  v_value     numeric := round(p_value, 2);
  v_count     integer;
  v_changed   integer;
  v_down      integer;
  v_bad       integer;
  v_batch     uuid := gen_random_uuid();
BEGIN
  -- 1. Autorización: el dueño, o un cajero activo con «Subir precios». Va
  --    aquí dentro porque la clave anónima viaja en el navegador.
  SELECT role::text, is_active, can_raise_prices, can_lower_prices
    INTO v_role, v_active, v_can_raise, v_can_lower
    FROM public.profiles
   WHERE id = auth.uid();

  IF v_role IS NULL OR COALESCE(v_active, false) = false THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
  IF NOT (v_role = 'owner' OR (v_role = 'cashier' AND COALESCE(v_can_raise, false))) THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED';
  END IF;
  -- Bajar: el dueño, o el cajero con «Subir y bajar».
  v_can_lower := v_role = 'owner' OR COALESCE(v_can_lower, false);

  -- 2. Argumentos (tope de cordura contra un dedazo de ceros de más).
  IF p_group_id IS NULL OR p_mode IS NULL OR p_mode NOT IN ('same', 'add') OR v_value IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  IF p_mode = 'same' AND (v_value <= 0 OR v_value > 100000) THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  IF p_mode = 'add' AND (v_value = 0 OR abs(v_value) > 100000) THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  -- 3. El modelo, bloqueado: dos cambios a la vez sobre el mismo modelo van
  --    uno detrás del otro.
  SELECT owner_store_id, COALESCE(is_active, false), default_price
    INTO v_store, v_g_active, v_default
    FROM public.product_groups
   WHERE id = p_group_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'GROUP_NOT_FOUND';
  END IF;
  IF NOT v_g_active THEN
    RAISE EXCEPTION 'GROUP_INACTIVE';
  END IF;

  -- 4. ¿Está encendido en la tienda del modelo?
  IF NOT EXISTS (SELECT 1 FROM public.store_settings
                  WHERE store_id = v_store AND model_price_enabled) THEN
    RAISE EXCEPTION 'FEATURE_DISABLED';
  END IF;

  -- 5. Sus variantes activas de esa tienda (las mismas que lista el
  --    inventario), bloqueadas.
  SELECT COUNT(*) INTO v_count
    FROM (SELECT 1
            FROM public.products
           WHERE parent_group_id = p_group_id
             AND COALESCE(is_active, false)
             AND owner_store_id = v_store
           FOR UPDATE) s;

  IF v_count = 0 THEN
    RAISE EXCEPTION 'NO_VARIANTS';
  END IF;
  IF p_expected_count IS NOT NULL AND p_expected_count <> v_count THEN
    RAISE EXCEPTION 'MODEL_CHANGED';
  END IF;

  -- 6. Qué pasaría con cada una, antes de tocar nada.
  SELECT COUNT(*) FILTER (WHERE np <> price),
         COUNT(*) FILTER (WHERE np < price),
         COUNT(*) FILTER (WHERE np <= 0 OR np > 100000)
    INTO v_changed, v_down, v_bad
    FROM (SELECT price,
                 CASE WHEN p_mode = 'same' THEN v_value ELSE round(price + v_value, 2) END AS np
            FROM public.products
           WHERE parent_group_id = p_group_id
             AND COALESCE(is_active, false)
             AND owner_store_id = v_store) s;

  IF v_bad > 0 THEN
    RAISE EXCEPTION 'PRICE_OUT_OF_RANGE';
  END IF;
  IF v_changed = 0 THEN
    RAISE EXCEPTION 'NOTHING_TO_CHANGE';
  END IF;
  -- Sin permiso de bajar: si una sola bajaría, no cambia ninguna.
  IF NOT v_can_lower AND v_down > 0 THEN
    RAISE EXCEPTION 'PRICE_NOT_HIGHER';
  END IF;

  -- 7. Novedades del dueño: una fila por variante que cambia (sube o baja),
  --    todas con el mismo lote. Se anota ANTES del UPDATE, con el precio de
  --    antes.
  IF v_role <> 'owner' THEN
    INSERT INTO public.price_changes (product_id, old_price, new_price, changed_by, batch_id, group_id)
    SELECT id, price, np, auth.uid(), v_batch, p_group_id
      FROM (SELECT id, price,
                   CASE WHEN p_mode = 'same' THEN v_value ELSE round(price + v_value, 2) END AS np
              FROM public.products
             WHERE parent_group_id = p_group_id
               AND COALESCE(is_active, false)
               AND owner_store_id = v_store) s
     WHERE np <> price;
  END IF;

  -- 8. El cambio. La bandera (local a esta transacción) deja pasar estos
  --    UPDATE por el trigger products_price_guard, como en raise_product_price.
  PERFORM set_config('app.price_raise', '1', true);
  UPDATE public.products
     SET price = CASE WHEN p_mode = 'same' THEN v_value ELSE round(price + v_value, 2) END
   WHERE parent_group_id = p_group_id
     AND COALESCE(is_active, false)
     AND owner_store_id = v_store
     AND price <> CASE WHEN p_mode = 'same' THEN v_value ELSE round(price + v_value, 2) END;
  PERFORM set_config('app.price_raise', '', true);

  -- 9. El precio con el que nacen las tallas nuevas del modelo.
  UPDATE public.product_groups
     SET default_price = CASE
           WHEN p_mode = 'same' THEN v_value
           WHEN round(COALESCE(v_default, 0) + v_value, 2) > 0 THEN round(COALESCE(v_default, 0) + v_value, 2)
           ELSE default_price
         END
   WHERE id = p_group_id;

  RETURN jsonb_build_object(
    'group_id', p_group_id,
    'variants', v_count,
    'changed',  v_changed,
    'mode',     p_mode,
    'value',    v_value
  );
END;
$$;

REVOKE ALL ON FUNCTION public.set_model_price(uuid, text, numeric, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_model_price(uuid, text, numeric, integer) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. Nadie se da a sí mismo los permisos. El trigger profiles_perm_guard ya
--    existe (db/novedades_01_…sql) y usa esta función: no hace falta
--    volver a crearlo.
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
     AND NEW.can_fiar IS NOT DISTINCT FROM OLD.can_fiar THEN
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

NOTIFY pgrst, 'reload schema';

-- ----------------------------------------------------------------------------
-- 6. Verificación. Esperado:
--    columna = 1, con_bajar_precios = 0 (la primera vez),
--    check_price_changes = CHECK ((new_price <> old_price)),
--    rpc_precio, rpc_modelo, guard_protege, trigger_permisos y
--    permisos_rpc en true.
-- ----------------------------------------------------------------------------
SELECT
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles'
      AND column_name = 'can_lower_prices')                                                   AS columna,
  (SELECT COUNT(*) FROM public.profiles WHERE can_lower_prices)                               AS con_bajar_precios,
  (SELECT string_agg(pg_get_constraintdef(oid), ' | ')
     FROM pg_constraint
    WHERE conrelid = 'public.price_changes'::regclass AND contype = 'c')                       AS check_price_changes,
  (SELECT prosecdef AND prosrc LIKE '%can_lower_prices%' FROM pg_proc
    WHERE oid = 'public.raise_product_price(uuid, numeric)'::regprocedure)                     AS rpc_precio,
  (SELECT prosecdef AND prosrc LIKE '%can_lower_prices%' FROM pg_proc
    WHERE oid = 'public.set_model_price(uuid, text, numeric, integer)'::regprocedure)          AS rpc_modelo,
  (SELECT prosrc LIKE '%can_lower_prices%' FROM pg_proc
    WHERE oid = 'public.profiles_perm_guard()'::regprocedure)                                  AS guard_protege,
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'profiles_perm_guard' AND NOT tgisinternal) AS trigger_permisos,
  (    has_function_privilege('authenticated', 'public.raise_product_price(uuid, numeric)', 'EXECUTE')
   AND has_function_privilege('authenticated', 'public.set_model_price(uuid, text, numeric, integer)', 'EXECUTE')
   AND NOT has_function_privilege('anon', 'public.raise_product_price(uuid, numeric)', 'EXECUTE')
   AND NOT has_function_privilege('anon', 'public.set_model_price(uuid, text, numeric, integer)', 'EXECUTE')) AS permisos_rpc;
