import { english } from './locales/en'

export type Locale = 'zh-CN' | 'en'
export type Language = 'system' | Locale
export const LANGUAGE_KEY = 'orrery.ui.language'
export const isLanguage = (value: unknown): value is Language => value === 'system' || value === 'zh-CN' || value === 'en'

export function resolveLocale(language: Language, languages: readonly string[]): Locale {
  if (language !== 'system') return language
  return languages[0]?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

/** Only app-owned messages enter this function. Never translate conversation data. */
export function translate(locale: Locale, message: string, ...values: (string | number)[]): string {
  const template = locale === 'en' && Object.hasOwn(english, message) ? english[message]! : message
  return template.replace(/\{(\d+)\}/g, (token, index: string) => String(values[Number(index)] ?? token))
}

export function createLanguageStore(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, systemLanguages: () => readonly string[]) {
  const read = (): Language => {
    try { const value = storage?.getItem(LANGUAGE_KEY); return isLanguage(value) ? value : 'system' }
    catch { return 'system' }
  }
  let language = read()
  let locale = resolveLocale(language, systemLanguages())
  const listeners = new Set<() => void>()
  const notify = () => { locale = resolveLocale(language, systemLanguages()); listeners.forEach(listener => listener()) }
  return {
    getLanguage: () => language,
    getLocale: () => locale,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    setLanguage: (value: Language): boolean => {
      if (!isLanguage(value)) return false
      language = value
      let saved = false
      try { if (storage) { storage.setItem(LANGUAGE_KEY, value); saved = true } } catch { /* Keep the choice for this window. */ }
      notify()
      return saved
    },
    sync: () => { language = read(); notify() },
    systemChanged: () => { if (language === 'system') notify() },
  }
}
