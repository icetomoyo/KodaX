import { createVitestConfig } from '../../vitest.config.js';

export default createVitestConfig({ include: ['src/**/*.test.ts', 'src/**/*.test.tsx'], exclude: [] });
