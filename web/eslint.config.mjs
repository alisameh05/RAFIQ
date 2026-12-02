import { defineConfig } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTypeScript from 'eslint-config-next/typescript';

export default defineConfig([{ ignores: ['public/vision/cpu-v1/*.{js,mjs}'] }, ...nextVitals, ...nextTypeScript]);
