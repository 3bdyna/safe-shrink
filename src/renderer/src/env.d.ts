/// <reference types="vite/client" />

import type { SafeShrinkApi } from '../../shared/types';

declare global {
  interface Window {
    safeShrink: SafeShrinkApi;
  }
}

export {};
