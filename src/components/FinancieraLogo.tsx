// El logo de la financiera de una venta: Cashea o Crediagro.
import CasheaLogo from '@/components/CasheaLogo';
import CrediagroLogo from '@/components/CrediagroLogo';
import type { Financiera } from '@/lib/cashea';

export default function FinancieraLogo({ financiera, className }: { financiera: Financiera; className?: string }) {
  return financiera === 'crediagro' ? <CrediagroLogo className={className} /> : <CasheaLogo className={className} />;
}
