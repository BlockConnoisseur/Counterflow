// Fetches pump.fun's published IDLs (unlicensed upstream, so not vendored) into packages/feed/idl.
import { mkdir, writeFile } from 'node:fs/promises';
const base = 'https://raw.githubusercontent.com/pump-fun/pump-public-docs/main/idl/';
await mkdir(new URL('../../packages/feed/idl/', import.meta.url), { recursive: true });
for (const file of ['pump.json', 'pump_amm.json']) {
  const response = await fetch(base + file); if (!response.ok) throw new Error('Could not fetch ' + file);
  const idl = await response.json(); if (!Array.isArray(idl.events) || !Array.isArray(idl.types)) throw new Error(file + ' is not an Anchor IDL');
  await writeFile(new URL('../../packages/feed/idl/' + file, import.meta.url), JSON.stringify(idl));
  console.log('Fetched', file, idl.address);
}
