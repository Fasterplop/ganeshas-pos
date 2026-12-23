'use client';

// Tarjeta de una venta en Buscar venta (módulo 23).
//
// Pedido del dueño (2026-12-14): la tarjeta necesitaba más desglose, por
// ejemplo cuánto se dio de inicial. Muestra lo mismo que el Historial de
// transacciones, con sus mismas cuentas (src/lib/cashea.ts y manualDiscountOf):
// quién atendió, la cédula, cada línea con su código, descuento, canje,
// recargo, total en $ y en Bs con la tasa, cómo pagó (también el pago
// dividido), la inicial de Cashea con su método, lo que financió Cashea, la
// referencia y si un fiado ya se pagó. Los productos y el pago los pinta
// DesgloseVenta, el mismo de la venta completa del historial (módulo 24).

import DesgloseVenta from '@/components/DesgloseVenta';
import { fechaVenta, type Coincidencia, type VentaCompleta } from '@/lib/buscarVenta';

const num = (x: unknown) => Number(x) || 0;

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
  const buscadas = (v.sale_items ?? []).filter((l) => num(l.quantity) > 0 && l.product_id && ids.has(l.product_id));
  const yaCambiada = buscadas.length > 0 && buscadas.every((l) => (returned[l.id] ?? 0) >= num(l.quantity));
  const completa = n > 1 && match.coincidencias >= n;
  const esCambio = v.kind === 'exchange';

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

      <div className="mt-3">
        <DesgloseVenta venta={v} returned={returned} abonado={abonado} ids={ids} />
      </div>
    </div>
  );
}
