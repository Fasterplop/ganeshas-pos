'use client';

// Tarjeta de una venta en Buscar venta (módulo 23).
//
// Pedido del dueño (2026-12-14): la tarjeta necesitaba más desglose, por
// ejemplo cuánto se dio de inicial. Muestra lo mismo que el Historial de
// transacciones, con sus mismas cuentas (src/lib/cashea.ts y manualDiscountOf):
// quién atendió, la cédula, cada línea con su código, descuento, canje,
// recargo, total en $ y en Bs con la tasa, cómo pagó (también el pago
// dividido), la inicial de Cashea con su método, lo que financió Cashea, la
// referencia y si un fiado ya se pagó.

import { formatVariant } from '@/lib/productVariant';
import { manualDiscountOf } from '@/lib/exchange';
import { CASHEA_INITIAL_SINCE, casheaFinancedOf, casheaInitialOf, casheaInitialParts, casheaLeg } from '@/lib/cashea';
import { FIADO, fechaVenta, fmtUsd, metodoDePago, nombreMetodo, type Coincidencia, type VentaCompleta } from '@/lib/buscarVenta';

const r2 = (x: number) => Math.round(x * 100) / 100;
const num = (x: unknown) => Number(x) || 0;

function Fila({ label, value, className = '', sub = false }: { label: React.ReactNode; value: React.ReactNode; className?: string; sub?: boolean }) {
  return (
    <div className={`flex justify-between gap-3 ${sub ? 'pl-3 text-xs' : ''} ${className}`}>
      <span className="min-w-0">{label}</span>
      <span className="shrink-0 text-right tabular-nums">{value}</span>
    </div>
  );
}

export default function TarjetaVenta({
  venta: v,
  match,
  n,
  ids,
  returned,
  abonado,
  fechaOrigen,
  onCambiar,
}: {
  venta: VentaCompleta;
  match: Coincidencia;
  /** Productos escaneados. */
  n: number;
  /** Ids de los productos escaneados (se resaltan). */
  ids: Set<string>;
  /** Unidades ya devueltas por línea. */
  returned: Record<string, number>;
  /** Abonado a cada venta fiada pendiente. */
  abonado: Record<string, number>;
  /** Fecha de la venta original, si esta es un cambio. */
  fechaOrigen: string | null;
  onCambiar: () => void;
}) {
  const { dia, hora } = fechaVenta(v.created_at);
  // Sin desglose si la venta llegó con la consulta básica (fetchSalesFull).
  const detalle = v.bcv_rate !== undefined;
  const lineas = v.sale_items ?? [];
  const entregadas = lineas.filter((l) => num(l.quantity) > 0);
  const devueltasLineas = lineas.filter((l) => num(l.quantity) < 0);
  const buscadas = entregadas.filter((l) => l.product_id && ids.has(l.product_id));
  const yaCambiada = buscadas.length > 0 && buscadas.every((l) => (returned[l.id] ?? 0) >= num(l.quantity));
  const completa = n > 1 && match.coincidencias >= n;
  const esCambio = v.kind === 'exchange';

  // Cuentas (las mismas del historial).
  const productos = r2(entregadas.reduce((acc, l) => acc + num(l.subtotal), 0));
  const devuelto = r2(devueltasLineas.reduce((acc, l) => acc - num(l.subtotal), 0));
  // Sin desglose faltan el canje y el recargo: el descuento saldría mal.
  const descuento = detalle ? manualDiscountOf(v, lineas) : 0;
  const canje = num(v.redemption_discount_usd);
  const recargo = num(v.punto_de_venta_surcharge_usd);
  const total = num(v.total_amount);
  const tasa = num(v.bcv_rate);
  const conAjustes = devuelto > 0 || descuento > 0 || canje > 0 || recargo > 0;

  // Cómo pagó.
  const metodo1 = v.payment_method ?? '';
  const dividido = !!v.payment_method_2;
  const pagos: { metodo: string; monto: number }[] =
    metodo1 === FIADO || metodo1 === 'cambio'
      ? []
      : dividido
        ? [
            { metodo: metodo1, monto: num(v.payment_amount_1) },
            { metodo: v.payment_method_2 as string, monto: num(v.payment_amount_2) },
          ]
        : [{ metodo: metodo1, monto: total }];
  const inicial = casheaInitialOf(v);
  const inicialPartes = casheaInitialParts(v);
  const financiado = casheaFinancedOf(v);
  const conCashea = casheaLeg(v) > 0;
  // Antes de CASHEA_INITIAL_SINCE la caja no anotaba la inicial: un 0 no
  // quiere decir que no la hubo, y lo financiado no se puede calcular.
  const diaCaracas = new Date(v.created_at).toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
  const inicialNoAnotada = inicial <= 0 && diaCaracas < CASHEA_INITIAL_SINCE;

  const cliente = v.customers?.full_name || (v.customer_id ? 'Cliente' : 'Consumidor final');
  const atendio = v.profiles?.full_name;

  return (
    <div className={`rounded-xl border bg-white p-4 shadow-sm ${completa ? 'border-2 border-emerald-500' : 'border-slate-200'} ${yaCambiada ? 'opacity-70' : ''}`}>
      {/* Encabezado: fecha, cliente, quién atendió y el botón */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="mb-1 flex flex-wrap gap-1.5">
            {completa && (
              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-bold text-emerald-700">✓ Tiene los {n}</span>
            )}
            {n > 1 && !completa && (
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-500">Tiene {match.coincidencias} de los {n}</span>
            )}
            {esCambio && (
              <span className="rounded-full bg-sky-50 px-2 py-0.5 text-xs font-semibold text-sky-700">
                🔁 Cambio de producto{fechaOrigen ? ` · venta del ${fechaVenta(fechaOrigen).dia}` : ''}
              </span>
            )}
          </div>
          <div className="font-bold text-slate-800">
            {dia} <span className="font-semibold text-slate-500">· {hora}</span>
          </div>
          <div className="mt-0.5 text-sm text-slate-600">
            <span className="font-semibold text-slate-700">{cliente}</span>
            {v.customer_id ? <> · <span className="whitespace-nowrap text-slate-500">C.I. {v.customer_id}</span></> : null}
            {atendio ? <span className="text-slate-500"> · Atendió: {atendio}</span> : null}
          </div>
        </div>
        <div className="shrink-0">
          {yaCambiada ? (
            <span className="inline-block rounded-lg bg-slate-100 px-3 py-2 text-sm font-semibold text-slate-500">Ya se cambió</span>
          ) : (
            <button
              type="button"
              onClick={onCambiar}
              className="rounded-lg bg-[#0f5c5c] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#0a4545]"
            >
              🔁 Cambiar
            </button>
          )}
        </div>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]">
        {/* Productos */}
        <div className="text-sm">
          <div className="mb-1 text-xs font-bold uppercase tracking-wider text-slate-400">
            {esCambio ? 'Se llevó' : 'Productos'}
          </div>
          <div className="flex flex-col gap-1.5">
            {entregadas.map((l) => {
              const nombre = l.custom_name || l.products?.name || 'Producto';
              const variant = formatVariant(l.products?.talla, l.products?.color);
              const code = l.products?.sku_barcode?.trim() || (l.product_id ? '' : 'sin código');
              const devueltas = returned[l.id] ?? 0;
              const hl = !!l.product_id && ids.has(l.product_id);
              const qty = num(l.quantity);
              return (
                <div key={l.id} className={hl ? '-mx-1 rounded bg-yellow-100 px-1' : ''}>
                  <Fila
                    className={hl ? 'font-semibold text-slate-900' : 'text-slate-700'}
                    label={<>{qty} × {nombre}</>}
                    value={fmtUsd(num(l.subtotal))}
                  />
                  <div className="text-xs text-slate-500">
                    {[code, variant, qty > 1 ? `${fmtUsd(num(l.unit_price))} c/u` : ''].filter(Boolean).join(' · ')}
                    {devueltas > 0 && (
                      <span className="ml-1 font-semibold text-amber-700">
                        ({devueltas >= qty ? 'ya cambiado' : `${devueltas} ya cambiado${devueltas > 1 ? 's' : ''}`})
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {devueltasLineas.length > 0 && (
            <>
              <div className="mb-1 mt-3 text-xs font-bold uppercase tracking-wider text-amber-600">Devolvió</div>
              <div className="flex flex-col gap-1">
                {devueltasLineas.map((l) => {
                  const nombre = l.custom_name || l.products?.name || 'Producto';
                  const variant = formatVariant(l.products?.talla, l.products?.color);
                  return (
                    <Fila
                      key={l.id}
                      className="text-amber-700"
                      label={<>↩ {-num(l.quantity)} × {nombre}{variant ? ` · ${variant}` : ''}</>}
                      value={`−${fmtUsd(-num(l.subtotal))}`}
                    />
                  );
                })}
              </div>
            </>
          )}
        </div>

        {/* Desglose del pago */}
        <div className="flex flex-col gap-1 rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
          {conAjustes && (
            <>
              <Fila label={esCambio ? 'Se llevó' : 'Productos'} value={fmtUsd(productos)} />
              {devuelto > 0 && <Fila className="text-amber-700" label="↩ Devolvió" value={`−${fmtUsd(devuelto)}`} />}
              {descuento > 0 && <Fila className="text-rose-600" label="🏷 Descuento" value={`−${fmtUsd(descuento)}`} />}
              {canje > 0 && (
                <Fila
                  className="text-teal-700"
                  label={`✪ Canje de puntos${num(v.redemption_points) > 0 ? ` (${num(v.redemption_points)} pts)` : ''}`}
                  value={`−${fmtUsd(canje)}`}
                />
              )}
              {recargo > 0 && <Fila className="text-sky-700" label="💳 Recargo punto de venta" value={`+${fmtUsd(recargo)}`} />}
            </>
          )}
          <Fila
            className={`font-bold text-slate-900 ${conAjustes ? 'mt-1 border-t border-dashed border-slate-300 pt-1' : ''}`}
            label={esCambio ? (total > 0 ? 'Pagó de diferencia' : 'Diferencia') : 'Total'}
            value={fmtUsd(total)}
          />
          {detalle && tasa > 0 && (
            <div className="text-right text-xs text-slate-500">
              Bs. {(total * tasa).toFixed(2)} · tasa {tasa.toFixed(2)}
            </div>
          )}

          {/* Cómo pagó */}
          <div className="mt-2 border-t border-slate-200 pt-2">
            <div className="mb-1 text-xs font-bold uppercase tracking-wider text-slate-400">Cómo pagó</div>
            {!detalle ? (
              <div>{metodoDePago(v) || '—'}</div>
            ) : metodo1 === 'cambio' ? (
              <div className="text-slate-500">Sin diferencia: no pagó nada</div>
            ) : metodo1 === FIADO ? (
              v.fiado_paid_at ? (
                <div className="font-semibold text-emerald-700">🧾 Fiado · pagado ✓</div>
              ) : abonado[v.id] !== undefined ? (
                <div className="font-semibold text-amber-800">
                  🧾 Fiado · debe {fmtUsd(Math.max(0, total - abonado[v.id]))}
                  {abonado[v.id] > 0 && <span className="font-normal text-slate-500"> (abonó {fmtUsd(abonado[v.id])})</span>}
                </div>
              ) : (
                <div className="font-semibold text-amber-800">🧾 Fiado · pendiente</div>
              )
            ) : (
              <div className="flex flex-col gap-1">
                {pagos.map((p, i) => (
                  <div key={i}>
                    <Fila className="font-semibold" label={nombreMetodo(p.metodo)} value={fmtUsd(p.monto)} />
                    {p.metodo === 'cashea' && conCashea && (inicialNoAnotada ? (
                      <Fila sub className="text-slate-500" label="🏪 Inicial" value="no se anotaba en esa fecha" />
                    ) : (
                      <>
                        {inicial > 0 ? (
                          inicialPartes.map((parte, i) => (
                            <Fila
                              key={i}
                              sub
                              className="text-amber-800"
                              label={`🏪 Inicial${parte.method ? ` en ${nombreMetodo(parte.method).toLowerCase()}` : ''}${!parte.method ? ' (método sin indicar)' : ''}`}
                              value={fmtUsd(parte.amount)}
                            />
                          ))
                        ) : (
                          <Fila sub className="text-slate-500" label="🏪 Inicial" value="sin inicial" />
                        )}
                        <Fila sub className="text-amber-700" label="Financió Cashea" value={fmtUsd(financiado)} />
                      </>
                    ))}
                  </div>
                ))}
              </div>
            )}
            {detalle && v.payment_ref && (
              <div className="mt-1 break-all text-xs text-slate-500">Ref.: {v.payment_ref}</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
