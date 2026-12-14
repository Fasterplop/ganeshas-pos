'use client';

import Link from 'next/link';
import { ScanBarcode } from 'lucide-react';
import { buscarVentaEnTelefono, usePhoneScreen } from '@/lib/phoneMode';

// Buscar venta en el teléfono: solo el dueño (pedido del 2026-12-14).
// El menú del teléfono ya no la muestra a cajeros ni vendedores; esto cubre a
// quien llegue escribiendo la dirección o con un enlace guardado. Es una
// vista, no un candado: el permiso de verdad lo comprueban el layout y el RPC.
export default function SoloComputadora({
  role,
  home,
  children,
}: {
  role: string | null | undefined;
  home: string;
  children: React.ReactNode;
}) {
  const phone = usePhoneScreen();

  if (!phone || buscarVentaEnTelefono(role)) return <>{children}</>;

  return (
    <div className="mx-auto max-w-md space-y-4 pt-6 text-center">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-lg bg-teal-700 text-white">
        <ScanBarcode className="h-6 w-6" aria-hidden />
      </div>
      <h1 className="text-xl font-bold text-slate-800">Buscar venta</h1>
      <p className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
        Buscar venta se usa desde la computadora de la tienda.
      </p>
      <Link
        href={home}
        className="inline-block rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800"
      >
        Volver
      </Link>
    </div>
  );
}
