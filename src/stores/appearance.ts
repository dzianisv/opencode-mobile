import { create } from "zustand"
import type { AppearancePreference } from "../lib/appearance"

interface AppearanceState {
  preference: AppearancePreference
  setPreference: (preference: AppearancePreference) => void
}

// Kept independent from SecureStore so theme-aware presentational components
// and their Node-based regression tests do not load native storage modules.
export const useAppearance = create<AppearanceState>((set) => ({
  preference: "system",
  setPreference: (preference) => set({ preference }),
}))
