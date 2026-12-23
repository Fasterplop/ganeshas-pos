'use client';

// Venta completa (módulo 24, pedido del dueño del 2026-12-22).
//
// La abre el ojo que está al lado de cada fecha en el Historial de
// transacciones, y «Ver venta original» en el Historial de devoluciones. En
// una venta normal es un panel con todo su desglose; en un cambio son dos: lo
// que compró (la venta original) y lo que cambió, porque el historial solo
// decía de qué fecha era la venta original. Solo lectura.

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import DesgloseVenta from '@/components/DesgloseVenta';
import Modal from '@/components/Modal';
import { fechaVenta, fetchVentaCompleta, type VentaCompleta, type VentaConOrigen } from '@/lib/buscarVenta';

function Panel({ titulo, venta, datos, cambio = false, apilado }: {
  titulo: string;
  venta: VentaCompleta;
  datos: VentaConOrigen;
  cambio?: boolean;
  apilado: boolean;
}) {
  const { dia, hora } = fechaVenta(venta.created_at);
  return (
    <section className={`rounded-xl border p-4 ${cambio ? 'border-amber-200 bg-amber-50/40' : 'border-slate-200 bg-white'}`}>
      <h3 className={`font-bold ${cambio ? 'text-amber-800' : 'text-teal-800'}`}>{titulo}</h3>
      <p className="mb-3 text-sm text-slate-500">
        {dia} · {hora}
        {venta.profiles?.full_name ? <> · Atendió: {venta.profiles.full_name}</> : null}
      </p>
      <DesgloseVenta venta={venta} returned={datos.returned} abonado={datos.abonado} apilado={apilado} />
    </section>
  );
}

/** El contenido, para ponerlo dentro de una ventana que ya está abierta. */
export function VentaCompletaContenido({ ventaId }: { ventaId: string }) {
  const supabase = useMemo(() => createClient(), []);
  const [res, setRes] = useState<{ id: string; data: VentaConOrigen | null; error: string | null } | null>(null);

  useEffect(() => {
    let cancel = false;
    fetchVentaCompleta(supabase, ventaId).then((r) => {
      if (!cancel) setRes({ id: ventaId, ...r });
    });
    return () => { cancel = true; };
  }, [supabase, ventaId]);

  if (res?.id !== ventaId) return <p className="py-8 text-center text-slate-500">Cargando la venta…</p>;
  if (!res.data) {
    return <p className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">{res.error ?? 'No se pudo cargar la venta.'}</p>;
  }

  const { venta, origen } = res.data;
  const esCambio = venta.kind === 'exchange';
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-slate-600">
        <strong className="text-slate-800">{venta.customers?.full_name || (venta.customer_id ? 'Cliente' : 'Consumidor final')}</strong>
        {venta.customer_id ? <> · C.I. {venta.customer_id}</> : null}
      </p>
      {esCambio ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {origen ? (
            <Panel
              titulo={origen.kind === 'exchange' ? 'Lo que tenía (de un cambio anterior)' : 'Lo que compró'}
              venta={origen}
              datos={res.data}
              apilado
            />
          ) : (
            <p className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-500">No se encontró la venta original.</p>
          )}
          <Panel titulo="Lo que cambió" venta={venta} datos={res.data} cambio apilado />
        </div>
      ) : (
        <Panel titulo="Venta" venta={venta} datos={res.data} apilado={false} />
      )}
    </div>
  );
}

/** La misma venta en su propia ventana. `ventaId` null = cerrada. */
export default function VentaCompletaModal({ ventaId, onClose }: { ventaId: string | null; onClose: () => void }) {
  return (
    <Modal isOpen={ventaId !== null} onClose={onClose} title="Venta completa">
      {ventaId !== null && <VentaCompletaContenido ventaId={ventaId} />}
    </Modal>
  );
}
