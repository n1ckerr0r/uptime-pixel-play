import { defineConfig } from 'vite';

// Сервер рекордов (папка server/) по умолчанию слушает порт 3001.
// В dev и preview проксируем /api туда, чтобы не возиться с CORS.
const API_TARGET = process.env.API_TARGET ?? 'http://localhost:3001';
const proxy = {
  '/api': { target: API_TARGET, changeOrigin: true },
};

export default defineConfig({
  base: './',
  server: { proxy },
  preview: { proxy },
  build: {
    // Phaser сам по себе весит ~1.5 МБ, это нормально.
    chunkSizeWarningLimit: 2000,
  },
});
