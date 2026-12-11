import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';

// Guard de «Vendido y stock»: SERVER-SIDE, solo el dueño.
//
// Mismo patrón de tres capas que /finanzas y /ofertas: el ítem no aparece en
// el menú (roles: ['owner']), este layout redirige antes de pintar nada, y los
// RPC de db/asistente_01_ventas.sql comprueban el rol otra vez en la base, que
// es la única capa que de verdad protege los datos.
export default async function VendidoLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient();

  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (!user || userError) {
    redirect('/login');
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .single();

  if (profile?.role !== 'owner') {
    redirect('/pos');
  }

  return <>{children}</>;
}
