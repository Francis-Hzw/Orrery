import { createContext, useContext, useMemo, useState } from "react"
import type { ReactNode } from "react"

const DraftContext = createContext<{
  draft: { text: string } | null; choose: (text: string) => void; consumed: () => void
} | null>(null)

/** Suggestions prepare an editable draft; they never submit a model request. */
export function ComposerDraftProvider({ children }: { children: ReactNode }) {
  const [draft, setDraft] = useState<{ text: string } | null>(null)
  const value = useMemo(() => ({ draft, choose: (text: string) => setDraft({ text }), consumed: () => setDraft(null) }), [draft])
  return <DraftContext.Provider value={value}>{children}</DraftContext.Provider>
}

export function useComposerDraft() {
  const value = useContext(DraftContext)
  if (!value) throw new Error("Composer draft provider is missing")
  return value
}
