// Búsqueda de productos tolerante a espacios.
//
// En nov-2026 había 159 productos y 29 modelos con espacios dobles en el
// nombre ("ZAPATILLA  SABINA-33K"). En pantalla se ven como uno solo —el
// navegador los junta—, así que quien escribía "zapatilla sabina" no los
// encontraba en ningún buscador.

/** Minúsculas, cualquier tanda de espacios/tabuladores como un espacio, sin bordes. */
export const normalizeSearch = (s: string | null | undefined): string =>
  (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Patrón para `ilike` que acepta cualquier cantidad de espacios entre
 * palabras: "zapatilla sabina" → "%zapatilla%sabina%". El término debe venir
 * ya limpio de los caracteres que rompen el filtro `.or()` de PostgREST.
 */
export const ilikeWords = (term: string): string => `%${term.trim().split(/\s+/).join('%')}%`;

// Caracteres que rompen el filtro .or() de PostgREST o que la persona no
// quiso usar como comodín.
export const cleanTerm = (s: string) => s.replace(/[,()%_*\\:"']/g, ' ').replace(/\s+/g, ' ').trim();

// Los nombres se guardan casi siempre en mayúsculas y sin tildes
// («BOLIGRAFO»): una letra con tilde que escriba la persona vale por
// cualquier letra en esa posición, así «bolígrafo» encuentra «BOLIGRAFO».
export const accentTolerant = (pattern: string) => pattern.replace(/[áéíóúüÁÉÍÓÚÜ]/g, '_');
