import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const basePath = process.env.BASE_PATH
  ? `${process.env.BASE_PATH.replace(/\/+$/, '')}/`
  : '/';

export default defineConfig({
  base: basePath,
  plugins: [react()],
});
