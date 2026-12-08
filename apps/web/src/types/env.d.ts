/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** API origin, e.g. https://api.example.com (default http://localhost:4000). */
  readonly VITE_API_URL?: string
  /** Show "Continue with Google" (needs GOOGLE_CLIENT_ID on the API). */
  readonly VITE_GOOGLE_SIGNIN?: string
  /** "1": register the service worker in `vite dev` too (to try web push locally; production builds always do). */
  readonly VITE_ENABLE_SW?: string
}
interface ImportMeta {
  readonly env: ImportMetaEnv
}
