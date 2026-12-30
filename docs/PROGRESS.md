# GaneshaStores POS · Estado y registro

Este archivo dice **dónde está el proyecto hoy**. El porqué de cada módulo está en el README; las
reglas de trabajo, en `CLAUDE.md`. Se actualiza al terminar cada sesión de trabajo.

El repositorio es público: aquí no van nombres de personas, cifras del negocio, precios de
propuestas ni identificadores de servicios.

## Estado (2026-12-30)

- **Páginas en el módulo 26 y Gani fuera del teléfono, pedidos del 2026-12-30:** desplegado
  ese mismo día. No lleva SQL. El asistente de Instagram puede pedir hasta 100
  productos por página y seguir con `offset`; Gani queda solo en la computadora.
- **Módulo 27 (lo que pasas a la otra tienda ya es de esa tienda), aprobado por el dueño:**
  SQL aplicado y desplegado el 2026-12-26, con las tiendas cerradas. Faltan las pruebas en la
  tienda («Pendiente del módulo 27»).
- **Revisión del costo del inventario:** el dueño vio un salto y quiere saber si es un error.
  Comparados los respaldos del 5, 10 y 22 de diciembre y el dato del 26
  (`db/inventario_00_diagnostico.sql`, solo lee), no hay ningún salto: del 22 al 26 bajó casi lo
  mismo que se vendió, sin productos nuevos ni cambios de precio. Falta que el dueño diga dónde vio
  la cifra anterior. Las cifras no van aquí.
- **Módulo 26 (inventario para el asistente de Instagram), pedido del 2026-12-24:** desplegado
  ese mismo día, con las tiendas cerradas. No lleva SQL. Entregado y en uso.
- **Módulo 25 (Crediagro en la caja), aprobado por el dueño el 2026-12-23:** SQL aplicado y
  desplegado ese mismo día. Faltan las pruebas en la tienda («Pendiente del módulo 25»).
- **Módulo 24 (cambios en los que sobra dinero, venta completa e Historial de devoluciones),
  aprobado por el dueño el 2026-12-22:** SQL aplicado y desplegado ese mismo día. Faltan las
  pruebas en la tienda («Pendiente del módulo 24»).

- **Corregir venta (módulo 21): corregir con qué se pagó la inicial de Cashea.** Pedido del
  2026-12-15. SQL aplicado y desplegado ese mismo día. Falta la prueba del dueño (ver «Pendiente:
  inicial de Cashea en Corregir venta»).
- **Módulo 23 (Buscar venta), aprobado por el dueño el 2026-12-13:** SQL aplicado y desplegado ese
  mismo día; desde el 2026-12-14, en el teléfono solo lo ve el dueño, y cada venta lleva su
  desglose. Faltan las pruebas en la tienda («Pendiente del módulo 23»).

- **Producción:** `pos.ganeshastores.com`, commit `93d071b`, desplegado el 2026-12-30 a las 11:36
  (hora de Caracas, a pedido de Luis, con las tiendas abiertas y el servidor sin carga; la recarga de
  pm2 es escalonada): páginas en el módulo 26 y Gani fuera del teléfono. Sin cambios de dependencias.
  Comprobado desde fuera: `/login` 200; `/dashboard`, `/pos`, `/inventory` y `/finanzas` sin sesión
  redirigen a `/login`; `/api/asistente` y `/api/mcp` (POST) sin sesión dan 401;
  `/api/instagram/inventario` sin token o con uno falso, 401, y con POST, 405; la tienda en línea
  responde 200. Las dos instancias en línea y sin errores nuevos en el log. Antes: `815dbd8`
  (2026-12-26, 22:27, aprobado por Luis, tiendas cerradas): módulo 27. Sin cambios de dependencias.
  Comprobado desde fuera: `/login` 200; `/inventory`, `/traslados`, `/pos` y `/vendido` sin sesión
  redirigen a `/login`; la tienda en línea responde 200. Las dos instancias en línea y sin errores
  nuevos en el log. Antes: `a9d4d83` (2026-12-24, hacia las 22:15, aprobado por Luis, tiendas cerradas): módulo 26, inventario para el
  asistente de Instagram. Sin cambios de dependencias. Comprobado desde fuera: `/login` 200,
  `/dashboard` y `/pos` sin sesión redirigen a `/login`, `/api/instagram/inventario` sin token o con
  uno falso da 401 y con POST o DELETE 405, `/api/mcp` (POST) y `/api/fin-agent/context` sin token
  dan 401 y la tienda en línea responde 200. Sin errores nuevos en el log. Antes: `4e8124e`
  (2026-12-23, hacia las 14:34): módulo 25, Crediagro en la caja. Comprobado desde fuera: `/login` 200, `/dashboard`, `/pos`, `/buscar-venta`,
  `/novedades`, `/users`, `/finanzas/cashea` y `/finanzas/crediagro` sin sesión redirigen a
  `/login`, `/api/asistente` y `/api/mcp` (POST) sin sesión dan 401, `/crediagro.png` es el del
  repo y la tienda en línea responde 200. Antes: `9eec7d6` (2026-12-22, 21:45): módulo 24 y el botón
  «Cámara» de Buscar venta en el teléfono. Antes: `893f39e` (2026-12-15,
  21:20): Corregir venta corrige con qué se pagó la inicial de Cashea. Antes: `9e3b359` (2026-12-14, 22:43, a
  pedido de Luis): Buscar venta con el desglose de cada venta. Antes:
  `107cc66` (2026-12-14, 9:51, con las tiendas abiertas, a pedido de Luis; la recarga de pm2 es
  escalonada): Buscar venta en el teléfono solo para el dueño. Antes: `e35dd9b` (2026-12-13,
  22:27, aprobado por Luis), con el módulo 23; ese día también `/vendido` redirigía a `/login` y
  `/api/mcp` daba 401. Antes: `7fb606d` (2026-12-11,
  11:57, con las tiendas abiertas, a pedido de Luis): en el teléfono, Gani pasa al final del menú.
  Antes, `75ede87` (2026-12-10, 22:46), con el arreglo de modo oscuro `0d81533`. Los módulos 20, 21
  y 22 entraron a las 22:31 con `5810e41`; antes estaba `8f8c9d4` (2026-12-07).
- **Base de datos:** Supabase. El plan actual no hace copias automáticas.
- **Último respaldo de la base:** 2026-12-26 (carpeta `20261226-2118`), completo (esquema y datos: 41
  tablas, 36.478 filas), antes del SQL del módulo 27. Los anteriores son del 2026-12-22
  (`20261222-1925`) y del 2026-12-10 (`20261210-2116`). El del 2026-12-05 tiene una restauración ensayada en local. Se hace a mano (`respaldo-pos.ps1`); el
  respaldo automático diario del equipo solo cifra y copia a OneDrive los volcados que ya existen,
  no vuelca la base. `respaldo-pos.ps1` se lanza en una ventana propia de PowerShell 7 (pide datos
  ocultos), no desde la sesión de Claude.
- **Auth de Supabase:** registro público de cuentas desactivado (2026-12-07). Las cuentas se crean
  solo desde Usuarios, con la API de administrador.
- **Repositorio:** sigue público por decisión del 2026-12-07. El `.gitignore` excluye volcados,
  exportaciones, informes, capturas y credenciales; lo que se ponga en `public/` lo sirve la web a
  cualquiera.
- **En curso:** paso a las claves nuevas de Supabase (*publishable* y *secret*), porque las heredadas
  se retiran a principios de 2027. Sin cambios de código: solo cambian los valores. Hecho: equipo de
  desarrollo, n8n, servidor del POS y tienda online (2026-12-06). Falta: que cada tienda recargue
  la pestaña del POS y, desde el 2026-12-20 y antes de enero, desactivar las heredadas en el panel.
- **Equipo de desarrollo:** entorno rehecho el 2026-12-06 en un equipo nuevo (ver Registro).
- **Módulos 18 (subir y bajar precios) y 19 (códigos sin repetir):** SQL aplicado y desplegado el
  2026-12-07. Faltan las pruebas en la tienda y el diagnóstico de códigos (abajo).
- **Módulos 20, 21 y 22 (aprobados por el dueño el 2026-12-10), en producción desde ese día:**
  «Vendido y stock» y «Qué pedir» (20), corregir una venta (21) y Gani 🐘, el asistente del POS, más
  ventas y stock en el ChatGPT del dueño (22). Toda la IA va con OpenAI. Probados en producción con
  una cuenta de dueño; el arreglo de modo oscuro (`0d81533`) se desplegó a las 22:46. Pendientes,
  abajo.

## Pendiente del módulo 27 (lo que pasas ya es de esa tienda)

Respaldo, SQL y despliegue hechos el 2026-12-26. La lista de lo que convirtió el 03, con los códigos
nuevos, está guardada fuera del repo. Falta:

1. Que las tiendas recarguen la página una vez.
2. **Pruebas en la tienda:**
   - Enviar algo que la otra tienda ya tiene: pregunta «¿Unirlo?». Decir que sí y confirmar allá: se
     suma a su producto.
   - Enviar parte de algo que la otra tienda no tiene y confirmar: allá sale con código propio y
     lápiz; cambiarle el precio y ver que en la primera no se mueve.
   - Enviar todas las unidades de otro: en la primera tienda deja de salir.
   - Pasar por la caja una pieza con la etiqueta vieja: entra directo, al precio de esa tienda.
   - En Inventario ya no queda nada con unidades marcado «De Tienda de…».

## Pendiente del módulo 26 (inventario para el asistente de Instagram)

1. **Token: creado el 2026-12-24** y guardado en 1Password por Luis.
2. **Servidor:** la línea `INSTAGRAM_API_TOKEN_SHA256=…` (la huella, no el token) está en
   `/root/ganeshas-pos/.env.local` desde el 2026-12-24. Copia previa del archivo:
   `/root/respaldos-env/ganeshas-pos/env.local.antes-instagram`.
3. **Desplegado el 2026-12-24 hacia las 22:15** (`a9d4d83`, aprobado por Luis). Las tiendas recargan
   la página una vez.
4. **Probado con el token de verdad el 2026-12-24** (lo ejecutó Luis): responde 200 con productos,
   precio y unidades por tienda. Falta comparar un producto con Inventario.
5. **Entregado:** el asistente ya lo usa (2026-12-30).
6. **Páginas, desplegadas el 2026-12-30** (`93d071b`). En el log del servidor, la misma consulta del
   asistente (`limite=100`) pasó a responder unas cinco veces más datos: ya recibe los 100. Falta
   verlo pedir la segunda página (`offset=100`); eso lo programa quien lleva el asistente.

## Pendiente del módulo 25 (Crediagro en la caja)

1. **Volcado de la base antes del SQL:** Luis decidió el 2026-12-23 usar el de la víspera
   (`20261222-1925`). Es de antes del SQL del módulo 24 y no tiene las ventas del 23.
2. **SQL: los tres aplicados el 2026-12-23**, con su verificación en la tabla de migraciones.
3. **Desplegado el 2026-12-23 hacia las 14:34** (`4e8124e`, aprobado por Luis). Las tiendas recargan
   la página una vez.
4. **Pruebas en la tienda:**
   - Con una cajera: una venta real con Crediagro, con su inicial y con qué se pagó. Al lado, una
     con Cashea, como siempre.
   - Con el dueño: en Reportes, «Ventas con Crediagro» e «Iniciales cobradas»; en Finanzas, la
     pestaña Crediagro; en Usuarios, «Crediagro en la caja» en Sí para las dos tiendas.
5. **Del dueño:** el logo original en PNG, si lo consigue (hoy sale de la foto que mandó).

## Pendiente del módulo 24 (cambios con sobrante, el ojo y las devoluciones)

1. **Volcado de la base antes del SQL: hecho el 2026-12-22** (`20261222-1925`; su esquema todavía no
   tiene la columna nueva).
2. **SQL: aplicado el 2026-12-22**, con su verificación en la tabla de migraciones. El POS desplegado
   sigue funcionando con él.
3. **Desplegado el 2026-12-22 hacia las 21:45** (`9eec7d6`, aprobado por Luis). Las tiendas recargan
   la página una vez.
4. **Pruebas en la tienda:**
   - Con una cajera: un cambio real en el que lo nuevo valga menos que lo devuelto. La ventana dice
     cuánto queda para la tienda y deja confirmar.
   - Con el dueño: ese cambio sale en Novedades, con el contador rojo, y el total del día no sube
     por ese monto. En el Historial de Transacciones, el ojo de esa fila abre lo que compró y lo
     que cambió; el de una venta normal, su desglose.
   - En Buscar venta, «Historial de devoluciones»: sale el cambio, se encuentra por producto, por
     código y por cliente, y «Ver venta original» abre la venta.
   - Un cambio normal, con diferencia, como siempre.
5. **De paso:** en el teléfono, en Buscar venta, el botón «Cámara» se salía de su recuadro (51 px a
   390 de ancho). Corregido el mismo día; en la computadora mide igual.

## Pendiente: inicial de Cashea en Corregir venta (módulo 21)

1. **Volcado de la base antes del SQL: por confirmar.** Al desplegar, en `D:\respaldos\ganeshas-pos` la
   última carpeta seguía siendo `20261210-2116`. El SQL solo reemplaza una función (no toca
   tablas ni datos), pero hace falta un volcado al día: desde el 2026-12-10 entraron dos SQL.
2. **SQL: aplicado el 2026-12-15**, con su verificación en la tabla de migraciones.
3. **Desplegado el 2026-12-15 hacia las 21:20** (`893f39e`, aprobado por Luis).
4. **Prueba del dueño:** en Registro de Ventas, ✎ Corregir en la venta con Cashea mal anotada.
   Arriba dice «el método de la venta no se cambia; con qué se pagó la inicial, sí». Cambiar el
   método de la inicial (o marcar «Inicial dividida» y repartirla), escribir el motivo y guardar.
   La fila queda «✎ Corregida» con el antes y el después, el desglose de Reportes de ese día suma
   la inicial en el método nuevo, y Buscar venta muestra «Inicial en …» con el método nuevo.

## Pendiente del módulo 23 (Buscar venta)

1. **Volcado de la base antes del SQL: por confirmar.** Luis lo dio por hecho el 2026-12-13, pero
   en `D:\respaldos\ganeshas-pos` no hay carpeta nueva (la última es `20261210-2116`). Averiguar
   dónde quedó o, si no se hizo, hacer uno ahora (`respaldo-pos.ps1`, en su propia ventana).
2. **SQL: aplicado el 2026-12-13**, con su verificación en la tabla de migraciones.
3. **Desplegado el 2026-12-13 hacia las 22:27** (`e35dd9b`, aprobado por Luis). El 2026-12-14 a
   las 9:51, `107cc66`: en el teléfono solo lo ve el dueño. A las 22:43, `9e3b359`: el desglose
   de cada venta.
4. **Sin probar en el navegador todavía:** la extensión de Chrome no estaba conectada al desplegar.
   La primera prueba con datos reales es la del dueño, abajo.
5. **Pruebas en la tienda:**
   - Con la cuenta del dueño: «Buscar venta» sale en el menú, debajo de Registro de Ventas.
     Escanear un producto vendido hace poco: salen sus ventas completas, la más reciente primero.
     Escanear un segundo producto de una de esas ventas: esa venta sube con «✓ Tiene los 2».
     Probar «Este mes», «Mes pasado» y el filtro por cliente. En una venta con Cashea, el
     desglose dice la inicial y con qué se pagó, igual que esa venta en Registro de Ventas. «🔁 Cambiar» abre la ventana de
     cambio con la venta correcta (se puede cerrar sin registrar nada).
   - En Usuarios: la columna «Buscar venta» sale en cajeros y vendedores (No / Sí); el dueño dice
     «Siempre». Encenderla a una cajera.
   - Con esa cajera, en la computadora: ve «Buscar venta» y la usa. Hacer un cambio real desde
     ahí. En el teléfono (con y sin modo teléfono) no le sale en el menú, y si escribe
     `/buscar-venta` ve «se usa desde la computadora». Con la cuenta del dueño, en el teléfono, sí
     sale.
   - Apagar el permiso: al recargar, el ítem desaparece y escribir `/buscar-venta` la lleva a su
     pantalla de inicio.

## Pendiente de los módulos 20, 21 y 22

1. **Volcado nuevo de la base: hecho el 2026-12-10 a las 22:16.** Los tres SQL se volvieron a probar
   en local sobre ese esquema, sin diferencias.
2. **OpenAI: hecho el 2026-12-10.** En la cuenta del dueño en platform.openai.com: saldo prepagado
   con recarga automática, límite de la organización de 10 USD al mes **aplicado** (al llegar, las
   peticiones fallan con 429 y Gani lo dice), avisos al 80 % y al 100 %, y proyecto «GaneshaStores
   POS». Dos claves de *service account* en ese proyecto: `pos-desarrollo` (con su propio tope) y
   `pos-servidor`, en 1Password. La del servidor está en `/root/ganeshas-pos/.env.local` como
   `OPENAI_API_KEY` (copia previa en `.env.local.antes-openai`); se carga en el próximo despliegue.
   Nunca en el chat ni en Git. Sin la clave, el botón 🐘 no aparece.
3. **SQL: aplicados el 2026-12-10** (los tres, con su verificación en la tabla de migraciones).
4. **Desplegado el 2026-12-10 a las 22:31** (`5810e41`, aprobado por Luis, con las tiendas cerradas).
5. **ChatGPT del dueño: herramientas refrescadas el 2026-12-10** (Plugins → «Finanzas Ganesha» →
   *Refresh tools*). Respondió «qué se acaba en Juguetes» y «lo más vendido» con datos reales y sin
   tocar la Bandeja; los números coinciden con «Vendido y stock».
6. **Pruebas hechas el 2026-12-10, con una cuenta de dueño:** «Vendido y stock» (búsqueda de una
   línea y «Qué pedir») y Gani (ventas del mes y una pregunta de Finanzas). En modo oscuro, algunas
   celdas y campos se veían casi en blanco: corregido en `0d81533`.
7. **Pendiente:**
   - Gani como cajera, en vivo: precio, stock y puntos sí; «¿cuánto se vendió este mes?» tiene que
     responder que eso solo lo ve el dueño, aunque insista. Hace falta una sesión de cajera abierta.
   - El dueño: ✎ Corregir una venta real mal anotada, con su motivo (la fila queda «✎ Corregida» y
     al tocarla se ve el antes y el después), y contarle a su equipo que Gani existe.
   - Inventario: «Vendido y stock» muestra al menos un producto con stock negativo (se vendió más
     de lo registrado). No es un error de lo nuevo: hay que corregir el conteo en Inventario.
   - A los pocos días: el gasto en el panel de OpenAI y las filas de `assistant_usage`. Primera
     medida (2026-12-10): las 2 preguntas de prueba a Gani fueron 4 peticiones y 13.518 tokens, con
     56 % leído de caché: alrededor de una décima de centavo de dólar.

## Pendiente de los módulos 18 y 19

1. Códigos repetidos de antes: `db/codigos_00_diagnostico.sql` se corrió el 2026-12-07. Hay 11
   números repetidos entre tiendas: en 10 los dos productos siguen activos y en 1 uno está
   eliminado. No provocan ventas equivocadas (la caja y la pistola leen el código completo). El
   resumen con la lista está en OneDrive para el dueño, con la sugerencia de dejarlos como están;
   si decide cambiar alguno, hay que preparar los códigos nuevos (el botón «Cambiar código» del
   inventario no propone uno libre) y reimprimir sus etiquetas.
2. Pruebas en la tienda:
   - Usuarios: la columna dice «Precios» con No / Subir / Subir y bajar. Poner «Subir y bajar» a la
     cuenta que lo necesita (pide confirmación; queda en ámbar).
   - Con esa cuenta, en Inventario, ✏️ de un producto (Reponer Stock): bajar el precio. Debajo dice
     «▼ Baja de …» en rojo; Guardar funciona y el precio nuevo se ve en la lista.
   - En el 💲 de un modelo (si está encendido en esa tienda): bajar todas las tallas.
   - Con la cuenta del dueño, Novedades: las dos bajadas salen como «Bajada de precio», en rojo.
   - En Usuarios, volver a «Subir». Con la cuenta de la cajera, recargar Inventario: bajar ya no
     deja guardar («Solo se puede subir»).
   - Crear un producto nuevo en cada tienda: el código sale como siempre (`ROP-…` / `JUG-…`).

## Migraciones aplicadas en producción

Las migraciones se pegan a mano en el SQL Editor de Supabase. Aquí se anota cada una **el día que
se aplica**, con la verificación que devuelve el archivo.

Lo anterior al 2026-12-05 no se anotó en su momento. La tabla recoge lo que se comprobó ese día en
el esquema de producción (solo lectura), no la fecha real de aplicación.

| Archivo | Aplicado el | Cómo consta |
|---|---|---|
| `db/traslados_02_propios.sql` (módulo 27) | 2026-12-26 | Verificación: `llegadas_nuevas`, `recibir`, `deshacer`, `abiertas` y `ayudantes_cerrados` en true; `ya_pasado`: 36 productos (24 en Juguetes, 12 en Ropa) |
| `db/traslados_03_lo_ya_pasado.sql` (módulo 27, una sola vez) | 2026-12-26 | Verificación: `suma_igual` en true, `siguen_ajenos` 0, `con_copia_propia` 23, `cambiaron_de_tienda` 13 (los 36 del 02) |
| `db/crediagro_01_enum.sql` (módulo 25) | 2026-12-23 | Verificación: `metodo_crediagro` en true |
| `db/crediagro_02_interruptor.sql` (módulo 25) | 2026-12-23 | Verificación: `columna` y `regla` en true, `tiendas_encendidas` 2, `tiendas` 2 |
| `db/ventas_correccion_02_inicial_cashea.sql` (versión del módulo 25) | 2026-12-23 | Verificación: `funcion`, `corrige_inicial`, `con_crediagro`, `cerrada_para_anon` y `abierta_para_dueno` en true |
| `db/exchange_03_discount.sql` (módulo 24) | 2026-12-22 | Verificación: `versiones_de_la_funcion` 1, `parametros` 11, `columna_sobrante`, `valida_sobrante`, `valida_descuento` y `exige_caja_o_dueno` en true, `cambios_con_sobrante` 0. `ventas_que_cambian_de_credito` 7: son los cambios registrados con descuento desde la versión anterior, lo esperado al volver a correr el archivo; la fórmula del crédito no cambió |
| `db/ventas_correccion_02_inicial_cashea.sql` | 2026-12-15 | Verificación: `funcion`, `corrige_inicial`, `cerrada_para_anon` y `abierta_para_dueno` en true |
| `db/buscar_venta_01.sql` | 2026-12-13 | Verificación: `columna` 1, `con_permiso` 0; `guard_protege`, `trigger_permisos`, `indice`, `rpc` y `permisos_rpc` en true |
| `db/asistente_01_ventas.sql` | 2026-12-10 | Verificación: `ventas_por_producto`, `que_pedir`, `sin_ventas`, `resumen_ventas` y `cerradas_para_anon` en true |
| `db/asistente_02_uso.sql` | 2026-12-10 | Verificación: `tabla`, `rls` y `cajero_no_escribe` en true, `politicas` 1 |
| `db/ventas_correccion_01.sql` | 2026-12-10 | Verificación: `tabla`, `rls`, `funcion`, `cerrada_para_anon` y `cajero_no_escribe` en true, `politicas` 1 |
| `db/precios_bajar_01.sql` | 2026-12-07 | Verificación: `columna` 1, `con_bajar_precios` 0, `check_price_changes` = `CHECK ((new_price <> old_price))`, las otras cinco en true |
| `db/codigos_01_sin_repetir.sql` | 2026-12-07 | Verificación: `compara_prefijos` y `cerrada_para_la_api` en true |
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
| Conector de Finanzas (ChatGPT y Claude) | En uso en ChatGPT como plugin (MCP en `/api/mcp`, inicio de sesión OAuth del dueño), conectado desde el 2026-09-23. No depende de los GPT personalizados que OpenAI retira el 2026-12-11. Respondió una consulta de solo lectura (tasa BCV). Herramientas de ventas y stock cargadas (*Refresh tools*) y probadas | 2026-12-10 |

## Cómo se mantiene este archivo

1. Al aplicar un SQL en Supabase, se anota la fila **ese mismo día**.
2. Al hacer un respaldo, se cambia la línea «Último respaldo».
3. Al desplegar, se cambia la línea «Producción».
4. El «Registro» recoge solo lo que no cabe en una tabla: incidentes, cambios de equipo y
   decisiones de operación.

## Registro

- **2026-12-30, páginas en el módulo 26 y Gani fuera del teléfono.** El asistente de Instagram
  necesitaba recorrer búsquedas largas: el tope pasa de 20 a 100 y se añade `offset`. Sin parámetros
  nuevos responde igual que antes, con el mismo formato. Gani se quita del menú del teléfono; con eso
  sobra `useGaniStore`, que solo servía para abrirlo desde ese menú.
- **2026-12-26, módulo 27 y revisión del inventario.** El dueño aprobó la propuesta del 2026-12-22 y
  pidió que, si la otra tienda ya tiene el producto, pregunte si se une. Decisiones: el producto
  cambia de tienda al confirmar, no al enviar (así «Falta algo» y «Deshacer» no cambian); lo ya
  pasado también se convierte. `receive_shipment` y `undo_shipment` se mudan a
  `db/traslados_02_propios.sql`; antes se comprobó que las de producción (esquema del respaldo del
  2026-12-22) eran idénticas a las del repo. Hasta ese respaldo nadie había unido nunca una pieza
  con un producto de la otra tienda. Para la revisión del inventario, Luis autorizó leer de los
  volcados solo productos, stock, precios, cantidades vendidas y traslados, en una base local sin
  red que se borró al terminar. Los cambios de stock no guardan quién los hizo ni cuándo; Luis
  decidió no proponer esa mejora. Esa misma noche Luis hizo el respaldo y aplicó el 02 y el 03, con las tiendas
  cerradas, y se desplegó `815dbd8`.
- **2026-12-24, módulo 26.** Pidieron una ruta de solo lectura para que el asistente de Instagram
  consulte el inventario. Decisiones: token propio, guardado en el servidor solo como sha256 (sin
  tabla nueva, así que sin SQL); separado de Finanzas; talla por rangos, porque una lectura de datos
  reales mostró `39/40` y la misma talla como XXL y 2XL. Las dos funciones que limpian el texto de
  búsqueda de Gani pasan a `src/lib/search.ts`, sin cambios, para que las usen los dos.
- **2026-12-23, módulo 25.** La tienda ya tiene Crediagro y el dueño pidió activarlo: existía la
  propuesta del 2026-11-27, pero no estaba programada. Decisiones: encendido en las dos tiendas, con
  inicial como Cashea, y el logo de la foto que mandó. Crediagro comparte con Cashea las columnas de
  la inicial (README, módulo 25). `correct_sale` cambia en su mismo archivo. La pestaña Cashea de
  Finanzas pasa a un componente que usan las dos.
- **2026-12-22, módulo 24.** El dueño pidió poder terminar un cambio aunque sobre dinero (queda
  para la tienda, no se devuelve), ver la venta completa desde el historial y tener un historial de
  devoluciones en Buscar venta. `register_exchange` pasa a 11 parámetros en su mismo archivo. Por
  primera vez el POS se probó en el navegador contra una base local (Postgres y PostgREST en Docker,
  con un inicio de sesión de mentira) en vez de en solo lectura contra producción: así se pudieron
  confirmar cambios de verdad (README, módulo 24). Al arrancar, `next dev` crea un `AGENTS.md` en la
  raíz: es suyo, no se sube.
- **2026-12-15, Corregir venta: la inicial de Cashea.** En una venta con Cashea, la ventana de
  corrección no dejaba cambiar con qué se pagó la inicial (todo el pago salía bloqueado). Ahora se
  corrige el método de la inicial o se divide en dos; el método de la venta y el monto de la
  inicial siguen fijos. `correct_sale` se muda a `db/ventas_correccion_02_inicial_cashea.sql`; en
  el 01 queda una nota. Probado en un Postgres 17 local (Docker) con el esquema del respaldo del
  2026-12-10 y datos inventados: 37 comprobaciones, el 02 aplicado dos veces sin errores, y volver
  a correr el 01 no toca la función (README, módulo 21). Sin probar en el navegador. Ese mismo día
  Luis aplicó el SQL (verificación correcta) y se desplegó `893f39e` hacia las 21:20. No apareció
  volcado nuevo de la base: queda por confirmar.
- **2026-12-14, Buscar venta con desglose.** El dueño vio la tarjeta en la tienda y pidió más
  detalle, por ejemplo cuánto se dio de inicial. Cada venta muestra ahora lo mismo que el
  historial: cédula, quién atendió, código de cada línea, descuento, canje, recargo, total en $ y
  en Bs con la tasa, cómo pagó (pago dividido incluido), inicial de Cashea con su método y lo que
  financió Cashea, referencia y estado del fiado (README, módulo 23). Sin SQL. Revisado con datos
  inventados en una página temporal (no subida), a lo ancho de la computadora y de un teléfono.
  Desplegado `9e3b359` a las 22:43, a pedido de Luis.
- **2026-12-14, Buscar venta solo en la computadora para los empleados.** Se pidió que en
  el teléfono el módulo solo lo vea él: el menú del teléfono ya no se lo muestra a cajeros ni
  vendedores (aunque tengan el permiso), sale del modo teléfono, y quien escriba la dirección en
  el teléfono ve «se usa desde la computadora». En la computadora, igual que antes. Sin SQL.
  Desplegado `107cc66` a las 9:51, con las tiendas abiertas, a pedido de Luis.
- **2026-12-13, Buscar venta (módulo 23).** El dueño pidió una sección aparte para los cambios:
  escanear el producto y ver las ventas donde se vendió, sin buscar fecha por fecha, y poder
  activársela a los empleados que él quiera desde Usuarios. De la propuesta eligió la opción sin
  plazo para cambios: `register_exchange` no se toca. Decisiones: el permiso es para cajeros y
  vendedores y nace apagado; el módulo va debajo de Registro de Ventas y también en el modo
  teléfono. `profiles_perm_guard` se muda a `db/buscar_venta_01.sql` (antes se comprobó que la de
  producción, en el esquema del respaldo del 2026-12-10, era idéntica a la de `db/`). Probado en un
  Postgres 17 local (Docker) con ese esquema y datos inventados: el SQL aplicado dos veces sin
  errores y 38 comprobaciones (README, módulo 23). Ese mismo día Luis aplicó el SQL (verificación
  correcta) y se desplegó `e35dd9b` hacia las 22:27. El volcado previo de la base no aparece en
  `D:\respaldos\ganeshas-pos`: queda por confirmar.
- **2026-12-10, asistente, «Vendido y stock» y corrección de ventas (módulos 20, 21 y 22).** El
  dueño pidió saber cuánto se vende de cada producto para pedir a tiempo, preguntárselo a su
  ChatGPT, tener un chat con permisos para sus empleados y poder corregir ventas mal anotadas.
  Antes se comprobó su ChatGPT: el plugin «Finanzas Ganesha» está conectado a `/api/mcp` desde el
  2026-09-23 y respondió una consulta de solo lectura, así que no le afecta el retiro de los GPT
  personalizados del 2026-12-11. Decisiones: toda la IA con OpenAI (el chat del POS con la API y
  la cuenta del dueño, modelo `gpt-6-luna`); el asistente se llama Gani; la corrección incluye
  el total. Tres SQL nuevos, probados en un Postgres 17 local (Docker) con el esquema del
  respaldo del 2026-12-05 y datos inventados, aplicados dos veces sin errores. Sin aplicar ni
  desplegar todavía.
- **2026-12-07, módulos 18 y 19 en producción; limpieza del repo.** Se aplicaron los dos SQL (las
  verificaciones, en la tabla de migraciones) y se desplegó `f106f7e` desde este equipo por SSH
  (la clave está en el agente de 1Password), con el script del servidor: primero `--comprobar`,
  después el despliegue; `/login` responde 200 desde fuera y las dos instancias están en línea.
  Desde Git Bash, la ruta del script hay que pasarla con `MSYS_NO_PATHCONV=1`, o Git Bash la
  convierte en una ruta de Windows. Después, sin desplegar, se quitaron del repo los nombres de
  personas (ahora «el dueño» / «la cajera de mayor rango»), el informe PDF de `docs/`, el teléfono
  de ventas, el precio de una propuesta y dos identificadores de servicios en los flujos de n8n
  (vuelven a ser marcadores `REEMPLAZAR_…`). El `.gitignore` excluye ahora `*.pdf`, `*.xlsx` y
  `*.docx`. Tres textos de pantalla pasan de nombrar al dueño a decir «el dueño». Después se quitó
  `public/excel-example.jpg`, una foto de una exportación de ventas con nombres de clientes que
  ningún código usaba y que la web servía sin iniciar sesión (la copia está en OneDrive), y el
  `.gitignore` pasó a cubrir volcados, exportaciones, capturas y credenciales. Desplegado a las
  20:57 (`8f8c9d4`): la foto ya da 404 desde fuera.
- **2026-12-06, subir y bajar precios; códigos sin repetir.** Dos pedidos del dueño. (1) Que una
  cajera pueda, por un tiempo, también bajar precios, con un interruptor suyo en Usuarios: permiso
  «Subir y bajar» (README, módulo 18). (2) Vio dos productos, uno en cada tienda, con el mismo
  número de código: el número se sorteaba mirando solo el propio prefijo. Desde ahora se compara
  con los de todas las tiendas (README, módulo 19); los repetidos que ya existen no se tocan.
  `raise_product_price`, `set_model_price`, `profiles_perm_guard` y `_traslado_variant_in_group`
  se mudan a los archivos nuevos; antes se comprobó que las cuatro, en el esquema del respaldo del
  2026-12-05, eran idénticas a las de `db/`. Probado en un Postgres 17 local (Docker) con ese
  esquema y datos inventados: 29 comprobaciones de precios y el caso del código repetido antes y
  después. Sin probar todavía en el navegador.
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
