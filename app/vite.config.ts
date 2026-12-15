import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sveltekit()],
  // Pi Durable, pi-ai, and jiti must stay real Node ESM packages at runtime:
  // they load storage drivers, model providers, and workspace extensions from disk.
  ssr: {
    external: [
      '@earendil-works/pi-durable',
      '@earendil-works/pi-durable/codemode',
      '@earendil-works/pi-codemode',
      '@earendil-works/pi-ai',
      '@earendil-works/chord',
      '@earendil-works/pi-schema',
      '@pydantic/monty',
      '@pydantic/monty/node',
      'jiti'
    ]
  }
});
