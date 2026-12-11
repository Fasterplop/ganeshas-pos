// Si el chat de Gani está abierto. Vive aparte para que lo pueda abrir tanto
// el botón flotante (computadora) como la entrada «Gani» del menú del teléfono.
import { create } from 'zustand';

interface GaniState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const useGaniStore = create<GaniState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));
