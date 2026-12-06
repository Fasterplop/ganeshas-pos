# GaneshaStores POS · Estado y registro

Este archivo dice **dónde está el proyecto hoy**. El porqué de cada módulo está en el README; las
reglas de trabajo, en `CLAUDE.md`. Se actualiza al terminar cada sesión de trabajo.

El repositorio es público: aquí no van nombres de personas, cifras del negocio, precios de
propuestas ni identificadores de servicios.

## Estado (2026-12-06)

- **Producción:** `pos.ganeshastores.com`, commit `ceb91e8` (2026-11-23), desplegado ese mismo día.
  GitHub y el servidor están en el mismo commit. Recompilado el 2026-12-06, sin cambiar de commit,
  para incrustar la clave publishable nueva.
- **Base de datos:** Supabase. El plan actual no hace copias automáticas.
- **Último respaldo:** 2026-12-05, completo (esquema y datos), con una restauración ensayada en
  local. Se guarda fuera del repo, con una segunda copia cifrada. Se repite a mano de vez en cuando.
- **En curso:** paso a las claves nuevas de Supabase (*publishable* y *secret*), porque las heredadas
  se retiran a principios de 2027. Sin cambios de código: solo cambian los valores. Hecho: equipo de
  desarrollo, n8n, servidor del POS y tienda online (2026-12-06). Falta: que cada tienda recargue
  la pestaña del POS y, desde el 2026-12-20 y antes de enero, desactivar las heredadas en el panel.
- **Equipo de desarrollo:** entorno rehecho el 2026-12-06 en un equipo nuevo (ver Registro).

## Migraciones aplicadas en producción

Las migraciones se pegan a mano en el SQL Editor de Supabase. Aquí se anota cada una **el día que
se aplica**, con la verificación que devuelve el archivo.

Lo anterior al 2026-12-05 no se anotó en su momento. La tabla recoge lo que se comprobó ese día en
el esquema de producción (solo lectura), no la fecha real de aplicación.

| Archivo | Aplicado el | Cómo consta |
|---|---|---|
| `db/fiado_01_enum.sql`, `db/fiado_02_schema.sql` | Antes del 2026-12-05 | Existen `fiado_payments` y sus funciones |
| `db/precio_modelo_01.sql` | Antes del 2026-12-05 | Existe `store_settings` con `model_price_enabled` |
| `db/cashea_initial_method.sql` | Antes del 2026-12-05 | Existen las columnas en `sales` |
| `db/traslados_01.sql` | Antes del 2026-12-05 | Existen las tablas de envíos entre tiendas y sus funciones |
| `db/finanzas_*.sql` | Antes del 2026-12-05 | Existen las tablas `fin_*` |
| `db/rls_01_activar.sql` | Sin confirmar bloque a bloque | Las 39 tablas tienen RLS activa |
| El resto de `db/` | Sin comprobar archivo por archivo | — |

## Pendiente

- **Técnico, ya anotado en el README:** confirmar bloque a bloque `db/rls_01_activar.sql`; cobro
  dentro de un RPC; canje y venta en una transacción;
  recortar los espacios de los nombres al guardar.
- **De documentación:** módulos 16 (Fiado) y 17 (menú compacto y Resumen de Finanzas) en el README.
- **De operación:** llevar el esquema base de la base a `db/` (hoy solo está en el respaldo);
  versionar la configuración de pm2 y el script de despliegue.

## Servicios externos: ¿en uso?

| Servicio | Estado | Comprobado el |
|---|---|---|
| WhatsApp tras la venta (n8n y Meta) | Los dos flujos publicados. Última ejecución guardada: 2026-11-24, correcta. Solo se dispara con clientes que dieron su consentimiento, así que días sin ejecuciones pueden ser normales | 2026-12-06 |
| Conector de Finanzas (ChatGPT y Claude) | Sin comprobar | — |

## Cómo se mantiene este archivo

1. Al aplicar un SQL en Supabase, se anota la fila **ese mismo día**.
2. Al hacer un respaldo, se cambia la línea «Último respaldo».
3. Al desplegar, se cambia la línea «Producción».
4. El «Registro» recoge solo lo que no cabe en una tabla: incidentes, cambios de equipo y
   decisiones de operación.

## Registro

- **2026-12-06, claves nuevas de Supabase en el equipo de desarrollo.** Se crean en el panel una
  publishable y una secret por componente (servidor del POS, n8n, desarrollo). En el `.env.local`
  local se cambian los dos valores; los nombres de las variables siguen igual. Probado en
  `npm run dev`, en solo lectura: inicio de sesión, Inventario, Usuarios (cliente de servicio) y
  archivos de Finanzas. Las claves heredadas siguen activas, así que todo se puede deshacer.
  Ese mismo día, en n8n, la credencial de Supabase (la única que hay) pasa a la secret propia de
  n8n; la prueba de conexión de n8n da correcto.
  Y en el servidor del POS: un script de un solo uso (fuera del repo) prueba las dos claves contra
  Supabase antes de escribir, guarda una copia del `.env.local` anterior, cambia las dos líneas,
  recompila (menos de un minuto) y recarga las dos instancias. Comprobado después: las dos variables
  tienen clave nueva, la compilación lleva la publishable nueva, `/login` responde y, con una cuenta
  `owner`, Usuarios carga (cliente de servicio). En pm2 no hay variables de Supabase guardadas, así
  que el servidor lee las claves solo del `.env.local`. Las páginas del POS abiertas desde antes
  siguen con la clave vieja hasta que se recarguen.
  Y en la tienda online, que usa el mismo proyecto para la consulta de puntos: la publishable en su
  `.env` del servidor, con un script hermano (prueba antes con la misma consulta, copia, una línea,
  reinicio solo de la tienda). Comprobado con una cédula inexistente: responde «no encontramos
  puntos», no «no disponible». El despliegue automático de la tienda no reescribe ese `.env`.
  Confirmado con el dueño del proyecto: nada más usa este proyecto de Supabase. Con eso, la lista
  de consumidores está cerrada: POS, n8n y tienda online.
- **2026-12-06, entorno rehecho.** Se añaden `CLAUDE.md` y esta bitácora: hasta hoy el repo no
  tenía ninguno de los dos, y el estado del proyecto vivía en la memoria local de las sesiones de
  trabajo. En el equipo nuevo, sobre `ceb91e8`: `npm ci` instala, `npm run build` compila (con
  valores de relleno, sin tocar la base) y `npm run lint` da 69 errores y 23 avisos, que ya estaban
  en el código. Falta crear `.env.local` (lo hace Luis, desde el panel de Supabase) para poder
  usar `npm run dev`.
- **2026-12-05, cambio de equipo.** El disco del equipo de desarrollo falló el 2026-12-02. El repo
  se clonó de nuevo desde GitHub (`master` en `ceb91e8`); el servidor estaba en el mismo commit, así
  que no se perdió código. **Se perdieron** la carpeta `backups/` (los respaldos anteriores de la
  base y las hojas de análisis), `.env.local`, los documentos de `docs/` que no se habían subido y
  el banco de pruebas local de los SQL. Por eso «el respaldo del 19-oct» y «del 12-nov» que cita el
  README se refieren a copias que ya no existen. Ese mismo día se hizo un respaldo nuevo y completo.
