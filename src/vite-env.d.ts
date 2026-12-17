/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" in the static demo's build (vite.demo.config.ts); absent in the app's. */
  readonly VITE_DEMO?: string;
}
