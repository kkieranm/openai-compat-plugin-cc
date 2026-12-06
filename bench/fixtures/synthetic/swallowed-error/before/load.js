import { readFileSync } from 'node:fs';
export function load(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}
