import { mkdir, readFile, readdir, open, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { digest, validateConfiguration } from './source.mjs';
import { initialProjection, applyBlock } from './projector.mjs';

async function atomicWrite(path, text) {
  const temporary = path + '.pending';
  const handle = await open(temporary, 'w', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, path);
}
export async function openIndexerStore(directory, input) {
  const config = validateConfiguration(input);
  if (!config.enabled) throw new Error('No archive is opened when native indexing is disabled.');
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  const lockPath = join(root, 'writer.lock');
  const lock = await open(lockPath, 'wx', 0o600).catch(() => { throw new Error('The archive already has a writer lock. Check the prior process before explicitly removing a stale lock.'); });
  await lock.writeFile(String(process.pid));
  let state = initialProjection(config), chain = digest(config), blocked = null, updatedAt = null;
  const records = [];
  try {
    const files = await readdir(root);
    if (files.includes('blocked.json')) blocked = JSON.parse(await readFile(join(root, 'blocked.json'), 'utf8'));
    for (const filename of files.filter(file => /^\d{16}-\d{16}\.json$/.test(file)).sort()) {
      const record = JSON.parse(await readFile(join(root, filename), 'utf8'));
      const { hash, ...body } = record;
      if (hash !== digest(body) || record.previous !== chain || record.from !== state.lastSlot + 1 || record.configHash !== digest(config) ||
          !Array.isArray(record.blocks) || record.blocks.length === 0 || record.to !== record.blocks.at(-1).slot) throw new Error('Archive digest, configuration, or contiguous coverage is invalid.');
      for (const { slot, block } of record.blocks) await applyBlock(state, slot, block, config);
      records.push(record); chain = hash; updatedAt = record.indexedAt;
    }
  } catch (error) { await lock.close(); await unlink(lockPath); throw error; }
  return {
    config, root,
    get state() { return state; }, get records() { return records; }, get digest() { return chain; },
    get blocked() { return blocked; }, get updatedAt() { return updatedAt; },
    async block(reason) {
      blocked = { reason, detectedAt: new Date().toISOString(), slot: state.lastSlot };
      await atomicWrite(join(root, 'blocked.json'), JSON.stringify(blocked));
    },
    async commit(blocks) {
      if (blocked) throw new Error('Archive is blocked pending explicit investigation.');
      if (!Array.isArray(blocks) || !blocks.length || blocks.length > 128) throw new Error('A bounded block batch is required.');
      // Duplicate exact batches are idempotent; a changed historical block is a finality conflict.
      if (blocks.at(-1).slot <= state.lastSlot) {
        for (const entry of blocks) if (state.blockHashes[entry.slot] !== digest(entry.block)) {
          await this.block('Conflicting finalized block was replayed.'); throw new Error(blocked.reason);
        }
        return false;
      }
      const next = structuredClone(state);
      try { for (const { slot, block } of blocks) await applyBlock(next, slot, block, config); }
      catch (error) { await this.block(error.message); throw error; }
      const body = { version: 1, configHash: digest(config), previous: chain, from: state.lastSlot + 1, to: next.lastSlot, indexedAt: new Date().toISOString(), blocks };
      const record = { ...body, hash: digest(body) };
      const filename = `${String(body.from).padStart(16, '0')}-${String(body.to).padStart(16, '0')}.json`;
      await atomicWrite(join(root, filename), JSON.stringify(record));
      state = next; chain = record.hash; updatedAt = record.indexedAt; records.push(record);
      return true;
    },
    async close() { await lock.close(); await unlink(lockPath); },
  };
}

export function createIngester(store, rpc) {
  let busy = false, lastVerifiedAt = null, error = null, tip = null;
  return {
    get status() { return { busy, lastVerifiedAt, error, tip }; },
    async tick() {
      if (busy || store.blocked) return false;
      busy = true;
      try {
        await rpc.verify();
        const watched = Object.values(store.state.markets).map(m => m.baseMint);
        await rpc.prepare?.(store.state.lastSlot, store.state.lastSlot, watched);
        const anchor = await rpc.block(store.state.lastSlot);
        if (anchor.blockhash !== store.state.lastHash || (store.state.blockHashes[store.state.lastSlot] && digest(anchor) !== store.state.blockHashes[store.state.lastSlot])) {
          await store.block('Previously finalized archive head changed.'); throw new Error('Finalized head conflicts with the durable archive.');
        }
        tip = await rpc.tip();
        if (tip < store.state.lastSlot) throw new Error('RPC finalized tip is behind the durable checkpoint.');
        const end = Math.min(tip, store.state.lastSlot + (rpc.window ?? 128));
        if (end > store.state.lastSlot) {
          await rpc.prepare?.(store.state.lastSlot + 1, end, watched);
          const slots = await rpc.slots(store.state.lastSlot + 1, end);
          const blocks = [];
          for (const slot of slots) blocks.push({ slot, block: await rpc.block(slot) });
          // Trailing omitted slots stay uncommitted until a child proves the skipped-slot chain.
          if (blocks.length) { await rpc.verify(); await store.commit(blocks); }
        }
        error = null; lastVerifiedAt = new Date().toISOString(); return true;
      } catch (failure) {
        error = failure.message;
        if (!store.blocked && /genesis conflicts|program identity|program pointer|Program code/i.test(error)) await store.block(error);
        throw failure;
      }
      finally { busy = false; }
    },
  };
}
