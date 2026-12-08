import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  server: {
    // 127.0.0.1, not "localhost": on Windows "localhost" can resolve to ::1 first.
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // The page and the API share one origin, as they will behind Nginx (stage 9),
    // so the API needs no CORS rules. `vite preview` uses the same pass-through.
    proxy: {
      '/api': 'http://127.0.0.1:4000',
      // Live seat updates (stage 7): Socket.io over a WebSocket.
      '/socket.io': { target: 'http://127.0.0.1:4000', ws: true },
    },
  },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
  },
});
