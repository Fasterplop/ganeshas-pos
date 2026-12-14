'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import Image from 'next/image';
import { createClient } from '@/lib/supabase/client';
import { usePOSStore, Store } from '@/store/usePOSStore';

import { type AppRole } from '@/lib/roles';
import { buscarVentaEnTelefono, PHONE_SIMPLE_PATHS } from '@/lib/phoneMode';
import { useNovedadesBadge } from '@/lib/useNovedadesBadge';
import { useTrasladosBadge } from '@/lib/useTrasladosBadge';
import { isMenuActive, visibleMenu, type MenuItem } from '@/lib/menu';
import { useGaniStore } from '@/store/useGaniStore';
import { GANI_EMOJI, GANI_NAME } from '@/lib/asistente/gani';

type Role = AppRole;

interface TopBarMenuProps {
  userRole: Role;
  userName: string;
  stores: Store[]; // <-- Nueva prop para recibir las tiendas
  /** Modo teléfono de la cuenta: este menú (que es el del teléfono) muestra solo precio y caja. */
  phoneSimple?: boolean;
  /** Dueño, o con el permiso de fiar (Usuarios): ve «Cuentas por cobrar». */
  canFiar?: boolean;
  /** Dueño, o con el permiso de Buscar venta (Usuarios). En este menú (el del teléfono) solo cuenta para el dueño. */
  canBuscarVenta?: boolean;
  /** Gani está configurado (hay clave de OpenAI): va al final del menú (módulo 22). */
  ganiEnabled?: boolean;
}

export default function TopBarMenu({ userRole, userName, stores, phoneSimple, canFiar, canBuscarVenta, ganiEnabled }: TopBarMenuProps) {
  const pathname = usePathname();
  const router = useRouter();
  const supabase = createClient();
  const { currentStore, setCurrentStore } = usePOSStore(); // <-- Estado global
  const ganiOpen = useGaniStore((s) => s.open);
  const setGaniOpen = useGaniStore((s) => s.setOpen);
  const novedades = useNovedadesBadge(userRole === 'owner');
  // Envíos que esperan que la tienda activa confirme.
  const porRecibir = useTrasladosBadge(currentStore?.id, userRole === 'owner' || userRole === 'cashier');

  const handleLogout = async () => {
    await supabase.auth.signOut();
    router.push('/login');
    router.refresh();
  };

  // En modo teléfono, Consultar precio primero y la caja como «Vender». Sale
  // de visibleMenu para respetar los permisos. Buscar venta, en el teléfono,
  // solo para el dueño: cajeros y vendedores la ven en la computadora.
  const allowed = visibleMenu(userRole, {
    canFiar,
    canBuscarVenta: !!canBuscarVenta && buscarVentaEnTelefono(userRole),
  });
  const filteredMenu: MenuItem[] = phoneSimple
    ? PHONE_SIMPLE_PATHS
        .map(path => allowed.find(item => item.path === path))
        .filter((item): item is MenuItem => !!item)
        .map(item => (item.path === '/pos' ? { ...item, name: 'Vender' } : item))
    : allowed;

  return (
    <header className="md:hidden w-full bg-[#0f5c5c] text-white print:hidden flex flex-col shadow-md shrink-0">
      {/* Fila superior: Logo y Usuario */}
      <div className="flex items-center justify-between p-3 border-b border-teal-700">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-bold tracking-wider">GANESHA STORE</h2>
        </div>
        <div className="flex items-center gap-3 text-xs font-medium text-teal-200">
          <div className="truncate max-w-[120px]">
            {userName}
          </div>
          <button
            onClick={handleLogout}
            className="text-red-300 hover:text-red-100 transition-colors cursor-pointer"
            title="Cerrar Sesión"
          >
            Cerrar Sesión 
          </button>
        </div>
      </div>

      {/* --- NUEVO BLOQUE: Fila Intermedia (Selector) --- */}
      {userRole === 'owner' ? (
        <div className="bg-teal-900 px-3 py-2 border-b border-teal-800 flex items-center justify-between gap-3">
          <label className="text-xs font-semibold text-teal-200 whitespace-nowrap">
            Tienda Activa:
          </label>
          <select 
            value={currentStore?.id || ''}
            onChange={(e) => {
              const selected = stores.find(s => s.id === e.target.value);
              if (selected) setCurrentStore(selected);
            }}
            className="w-full bg-teal-800 text-white text-xs p-1.5 rounded border border-teal-600 focus:outline-none focus:ring-1 focus:ring-teal-400 cursor-pointer"
          >
            <option value="" disabled>Seleccione...</option>
            {stores.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
      ) : (
        currentStore && (
          <div className="bg-teal-900 px-3 py-2 border-b border-teal-800 flex items-center gap-2">
            <span className="text-xs font-semibold text-teal-200">Sucursal:</span>
            <span className="text-xs font-bold text-white truncate">{currentStore.name}</span>
          </div>
        )
      )}
      {/* ---------------------------------------------- */}

      {/* Fila inferior: Menú horizontal deslizable */}
      <nav className="flex overflow-x-auto gap-2 px-3 py-2 scrollbar-hide items-center">
        {filteredMenu.map((item) => {
          const isActive = isMenuActive(pathname, item.path);
          const Icon = item.icon;
          return (
            <Link
              key={item.path}
              href={item.path}
              className={`whitespace-nowrap inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-sm transition-colors ${
                isActive 
                  ? 'bg-teal-700 text-white font-semibold' 
                  : 'text-teal-100 hover:bg-teal-800'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" aria-hidden />
              {item.name}
              {item.path === '/novedades' && novedades > 0 && (
                <span className="ml-2 inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 rounded-full bg-red-500 text-white text-[11px] font-bold align-middle">
                  {novedades > 99 ? '99+' : novedades}
                </span>
              )}
              {item.path === '/traslados' && porRecibir > 0 && (
                <span
                  title="Envíos por confirmar"
                  className="ml-2 inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 rounded-full bg-red-500 text-white text-[11px] font-bold align-middle"
                >
                  {porRecibir}
                </span>
              )}
            </Link>
          );
        })}

        {/* Gani 🐘 al final del menú: en el teléfono no hay botón flotante (AsistenteChat). */}
        {ganiEnabled && (
          <button
            type="button"
            onClick={() => setGaniOpen(!ganiOpen)}
            className={`whitespace-nowrap inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-sm transition-colors ${
              ganiOpen ? 'bg-teal-700 text-white font-semibold' : 'text-teal-100 hover:bg-teal-800'
            }`}
          >
            <span className="text-base leading-none" aria-hidden>{GANI_EMOJI}</span>
            {GANI_NAME}
          </button>
        )}
      </nav>
    </header>
  );
}