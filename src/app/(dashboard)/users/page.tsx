'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { createClient } from '@/lib/supabase/client';
import { createCashierAction, getUsersAction, toggleUserActiveAction, setRestockScopeAction, setCanRaisePricesAction, setPriceLevelAction, setPhoneSimpleModeAction, getStoreSettingsAction, setModelPriceEnabledAction, setCanFiarAction, setFiadoPointsOnPayoffAction, setCanBuscarVentaAction, setCrediagroEnabledAction } from './actions';
import CrediagroLogo from '@/components/CrediagroLogo';
import { rolConPermisoBuscarVenta } from '@/lib/buscarVenta';
import { StoreIcon } from 'lucide-react'; // Sugerido para el badge de la tienda
import { ASSIGNABLE_ROLES, ROLE_BADGE, ROLE_BADGE_CLASS, ROLE_HELP, ROLE_LABEL, type AppRole } from '@/lib/roles';

// 1. Agregamos assigned_store_id como obligatorio en el esquema
const userSchema = z.object({
  full_name: z.string().min(3, { message: 'El nombre debe tener al menos 3 letras' }),
  email: z.string().email({ message: 'Ingresa un correo válido' }),
  password: z.string().min(6, { message: 'Mínimo 6 caracteres' }),
  // El dueño no se puede crear a sí mismo desde acá: solo cajero, vendedor o
  // consulta (la misma lista que ASSIGNABLE_ROLES).
  role: z.enum(['cashier', 'vendedor', 'consulta']),
  // La sucursal es obligatoria para los tres roles: el cajero y el vendedor
  // facturan en ella y el de consulta ve el stock de ella.
  assigned_store_id: z.string().min(1, { message: 'Debes asignar una sucursal' }),
});

type UserFormValues = z.infer<typeof userSchema>;

// Alcance de reposición del cajero.
type RestockScope = 'none' | 'local' | 'global';
const SCOPE_ORDER: RestockScope[] = ['none', 'local', 'global'];
const SCOPE_LABEL: Record<RestockScope, string> = { none: 'Sin', local: 'Su tienda', global: 'Todas' };
const SCOPE_DESC: Record<RestockScope, string> = {
  none: 'no podrá reponer stock',
  local: 'podrá reponer stock solo en su tienda asignada',
  global: 'podrá reponer stock en todas las tiendas',
};
// Deriva el alcance a partir de las banderas del perfil (global tiene prioridad).
const scopeOf = (u: { can_restock_all?: boolean; can_restock_local?: boolean }): RestockScope =>
  u.can_restock_all ? 'global' : u.can_restock_local ? 'local' : 'none';

// Selector segmentado (Sin / Su tienda / Todas) del alcance de reposición.
function RestockScopeControl({ scope, onChange }: { scope: RestockScope; onChange: (s: RestockScope) => void; }) {
  return (
    <div className="inline-flex rounded-lg border border-slate-200 overflow-hidden text-[10px] font-bold uppercase tracking-wide">
      {SCOPE_ORDER.map((o, i) => {
        const active = scope === o;
        const activeCls = active
          ? (o === 'global' ? 'bg-amber-100 text-amber-700'
            : o === 'local' ? 'bg-teal-100 text-teal-700'
            : 'bg-slate-200 text-slate-700')
          : 'bg-white text-slate-400 hover:bg-slate-50';
        return (
          <button
            key={o}
            type="button"
            onClick={() => onChange(o)}
            className={`px-2.5 py-1.5 transition cursor-pointer ${activeCls} ${i > 0 ? 'border-l border-slate-200' : ''}`}
          >
            {SCOPE_LABEL[o]}
          </button>
        );
      })}
    </div>
  );
}

// Precios del cajero (db/precios_bajar_01.sql): No / Subir / Subir y bajar.
// «Subir y bajar» se pidió como algo temporal: va en ámbar, como «Todas» en
// reposición, para que se note que está encendido.
type PriceLevel = 'none' | 'raise' | 'both';
const PRICE_ORDER: PriceLevel[] = ['none', 'raise', 'both'];
const PRICE_LABEL: Record<PriceLevel, string> = { none: 'No', raise: 'Subir', both: 'Subir y bajar' };
const priceLevelOf = (u: { can_raise_prices?: boolean; can_lower_prices?: boolean }): PriceLevel =>
  !u.can_raise_prices ? 'none' : u.can_lower_prices ? 'both' : 'raise';

function PriceLevelControl({ level, onChange }: { level: PriceLevel; onChange: (l: PriceLevel) => void; }) {
  return (
    <div className="inline-flex rounded-lg border border-slate-200 overflow-hidden text-[10px] font-bold uppercase tracking-wide">
      {PRICE_ORDER.map((o, i) => {
        const active = level === o;
        const activeCls = active
          ? (o === 'both' ? 'bg-amber-100 text-amber-700'
            : o === 'raise' ? 'bg-teal-100 text-teal-700'
            : 'bg-slate-200 text-slate-700')
          : 'bg-white text-slate-400 hover:bg-slate-50';
        return (
          <button
            key={o}
            type="button"
            onClick={() => onChange(o)}
            className={`px-2.5 py-1.5 transition cursor-pointer whitespace-nowrap ${activeCls} ${i > 0 ? 'border-l border-slate-200' : ''}`}
          >
            {PRICE_LABEL[o]}
          </button>
        );
      })}
    </div>
  );
}

// Selector de dos opciones (No / Sí), con el mismo aspecto que el de reposición.
function TwoWayControl({ value, labels, onChange }: { value: boolean; labels: [string, string]; onChange: (v: boolean) => void; }) {
  return (
    <div className="inline-flex rounded-lg border border-slate-200 overflow-hidden text-[10px] font-bold uppercase tracking-wide">
      {[false, true].map((o, i) => {
        const active = value === o;
        return (
          <button
            key={String(o)}
            type="button"
            onClick={() => onChange(o)}
            className={`px-2.5 py-1.5 transition cursor-pointer whitespace-nowrap ${active ? (o ? 'bg-teal-100 text-teal-700' : 'bg-slate-200 text-slate-700') : 'bg-white text-slate-400 hover:bg-slate-50'} ${i > 0 ? 'border-l border-slate-200' : ''}`}
          >
            {labels[i]}
          </button>
        );
      })}
    </div>
  );
}

export default function UsersPage() {
  const router = useRouter();
  const supabase = createClient();

  const [isAuthorized, setIsAuthorized] = useState(false);
  const [isPageLoading, setIsPageLoading] = useState(true);
  const [users, setUsers] = useState<any[]>([]);
  const [stores, setStores] = useState<any[]>([]); // Estado para las tiendas
  const [isFormLoading, setIsFormLoading] = useState(false);
  const [serverMessage, setServerMessage] = useState<{ type: 'success' | 'error', text: string } | null>(null);

  const { register, handleSubmit, reset, formState: { errors } } = useForm<UserFormValues>({
    resolver: zodResolver(userSchema),
    defaultValues: { role: 'cashier' },
  });
  // El rol elegido solo se usa para la ayuda de abajo del select. Va en un
  // estado propio y no con `watch`: `watch` suscribe el componente entero a
  // cada tecla del formulario y hace que el compilador de React se rinda con
  // esta pantalla.
  const [rolElegido, setRolElegido] = useState<AppRole>('cashier');
  // Columnas de db/novedades_01…sql: sin ellas no se muestran los dos controles.
  const [permsInstalled, setPermsInstalled] = useState(false);
  // Bajar precios (db/precios_bajar_01.sql): sin él, «Precios» es No / Sí.
  const [lowerInstalled, setLowerInstalled] = useState(false);
  // Precio por modelo (db/precio_modelo_01.sql): tienda → encendido. Sin el
  // SQL (modelPriceInstalled = false) la tarjeta no se muestra.
  const [modelPriceInstalled, setModelPriceInstalled] = useState(false);
  const [modelPriceByStore, setModelPriceByStore] = useState<Record<string, boolean>>({});
  // Fiado (db/fiado_02_schema.sql): el permiso por empleado y, por tienda, si
  // al terminar de pagar se suman los puntos. Sin el SQL no se muestran.
  const [fiadoInstalled, setFiadoInstalled] = useState(false);
  const [fiadoPointsInstalled, setFiadoPointsInstalled] = useState(false);
  const [fiadoPointsByStore, setFiadoPointsByStore] = useState<Record<string, boolean>>({});
  // Crediagro (db/crediagro_02_interruptor.sql): tienda → ¿sale en la caja?
  // Sin el SQL la tarjeta no se muestra.
  const [crediagroInstalled, setCrediagroInstalled] = useState(false);
  const [crediagroByStore, setCrediagroByStore] = useState<Record<string, boolean>>({});
  // Buscar venta (db/buscar_venta_01.sql): el permiso por cajero o vendedor.
  // Sin el SQL la columna no se muestra.
  const [buscarVentaInstalled, setBuscarVentaInstalled] = useState(false);

  const fetchUsers = async () => {
    const result = await getUsersAction();
    if (result.success && result.users) {
      setUsers(result.users);
      setPermsInstalled(!!result.permsInstalled);
      setFiadoInstalled(!!result.fiadoInstalled);
      setLowerInstalled(!!result.lowerInstalled);
      setBuscarVentaInstalled(!!result.buscarVentaInstalled);
    }
  };

  const fetchStoreSettings = async () => {
    const result = await getStoreSettingsAction();
    if (result.success) {
      setModelPriceInstalled(result.installed);
      setModelPriceByStore(result.modelPrice);
      setFiadoPointsInstalled(result.fiadoInstalled);
      setFiadoPointsByStore(result.fiadoPoints);
      setCrediagroInstalled(result.crediagroInstalled);
      setCrediagroByStore(result.crediagro);
    }
  };

  useEffect(() => {
    const checkRoleAndLoadData = async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return router.push('/login');

      const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
      if (profile?.role !== 'owner') return router.push('/pos');

      setIsAuthorized(true);
      
      // 2. Cargamos las tiendas activas para el selector
      const { data: storesData } = await supabase.from('stores').select('id, name').eq('is_active', true);
      if (storesData) setStores(storesData);

      await Promise.all([fetchUsers(), fetchStoreSettings()]);
      setIsPageLoading(false);
    };
    checkRoleAndLoadData();
  }, [router, supabase]);

  // Función auxiliar para obtener el nombre de la tienda en la tabla
  const getStoreName = (storeId: string | null, role: string) => {
    if (role === 'owner') return 'Todas (Global)';
    if (!storeId) return 'Sin asignar';
    const store = stores.find(s => s.id === storeId);
    return store ? store.name : 'Tienda no encontrada';
  };

  const onSubmit = async (data: UserFormValues) => {
    setIsFormLoading(true);
    setServerMessage(null);
    const result = await createCashierAction(data);

    if (result.success) {
      setServerMessage({ type: 'success', text: `¡Usuario creado con éxito (${ROLE_LABEL[data.role]})!` });
      reset();
      setRolElegido('cashier');
      await fetchUsers();
    } else {
      setServerMessage({ type: 'error', text: result.error || 'Error al crear el usuario' });
    }
    setIsFormLoading(false);
  };

  const handleToggleStatus = async (userId: string, userName: string, currentStatus: boolean) => {
    const accion = currentStatus ? 'desactivar' : 'reactivar';
    if (window.confirm(`¿Seguro que deseas ${accion} el acceso de ${userName}?`)) {
      const result = await toggleUserActiveAction(userId, currentStatus);
      if (result.success) {
        await fetchUsers();
      } else {
        alert('Error al cambiar el estado: ' + result.error);
      }
    }
  };

  // Alcance de reposición: sin reposición / solo su tienda / todas las tiendas.
  const handleSetScope = async (userId: string, userName: string, currentScope: RestockScope, next: RestockScope) => {
    if (next === currentScope) return;
    if (window.confirm(`${userName} ${SCOPE_DESC[next]}. ¿Continuar?`)) {
      const result = await setRestockScopeAction(userId, next);
      if (result.success) {
        await fetchUsers();
      } else {
        alert('Error al cambiar el permiso: ' + result.error);
      }
    }
  };

  const handleSetRaise = async (userId: string, userName: string, current: boolean, next: boolean) => {
    if (next === current) return;
    const msg = next
      ? `${userName} podrá SUBIR precios desde el inventario (nunca bajarlos). Cada subida te llega a Novedades. ¿Continuar?`
      : `${userName} ya no podrá subir precios. ¿Continuar?`;
    if (window.confirm(msg)) {
      const result = await setCanRaisePricesAction(userId, next);
      if (result.success) await fetchUsers();
      else alert('Error al cambiar el permiso: ' + result.error);
    }
  };

  const handleSetPriceLevel = async (userId: string, userName: string, current: PriceLevel, next: PriceLevel) => {
    if (next === current) return;
    const msg = next === 'both'
      ? `${userName} podrá SUBIR y BAJAR precios desde el inventario. Cada cambio te llega a Novedades. Cuando ya no haga falta, vuelve a «Subir» o «No». ¿Continuar?`
      : next === 'raise'
        ? `${userName} podrá SUBIR precios desde el inventario (nunca bajarlos). Cada subida te llega a Novedades. ¿Continuar?`
        : `${userName} ya no podrá cambiar precios. ¿Continuar?`;
    if (window.confirm(msg)) {
      const result = await setPriceLevelAction(userId, next);
      if (result.success) await fetchUsers();
      else alert('Error al cambiar el permiso: ' + result.error);
    }
  };

  // Control de la columna «Precios»: tres opciones con db/precios_bajar_01.sql;
  // sin él, el No / Sí de «Subir precios» de siempre.
  const priceControl = (user: { id: string; full_name: string; can_raise_prices?: boolean; can_lower_prices?: boolean }) =>
    lowerInstalled ? (
      <PriceLevelControl
        level={priceLevelOf(user)}
        onChange={(next) => handleSetPriceLevel(user.id, user.full_name, priceLevelOf(user), next)}
      />
    ) : (
      <TwoWayControl
        value={!!user.can_raise_prices}
        labels={['No', 'Sí']}
        onChange={(next) => handleSetRaise(user.id, user.full_name, !!user.can_raise_prices, next)}
      />
    );

  const handleSetPhone = async (userId: string, userName: string, current: boolean, next: boolean) => {
    if (next === current) return;
    const msg = next
      ? `En el teléfono, ${userName} verá solo Consultar precio y Vender. En la computadora, todo como hoy. ¿Continuar?`
      : `${userName} verá todo también en el teléfono. ¿Continuar?`;
    if (window.confirm(msg)) {
      const result = await setPhoneSimpleModeAction(userId, next);
      if (result.success) await fetchUsers();
      else alert('Error al cambiar el permiso: ' + result.error);
    }
  };

  const handleSetFiar = async (userId: string, userName: string, current: boolean, next: boolean) => {
    if (next === current) return;
    const msg = next
      ? `¿Darle a ${userName} el permiso de fiar? Le aparecen Fiado en la caja y Cuentas por cobrar en el menú.`
      : `¿Quitarle a ${userName} el permiso de fiar? Ya no verá Fiado en la caja ni Cuentas por cobrar. Las deudas no se borran.`;
    if (window.confirm(msg)) {
      const result = await setCanFiarAction(userId, next);
      if (result.success) await fetchUsers();
      else alert('Error al cambiar el permiso: ' + result.error);
    }
  };

  const handleSetBuscarVenta = async (userId: string, userName: string, current: boolean, next: boolean) => {
    if (next === current) return;
    const msg = next
      ? `${userName} verá «Buscar venta» en el menú de la computadora (en el teléfono no sale): escanea un producto, ve las ventas donde se vendió y hace el cambio desde ahí. ¿Continuar?`
      : `${userName} ya no verá «Buscar venta». Los cambios desde el historial y la caja siguen igual. ¿Continuar?`;
    if (window.confirm(msg)) {
      const result = await setCanBuscarVentaAction(userId, next);
      if (result.success) await fetchUsers();
      else alert('Error al cambiar el permiso: ' + result.error);
    }
  };

  // Celda de «Buscar venta»: interruptor para cajeros y vendedores; el dueño
  // siempre la tiene; el rol consulta no.
  const buscarVentaCell = (user: { id: string; full_name: string; role: string; can_buscar_venta?: boolean }) =>
    rolConPermisoBuscarVenta(user.role) ? (
      <TwoWayControl
        value={!!user.can_buscar_venta}
        labels={['No', 'Sí']}
        onChange={(next) => handleSetBuscarVenta(user.id, user.full_name, !!user.can_buscar_venta, next)}
      />
    ) : user.role === 'owner'
      ? <span className="text-xs text-teal-700 font-semibold">Siempre</span>
      : <span className="text-xs text-slate-400 italic">—</span>;

  const handleSetFiadoPoints = async (storeId: string, storeName: string, current: boolean, next: boolean) => {
    if (next === current) return;
    const msg = next
      ? `En ${storeName}, cuando un cliente termine de pagar un fiado, se le sumarán los puntos de esa compra. ¿Continuar?`
      : `En ${storeName}, al terminar de pagar un fiado NO se sumarán puntos. ¿Continuar?`;
    if (window.confirm(msg)) {
      const result = await setFiadoPointsOnPayoffAction(storeId, next);
      if (result.success) await fetchStoreSettings();
      else alert('Error al cambiar el ajuste: ' + result.error);
    }
  };

  const handleSetCrediagro = async (storeId: string, storeName: string, current: boolean, next: boolean) => {
    if (next === current) return;
    const msg = next
      ? `En la caja de ${storeName} aparecerá el botón «Crediagro». La caja que esté abierta lo ve al recargar la página. ¿Continuar?`
      : `En la caja de ${storeName} ya no aparecerá «Crediagro». Las ventas ya cobradas con Crediagro no cambian. ¿Continuar?`;
    if (window.confirm(msg)) {
      const result = await setCrediagroEnabledAction(storeId, next);
      if (result.success) await fetchStoreSettings();
      else alert('Error al cambiar el ajuste: ' + result.error);
    }
  };

  const handleSetModelPrice = async (storeId: string, storeName: string, current: boolean, next: boolean) => {
    if (next === current) return;
    const msg = next
      ? `En ${storeName} aparecerá el 💲 en cada modelo del inventario, para cambiar el precio de todas sus variantes de una vez. ¿Continuar?`
      : `En ${storeName} ya no aparecerá el 💲: los precios se cambiarán variante por variante. ¿Continuar?`;
    if (window.confirm(msg)) {
      const result = await setModelPriceEnabledAction(storeId, next);
      if (result.success) await fetchStoreSettings();
      else alert('Error al cambiar el ajuste: ' + result.error);
    }
  };

  if (isPageLoading) {
    return (
      <div className="h-full flex items-center justify-center text-slate-500 w-full">
        <div className="animate-pulse flex flex-col items-center">
          <div className="w-8 h-8 border-4 border-teal-500 border-t-transparent rounded-full animate-spin mb-4"></div>
          <p>Verificando permisos...</p>
        </div>
      </div>
    );
  }

  if (!isAuthorized) return null;

  return (
    <div className="flex flex-col lg:flex-row gap-6 p-2 lg:p-0">
      
      {/* === COLUMNA IZQUIERDA: FORMULARIO === */}
      <div className="w-full lg:w-[380px] xl:w-[420px] flex-shrink-0 flex flex-col gap-4 pr-1">
        
        <div>
          <h1 className="text-2xl font-bold text-slate-800">Control de Acceso</h1>
          <p className="text-sm text-slate-500">Añade o revoca permisos al sistema POS.</p>
        </div>

        <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 flex-shrink-0">
          <h2 className="font-semibold text-slate-700 mb-4 pb-2 border-b border-slate-100">Crear Nuevo Usuario</h2>
          
          {serverMessage && (
            <div className={`p-3 rounded-lg mb-4 text-sm font-medium ${
              serverMessage.type === 'success' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-red-50 text-red-700 border border-red-200'
            }`}>
              {serverMessage.text}
            </div>
          )}

          <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
            <div>
              <label className="block text-xs font-bold tracking-wide text-slate-600 uppercase mb-1">Nombre Completo</label>
              <input type="text" {...register('full_name')} placeholder="Ej: Ana María" className="w-full p-2.5 border border-slate-300 rounded-lg text-sm bg-slate-50 hover:bg-white focus:bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600 transition" />
              {errors.full_name && <p className="text-rose-500 text-xs mt-1 font-medium">{errors.full_name.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold tracking-wide text-slate-600 uppercase mb-1">Correo Electrónico</label>
              <input type="email" {...register('email')} placeholder="ana@ejemplo.com" className="w-full p-2.5 border border-slate-300 rounded-lg text-sm bg-slate-50 hover:bg-white focus:bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600 transition" />
              {errors.email && <p className="text-rose-500 text-xs mt-1 font-medium">{errors.email.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold tracking-wide text-slate-600 uppercase mb-1">Contraseña Temporal</label>
              <input type="password" {...register('password')} placeholder="••••••••" className="w-full p-2.5 border border-slate-300 rounded-lg text-sm bg-slate-50 hover:bg-white focus:bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600 transition" />
              {errors.password && <p className="text-rose-500 text-xs mt-1 font-medium">{errors.password.message}</p>}
            </div>

            {/* Rol: define a qué entra la persona. */}
            <div>
              <label className="block text-xs font-bold tracking-wide text-slate-600 uppercase mb-1">Rol</label>
              <select
                {...register('role', { onChange: e => setRolElegido(e.target.value as AppRole) })}
                className="w-full p-2.5 border border-slate-300 rounded-lg text-sm bg-slate-50 hover:bg-white focus:bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600 transition cursor-pointer"
              >
                {ASSIGNABLE_ROLES.map(r => (
                  <option key={r} value={r}>{ROLE_LABEL[r]}</option>
                ))}
              </select>
              <p className="text-[11px] text-slate-500 mt-1 leading-snug">{ROLE_HELP[rolElegido]}</p>
              {errors.role && <p className="text-rose-500 text-xs mt-1 font-medium">{errors.role.message}</p>}
            </div>

            {/* 3. Selector de Sucursal */}
            <div>
              <label className="block text-xs font-bold tracking-wide text-slate-600 uppercase mb-1">Sucursal Asignada</label>
              <select {...register('assigned_store_id')} className="w-full p-2.5 border border-slate-300 rounded-lg text-sm bg-slate-50 hover:bg-white focus:bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600 transition cursor-pointer">
                <option value="">Seleccione una tienda...</option>
                {stores.map((store) => (
                  <option key={store.id} value={store.id}>
                    {store.name}
                  </option>
                ))}
              </select>
              {errors.assigned_store_id && <p className="text-rose-500 text-xs mt-1 font-medium">{errors.assigned_store_id.message}</p>}
            </div>

            <button type="submit" disabled={isFormLoading} className="w-full mt-6 bg-[#0f5c5c] text-white py-2.5 rounded-lg text-sm font-bold hover:bg-[#0a4545] shadow-md hover:shadow-lg transition-all flex justify-center items-center disabled:opacity-70 disabled:cursor-not-allowed">
              {isFormLoading ? (
                 <span className="flex items-center gap-2">
                   <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                   Creando...
                 </span>
              ) : 'Guardar Usuario'}
            </button>
          </form>
        </div>

        {/* Precio por modelo: en qué tiendas aparece el 💲 del inventario. */}
        {modelPriceInstalled && stores.length > 0 && (
          <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 flex-shrink-0">
            <h2 className="font-semibold text-slate-700 pb-2 border-b border-slate-100">💲 Precio por modelo</h2>
            <p className="text-[11px] text-slate-500 mt-2 mb-3 leading-snug">
              Cambiar el precio de todas las variantes de un modelo de una vez. Tú subes o bajas; los cajeros con «Subir precios» solo suben.
            </p>
            <div className="space-y-2">
              {stores.map((store) => {
                const on = !!modelPriceByStore[store.id];
                return (
                  <div key={store.id} className="flex justify-between items-center gap-2">
                    <span className="text-sm font-medium text-slate-700 flex items-center gap-1.5">
                      <StoreIcon className="w-3.5 h-3.5 text-slate-400" />
                      {store.name}
                    </span>
                    <TwoWayControl
                      value={on}
                      labels={['No', 'Sí']}
                      onChange={(next) => handleSetModelPrice(store.id, store.name, on, next)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Crediagro: en qué tiendas sale el botón en la caja. */}
        {crediagroInstalled && stores.length > 0 && (
          <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 flex-shrink-0">
            <h2 className="font-semibold text-slate-700 pb-2 border-b border-slate-100 flex items-center gap-2">
              <CrediagroLogo className="w-5 h-5 rounded" /> Crediagro en la caja
            </h2>
            <p className="text-[11px] text-slate-500 mt-2 mb-3 leading-snug">
              Cobrar con Crediagro, igual que con Cashea: la inicial se paga en la tienda y el resto lo paga Crediagro.
            </p>
            <div className="space-y-2">
              {stores.map((store) => {
                // Sin fila en store_settings = Sí (como el valor por defecto).
                const on = crediagroByStore[store.id] !== false;
                return (
                  <div key={store.id} className="flex justify-between items-center gap-2">
                    <span className="text-sm font-medium text-slate-700 flex items-center gap-1.5">
                      <StoreIcon className="w-3.5 h-3.5 text-slate-400" />
                      {store.name}
                    </span>
                    <TwoWayControl
                      value={on}
                      labels={['No', 'Sí']}
                      onChange={(next) => handleSetCrediagro(store.id, store.name, on, next)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Fiado: si al terminar de pagar se suman los puntos de la compra. */}
        {fiadoPointsInstalled && stores.length > 0 && (
          <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 flex-shrink-0">
            <h2 className="font-semibold text-slate-700 pb-2 border-b border-slate-100">✪ Puntos al terminar de pagar un fiado</h2>
            <p className="text-[11px] text-slate-500 mt-2 mb-3 leading-snug">
              Al fiar no se ganan puntos. Cuando el cliente termina de pagar, se suman o no según esta tienda.
            </p>
            <div className="space-y-2">
              {stores.map((store) => {
                // Sin fila en store_settings = Sí (como el valor por defecto).
                const on = fiadoPointsByStore[store.id] !== false;
                return (
                  <div key={store.id} className="flex justify-between items-center gap-2">
                    <span className="text-sm font-medium text-slate-700 flex items-center gap-1.5">
                      <StoreIcon className="w-3.5 h-3.5 text-slate-400" />
                      {store.name}
                    </span>
                    <TwoWayControl
                      value={on}
                      labels={['No', 'Sí']}
                      onChange={(next) => handleSetFiadoPoints(store.id, store.name, on, next)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* === COLUMNA DERECHA: LISTA DE USUARIOS === */}
      <div className="w-full flex-1 flex flex-col gap-4">
        
        <div className="hidden lg:block">
          <h2 className="text-2xl font-bold text-slate-800">Usuarios Registrados</h2>
          <p className="text-sm text-slate-500">Gestiona el equipo de trabajo.</p>
        </div>

        <div className="bg-white rounded-xl shadow-sm border border-slate-200 flex flex-col overflow-hidden">
          
          {/* == VISTA MOBILE: Tarjetas == */}
          <div className="md:hidden p-4 space-y-3 bg-slate-50/50">
            {users.map((user) => (
              <div key={user.id} className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm flex flex-col gap-3">
                <div className="flex justify-between items-start">
                  <div>
                    <h3 className="font-bold text-slate-800">{user.full_name}</h3>
                    <p className="text-xs text-slate-500 mb-1">{user.email}</p>
                    {/* Badge de Sucursal en Móvil */}
                    <p className="text-[10px] font-semibold text-slate-500 flex items-center gap-1">
                      <StoreIcon className="w-3 h-3" />
                      {getStoreName(user.assigned_store_id, user.role)}
                    </p>
                  </div>
                  <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider ${ROLE_BADGE_CLASS[user.role as AppRole] ?? 'bg-slate-100 text-slate-600'}`}>
                    {ROLE_BADGE[user.role as AppRole] ?? user.role}
                  </span>
                </div>
                
                <div className="flex justify-between items-center pt-3 border-t border-slate-100">
                  <span className={`flex items-center gap-1.5 text-xs font-semibold ${user.is_active ? 'text-emerald-600' : 'text-rose-500'}`}>
                    <span className={`w-2 h-2 rounded-full ${user.is_active ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]' : 'bg-rose-500'}`}></span>
                    {user.is_active ? 'Activo' : 'Inactivo'}
                  </span>

                  {user.role !== 'owner' && (
                    <button
                      onClick={() => handleToggleStatus(user.id, user.full_name, user.is_active)}
                      className={`px-3 py-1.5 rounded-lg transition border text-xs font-bold ${
                        user.is_active
                          ? 'text-rose-600 border-rose-200 bg-rose-50 hover:bg-rose-100'
                          : 'text-emerald-700 border-emerald-200 bg-emerald-50 hover:bg-emerald-100'
                      }`}
                    >
                      {user.is_active ? 'Desactivar' : 'Reactivar'}
                    </button>
                  )}
                </div>

                {user.role === 'cashier' && (
                  <div className="flex justify-between items-center gap-2 pt-3 border-t border-slate-100">
                    <span className="text-xs font-semibold text-slate-500">Reposición</span>
                    <RestockScopeControl
                      scope={scopeOf(user)}
                      onChange={(next) => handleSetScope(user.id, user.full_name, scopeOf(user), next)}
                    />
                  </div>
                )}
                {user.role === 'cashier' && permsInstalled && (
                  <>
                    <div className="flex justify-between items-center gap-2">
                      <span className="text-xs font-semibold text-slate-500">{lowerInstalled ? 'Precios' : 'Subir precios'}</span>
                      {priceControl(user)}
                    </div>
                    <div className="flex justify-between items-center gap-2">
                      <span className="text-xs font-semibold text-slate-500">En el teléfono</span>
                      <TwoWayControl
                        value={!!user.phone_simple_mode}
                        labels={['Todo', 'Precio y caja']}
                        onChange={(next) => handleSetPhone(user.id, user.full_name, !!user.phone_simple_mode, next)}
                      />
                    </div>
                  </>
                )}
                {user.role === 'cashier' && fiadoInstalled && (
                  <div className="flex justify-between items-center gap-2">
                    <span className="text-xs font-semibold text-slate-500">Fiado y cuentas por cobrar</span>
                    <TwoWayControl
                      value={!!user.can_fiar}
                      labels={['No', 'Sí']}
                      onChange={(next) => handleSetFiar(user.id, user.full_name, !!user.can_fiar, next)}
                    />
                  </div>
                )}
                {rolConPermisoBuscarVenta(user.role) && buscarVentaInstalled && (
                  <div className={`flex justify-between items-center gap-2 ${user.role === 'cashier' ? '' : 'pt-3 border-t border-slate-100'}`}>
                    <span className="text-xs font-semibold text-slate-500">Buscar venta</span>
                    {buscarVentaCell(user)}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* == VISTA DESKTOP/TABLET: Tabla == */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200 shadow-sm">
                <tr className="text-[11px] uppercase tracking-wider text-slate-500 font-bold">
                  <th className="px-6 py-4">Usuario</th>
                  <th className="px-6 py-4">Sucursal</th>
                  <th className="px-6 py-4">Rol</th>
                  <th className="px-6 py-4 text-center">Reposición</th>
                  {permsInstalled && <th className="px-4 py-4 text-center">{lowerInstalled ? 'Precios' : 'Subir precios'}</th>}
                  {permsInstalled && <th className="px-4 py-4 text-center">En el teléfono</th>}
                  {fiadoInstalled && <th className="px-4 py-4 text-center">Fiado y cuentas por cobrar</th>}
                  {buscarVentaInstalled && <th className="px-4 py-4 text-center">Buscar venta</th>}
                  <th className="px-6 py-4">Estado</th>
                  <th className="px-6 py-4 text-center">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {users.map((user) => (
                  <tr key={user.id} className="hover:bg-slate-50 transition">
                    <td className="px-6 py-4">
                      <div className="font-bold text-slate-800">{user.full_name}</div>
                      <div className="text-xs text-slate-500">{user.email}</div>
                    </td>
                    {/* Nueva Columna Sucursal */}
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-1.5 text-slate-600 font-medium text-xs bg-slate-100 px-2.5 py-1 rounded-lg w-fit border border-slate-200">
                        <StoreIcon className="w-3.5 h-3.5 text-slate-400" />
                        {getStoreName(user.assigned_store_id, user.role)}
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <span className={`px-2.5 py-1 rounded-full text-[11px] font-bold tracking-wide uppercase ${ROLE_BADGE_CLASS[user.role as AppRole] ?? 'bg-slate-100 text-slate-600'}`}
                            title={ROLE_LABEL[user.role as AppRole] ?? user.role}>
                        {ROLE_BADGE[user.role as AppRole] ?? user.role}
                      </span>
                    </td>
                    <td className="px-6 py-4">
                      {user.role === 'cashier' ? (
                        <div className="flex justify-center" title="Sin reposición · Solo su tienda asignada · Todas las tiendas">
                          <RestockScopeControl
                            scope={scopeOf(user)}
                            onChange={(next) => handleSetScope(user.id, user.full_name, scopeOf(user), next)}
                          />
                        </div>
                      ) : (
                        <span className="block text-center text-xs text-slate-400 italic">—</span>
                      )}
                    </td>
                    {permsInstalled && (
                      <td className="px-4 py-4 text-center">
                        {user.role === 'cashier' ? priceControl(user) : <span className="text-xs text-slate-400 italic">—</span>}
                      </td>
                    )}
                    {permsInstalled && (
                      <td className="px-4 py-4 text-center">
                        {user.role === 'cashier' ? (
                          <TwoWayControl
                            value={!!user.phone_simple_mode}
                            labels={['Todo', 'Precio y caja']}
                            onChange={(next) => handleSetPhone(user.id, user.full_name, !!user.phone_simple_mode, next)}
                          />
                        ) : <span className="text-xs text-slate-400 italic">—</span>}
                      </td>
                    )}
                    {fiadoInstalled && (
                      <td className="px-4 py-4 text-center">
                        {user.role === 'cashier' ? (
                          <TwoWayControl
                            value={!!user.can_fiar}
                            labels={['No', 'Sí']}
                            onChange={(next) => handleSetFiar(user.id, user.full_name, !!user.can_fiar, next)}
                          />
                        ) : user.role === 'owner'
                          ? <span className="text-xs text-teal-700 font-semibold">Siempre</span>
                          : <span className="text-xs text-slate-400 italic">—</span>}
                      </td>
                    )}
                    {buscarVentaInstalled && (
                      <td className="px-4 py-4 text-center">{buscarVentaCell(user)}</td>
                    )}
                    <td className="px-6 py-4">
                      <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold ${user.is_active ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'}`}>
                         <span className={`w-1.5 h-1.5 rounded-full ${user.is_active ? 'bg-emerald-500 shadow-[0_0_5px_rgba(16,185,129,0.5)]' : 'bg-rose-500'}`}></span>
                        {user.is_active ? 'Activo' : 'Inactivo'}
                      </span>
                    </td>
                    <td className="px-6 py-4 text-center">
                      {user.role !== 'owner' ? (
                        <button
                          onClick={() => handleToggleStatus(user.id, user.full_name, user.is_active)}
                          className={`px-3 py-1.5 rounded-md transition border text-xs font-bold ${
                            user.is_active 
                              ? 'text-rose-600 border-rose-200 bg-rose-50 hover:bg-rose-100' 
                              : 'text-emerald-700 border-emerald-200 bg-emerald-50 hover:bg-emerald-100'
                          }`}
                        >
                          {user.is_active ? 'Desactivar' : 'Reactivar'}
                        </button>
                      ) : (
                         <span className="text-xs text-slate-400 italic">No aplicable</span>
                      )}
                    </td>
                  </tr>
                ))}
                {users.length === 0 && (
                  <tr>
                    <td colSpan={permsInstalled ? 8 : 6} className="px-6 py-12 text-center text-slate-400">
                      <svg className="w-12 h-12 mx-auto mb-3 text-slate-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" /></svg>
                      <p className="text-base font-medium text-slate-500">No hay usuarios registrados</p>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

        </div>
      </div>
    </div>
  );
}