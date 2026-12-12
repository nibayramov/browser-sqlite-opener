import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const basePath = process.env.BASE_PATH
  ? `${process.env.BASE_PATH.replace(/\/+$/, '')}/`
  : '/';

export default defineConfig({
  base: basePath,
  plugins: [tailwindcss(), react()],
});
