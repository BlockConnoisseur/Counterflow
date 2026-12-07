import { getAddressDecoder, type Address, type ReadonlyUint8Array } from '@solana/kit';

/**
 * What a deployment pins for an upgradeable program: who may change the code, and the code itself.
 * The loader's program-data account is: state tag 3 (u32) | deployment slot (u64) | authority
 * option (1 + 32 bytes) | ELF | zero padding.
 *
 * The slot and the padding are left out on purpose. Anyone can pay for the loader's `ExtendProgram`,
 * which rewrites the slot and appends zero bytes without touching the code or the authority. A pin
 * over the whole account would let a stranger make every client refuse to sign.
 */
export const PROGRAM_DATA_HEADER = 45;
export interface ProgramDataPin { authority: Address | null; codeSha256: string }

export async function programDataPin(data: ReadonlyUint8Array): Promise<ProgramDataPin | null> {
  if (data.length < PROGRAM_DATA_HEADER || data[0] !== 3 || data[1] || data[2] || data[3] || data[12] > 1) return null;
  let end = data.length;
  while (end > PROGRAM_DATA_HEADER && data[end - 1] === 0) end--;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(data.slice(PROGRAM_DATA_HEADER, end))));
  return {
    authority: data[12] === 1 ? getAddressDecoder().decode(Uint8Array.from(data.slice(13, 45))) : null,
    codeSha256: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''),
  };
}
