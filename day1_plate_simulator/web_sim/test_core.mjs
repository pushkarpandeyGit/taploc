import { runSelfTests } from './src/sim_core.js';

const results = runSelfTests();
let allPass = true;
for (const r of results) {
  console.log(`[${r.pass ? 'PASS' : 'FAIL'}] ${r.name} -> ${r.detail}`);
  if (!r.pass) allPass = false;
}
process.exitCode = allPass ? 0 : 1;
