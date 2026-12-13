import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { homeFor } from '@/lib/roles';
import { puedeBuscarVenta } from '@/lib/buscarVenta';

// Guard de «Buscar venta» (módulo 23): SERVER-SIDE.
//
// Tres capas, como /vendido: el ítem solo sale en el menú de quien tiene el
// permiso, este layout redirige antes de pintar nada, y el RPC
// buscar_ventas_por_producto vuelve a comprobar rol, permiso y tienda en la
// base, que es la capa que de verdad protege.
//
// Sin db/buscar_venta_01.sql (la columna no existe) solo entra el dueño, y la
// página le dice qué archivo falta.
export default async function BuscarVentaLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient();

  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (!user || userError) {
    redirect('/login');
  }

  const conPermiso = await supabase
    .from('profiles')
    .select('role, is_active, can_buscar_venta')
    .eq('id', user.id)
    .maybeSingle();

  let allowed: boolean;
  let role: string | null | undefined = conPermiso.data?.role;
  if (conPermiso.error) {
    const { data: basic } = await supabase
      .from('profiles')
      .select('role, is_active')
      .eq('id', user.id)
      .maybeSingle();
    role = basic?.role;
    allowed = basic?.role === 'owner' && basic?.is_active !== false;
  } else {
    allowed = puedeBuscarVenta(conPermiso.data);
  }

  if (!allowed) {
    redirect(homeFor(role));
  }

  return <>{children}</>;
}
