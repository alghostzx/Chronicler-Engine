import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Reutiliza workers entre arquivos: cada suíte já isola seu estado com
    // SQLite :memory: e instâncias próprias de buildApp()/jsdom.
    isolate: false,
  },
});
