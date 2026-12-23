# GaneshaStores POS · instrucciones para Claude Code

Punto de venta, inventario y finanzas de dos tiendas (Ropa y Juguetes), **en producción y en uso
todos los días**. Next.js (App Router) + Supabase. Lee el README antes de tocar un módulo: explica
el porqué de cada decisión. El estado del día está en `docs/PROGRESS.md`.

## Lo que no se hace sin que Luis lo apruebe

- Aplicar SQL en Supabase, desplegar, tocar el servidor, n8n o Meta. Claude prepara; Luis aprueba.
- Ejecutar los scripts de `scripts/` contra la base. Usan la clave de servicio, y
  `backfill-ropa-variants.mjs --apply` escribe en producción.
- Cambiar `handleCheckout` o `usePOSStore` «de paso»: son la caja. Lo nuevo se añade alrededor.
- Leer o imprimir `.env.local`.

## Entorno local

- `npm ci`, `npm run dev`, `npm run lint`, `npm run build`. No hay pruebas automáticas.
- `npm run lint` ya parte de errores anteriores (69 el 2026-12-06, sobre `ceb91e8`): un cambio no
  debe añadir más. `npm run build` sí tiene que terminar sin errores.
- `.env.local` no está en el repo. Para desarrollar bastan tres variables, que se copian del panel
  de Supabase directamente al archivo: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`
  y `SUPABASE_SERVICE_ROLE_KEY`. Los valores nunca pasan por el chat ni por un commit.
- Las variables conservan su nombre, pero guardan claves del formato nuevo de Supabase:
  `NEXT_PUBLIC_SUPABASE_ANON_KEY` lleva la *publishable* (`sb_publishable_…`) y
  `SUPABASE_SERVICE_ROLE_KEY` una *secret* (`sb_secret_…`). Cada sitio tiene su propia secret (en el
  equipo de desarrollo, la `desarrollo`), para poder revocar una sin tocar las demás. Comprobar el
  archivo sin ver valores: `node D:/dev/_recuperacion/scripts/pos-env-comprobar.mjs` (lo ejecuta Luis).
- **No hay base de pruebas: `npm run dev` trabaja contra la base de producción.** En el navegador se
  prueba en solo lectura. Lo que escribe (un SQL nuevo, un RPC) se prueba antes en una base local,
  sobre un respaldo.

## Base de datos

- Las migraciones son archivos de `db/` que **se pegan a mano** en el SQL Editor, enteros, con las
  tiendas cerradas y **después de un respaldo**. Orden: primero el SQL, después el front.
- Cada archivo lleva cabecera: por qué, qué crea, cómo aplicar, cómo verificar, cómo volver atrás.
  Termina con un SELECT de verificación.
- **Toda tabla nueva lleva sus políticas en el mismo archivo.** Un trigger (`ensure_rls`) le activa
  RLS al nacer; sin políticas queda muda y PostgREST devuelve vacío sin error.
- **Cada función SQL vive en un solo archivo.** Para cambiarla se edita ese archivo, no se copia.
- Un valor nuevo de un enum va en un archivo aparte del que lo usa.
- Las vistas llevan `security_invoker = on`.
- El esquema base (`stores`, `profiles`, `customers`, `products`, `store_stock`, `sales`,
  `sale_items`) y `get_user_store()` / `get_user_role()` se crearon a mano: **no están en `db/`**.
  `db/` solo trae lo añadido después.
- La fecha del negocio se calcula en el servidor, en `America/Caracas`. Nunca con el reloj del
  navegador ni con `current_date` (la base corre en UTC).
- Al aplicar un SQL se anota ese mismo día en `docs/PROGRESS.md`.

## Seguridad

- La clave anónima viaja en el navegador. Esconder un botón no protege nada: cada regla se valida
  en un RPC `SECURITY DEFINER` o en una política.
- Los roles viven en `src/lib/roles.ts`. Añadir uno son seis pasos, listados en ese archivo.
- La clave de servicio solo en código de servidor (`src/lib/supabase/admin.ts`).
- Solo n8n habla con Meta. El POS nunca tiene el token de WhatsApp.
- De una tarjeta solo se guardan alias, banco y últimos 4 dígitos.

## Reglas que se rompen sin avisar

- `v_products_priced` y `effective_product_price(uuid)` calculan el precio con oferta: **las dos
  expresiones tienen que ser idénticas**, o todo cambio de producto falla con `TOTAL_MISMATCH`.
- El crédito de un cambio: la expresión del RPC y `creditRatio` (`src/lib/exchange.ts`) son la misma.
- Las tres cuentas de Cashea viven en `src/lib/cashea.ts` y las usan Reportes y Finanzas. Crediagro
  usa las mismas cuentas **y las mismas columnas** `cashea_initial_*`: de quién es una inicial lo dice
  el método de pago (`financieraDe`). Quien sume iniciales sin mirarlo mezcla las dos.
- El saldo de las cuentas de Finanzas es manual: ningún pago lo mueve.
- El front **degrada** si falta un SQL: una pantalla nueva debe decir qué archivo falta, no romperse.
- Supabase devuelve como mucho 1000 filas: las consultas largas se paginan.
- El sistema asume exactamente dos tiendas activas.

## Al terminar un cambio

- Sección en el README (qué hace, por qué, cómo instalar, cómo se probó, cómo degrada).
- `docs/PROGRESS.md` al día: migración aplicada, despliegue, respaldo.
- Commit en español: «módulo: qué cambió para quien usa la tienda». Directo a `master`.
- `npm run build` sin errores, `npm run lint` sin errores nuevos, y la lista de pruebas para el
  dueño.
- **Al cerrar cada sesión de trabajo: commit y push.** Lo que solo está en este equipo se pierde
  con el equipo.

## El repositorio es público

- Nada de nombres de empleados, clientes o proveedores, ni teléfonos, ni cifras del negocio, en
  código, SQL, README, bitácora o commits. Los informes y las propuestas para el dueño no se suben.
- Tampoco precios de propuestas ni datos de cobro: eso vive fuera del repo.
- En los flujos de n8n versionados, marcadores (`REEMPLAZAR_…`), no identificadores reales.
- `.env*` y `backups/` están en `.gitignore` y ahí se quedan. Antes de cada commit, `git status`:
  si aparece un archivo que no esperabas, no se sube.

## Despliegue

- Manual, por SSH, con el script de despliegue que vive en el servidor. Un push a `master` no
  despliega nada por sí solo.
- Solo con aprobación expresa de Luis, sabiendo qué commits entran, y en un momento de poca
  actividad de la tienda.
- En el servidor conviven otros servicios: nunca `pm2 … all`.
