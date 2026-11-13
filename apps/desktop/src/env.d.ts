/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_ORRERY_URL?: string
  readonly VITE_ORRERY_TOKEN?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
