// Сборка логики игры (src/sim) в один JS-файл для сервера: он переигрывает забеги и сам считает очки.
// Запуск: npm run build:sim → server/vendor/sim.js. Пересобирай после любых изменений в src/sim или src/config.ts.
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'server/vendor',
    emptyOutDir: false,
    minify: false,
    lib: {
      entry: 'src/sim/Simulation.ts',
      formats: ['es'],
      fileName: () => 'sim.js',
    },
  },
});
