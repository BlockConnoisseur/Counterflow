import { AccountRole, getAddressEncoder, type Address, type Instruction } from '@solana/kit';

export const utf8 = (value: string) => new TextEncoder().encode(value);
export const publicKey = (value: Address) => Uint8Array.from(getAddressEncoder().encode(value));
export const join = (...fields: Uint8Array[]) => {
  const bytes = new Uint8Array(fields.reduce((length, field) => length + field.length, 0));
  let offset = 0;
  for (const field of fields) {
    bytes.set(field, offset);
    offset += field.length;
  }
  return bytes;
};
export const ro = (address: Address) => ({ address, role: AccountRole.READONLY });
export const rw = (address: Address) => ({ address, role: AccountRole.WRITABLE });
export const signer = (address: Address) => ({ address, role: AccountRole.WRITABLE_SIGNER });
export const ix = (programAddress: Address, tag: string, accounts: NonNullable<Instruction['accounts']>, args: Uint8Array = new Uint8Array()): Instruction => ({
  programAddress, accounts, data: join(utf8(tag), args),
});

export function integerBytes(value: bigint, length: 4 | 8) {
  if (value < 0n || value >= (1n << BigInt(length * 8))) throw new Error('Native instruction integer is out of range.');
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  if (length === 4) view.setUint32(0, Number(value), true);
  else view.setBigUint64(0, value, true);
  return bytes;
}
