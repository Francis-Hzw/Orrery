import { useSyncExternalStore } from 'react'
import { createLanguageStore, LANGUAGE_KEY, translate } from './i18n-core'
export type { Language, Locale } from './i18n-core'

let storage: Storage | undefined
try { storage = globalThis.localStorage } catch { /* Restricted browser storage. */ }
const store = createLanguageStore(storage, () => typeof navigator === 'undefined' ? ['zh-CN'] : navigator.languages?.length ? navigator.languages : [navigator.language])
export const getLocale = store.getLocale
export const getLanguage = store.getLanguage
export const setLanguage = store.setLanguage
export const t = (message: string, ...values: (string | number)[]) => translate(getLocale(), message, ...values)
export function useLocale() {
  useSyncExternalStore(store.subscribe, store.getLanguage, store.getLanguage)
  return useSyncExternalStore(store.subscribe, store.getLocale, store.getLocale)
}
const updateDocument = () => { if (typeof document !== 'undefined') document.documentElement.lang = getLocale() }
store.subscribe(updateDocument)
updateDocument()
if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => { if (event.key === LANGUAGE_KEY || event.key === null) store.sync() })
  window.addEventListener('languagechange', store.systemChanged)
}
