// Logo de Crediagro (la «e» con la hoja sobre círculo oscuro), servido desde
// /public/crediagro.png. Sale de la foto que mandó el dueño: si algún día llega
// el archivo original, basta con reemplazar ese PNG.
export default function CrediagroLogo({ className = 'w-6 h-6 rounded-md' }: { className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/crediagro.png" alt="Crediagro" title="Crediagro" className={className} draggable={false} />;
}
