import { address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, type Address } from '@solana/kit';
import { programDataPin } from './program-pin.ts';

/**
 * Reads the chain and reports whether the flagship token and both programs are in their launch state.
 * Every check is read-only. A launch step (opening a pool, an announcement) should go ahead only when
 * every result is `ok`.
 *
 * What it guards against: a hook that can still be switched or removed, a freeze authority, mint
 * extensions the hook does not allow, missing hook accounts, a program whose upgrade authority is a
 * single key instead of the governance account, and code that differs from the reviewed build.
 */

export const LOADER_V3 = address('BPFLoaderUpgradeab1e11111111111111111111111');
export const TOKEN_2022 = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
export const SPL_TOKEN = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

// Token-2022 extension types (spl-token-2022 ExtensionType).
const TRANSFER_HOOK = 14;
const ALLOWED_EXTENSIONS: Record<number, string> = { 14: 'TransferHook', 18: 'MetadataPointer', 19: 'TokenMetadata' };
const MINT_BASE = 82;
const ACCOUNT_TYPE_OFFSET = 165;

export interface ChainAccount { owner: string; executable: boolean; data: Uint8Array }
export type FetchAccount = (account: Address) => Promise<ChainAccount | null>;

export interface LaunchExpectation {
  vault: Address;
  hook: Address;
  mint: Address;
  /** Reviewed build hashes from program-pin.mjs; a missing pin fails the check. */
  codeSha256: { vault?: string; hook?: string };
  decimals?: number;
  /** Whole-token supply, checked once minting is closed. */
  totalSupply?: bigint;
  /** Accepted only while tokens are still being issued; the check reports it as pending. */
  issuingAuthority?: Address;
  /** 'flagship' (CF-32): a two-way token with no transfer hook, protected only inside the vault.
   *  'launchpad' (default): the mandatory Counterflow hook. */
  mode?: 'flagship' | 'launchpad';
}

export interface CheckResult { check: string; ok: boolean; detail: string }

const decodeAddress = (bytes: Uint8Array) => getAddressDecoder().decode(bytes);
const isZero = (bytes: Uint8Array) => bytes.every(byte => byte === 0);
const u32 = (data: Uint8Array, at: number) => new DataView(data.buffer, data.byteOffset).getUint32(at, true);
const u16 = (data: Uint8Array, at: number) => new DataView(data.buffer, data.byteOffset).getUint16(at, true);
const u64 = (data: Uint8Array, at: number) => new DataView(data.buffer, data.byteOffset).getBigUint64(at, true);

function option(data: Uint8Array, at: number): Address | null | undefined {
  const tag = u32(data, at);
  if (tag === 0) return null;
  if (tag === 1) return decodeAddress(data.subarray(at + 4, at + 36));
  return undefined;
}

export interface MintState {
  mintAuthority: Address | null;
  supply: bigint;
  decimals: number;
  initialized: boolean;
  freezeAuthority: Address | null;
  extensions: { type: number; data: Uint8Array }[];
}

export function decodeMint(data: Uint8Array): MintState | null {
  if (data.length < MINT_BASE) return null;
  const mintAuthority = option(data, 0), freezeAuthority = option(data, 46);
  if (mintAuthority === undefined || freezeAuthority === undefined) return null;
  const extensions: MintState['extensions'] = [];
  if (data.length > MINT_BASE) {
    if (data.length <= ACCOUNT_TYPE_OFFSET || data[ACCOUNT_TYPE_OFFSET] !== 1) return null;
    if (!isZero(data.subarray(MINT_BASE, ACCOUNT_TYPE_OFFSET))) return null;
    let at = ACCOUNT_TYPE_OFFSET + 1;
    while (at + 4 <= data.length) {
      const type = u16(data, at), length = u16(data, at + 2);
      if (type === 0) break;
      if (at + 4 + length > data.length) return null;
      extensions.push({ type, data: data.subarray(at + 4, at + 4 + length) });
      at += 4 + length;
    }
  }
  return { mintAuthority, supply: u64(data, 36), decimals: data[44], initialized: data[45] === 1, freezeAuthority, extensions };
}

const utf8 = (text: string) => new TextEncoder().encode(text);
const pda = async (program: Address, seeds: Uint8Array[]) => (await getProgramDerivedAddress({ programAddress: program, seeds }))[0];

export async function checkLaunch(fetchAccount: FetchAccount, expected: LaunchExpectation): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const report = (check: string, ok: boolean, detail: string) => { results.push({ check, ok, detail }); return ok; };
  const governance = await pda(expected.vault, [utf8('cf-upgrade-authority')]);

  for (const [name, program] of [['vault', expected.vault], ['hook', expected.hook]] as const) {
    const account = await fetchAccount(program);
    if (!report(`${name} program exists`, !!account && account.executable && account.owner === LOADER_V3,
      account ? `owner ${account.owner}, executable ${account.executable}` : 'account not found')) continue;
    const programData = await pda(LOADER_V3, [getAddressEncoder().encode(program) as Uint8Array]);
    const linked = account!.data.length === 36 && u32(account!.data, 0) === 2 && decodeAddress(account!.data.subarray(4, 36)) === programData;
    if (!report(`${name} program data`, linked, linked ? programData : 'program account does not point at its program-data account')) continue;
    const dataAccount = await fetchAccount(programData);
    const pin = dataAccount && dataAccount.owner === LOADER_V3 ? await programDataPin(dataAccount.data) : null;
    if (!report(`${name} program data readable`, !!pin, pin ? 'ok' : 'program-data account missing or malformed')) continue;
    report(`${name} upgrade authority is governance`, pin!.authority === governance,
      pin!.authority === null ? 'immutable (no upgrade authority)' : `${pin!.authority}${pin!.authority === governance ? '' : `, expected ${governance}`}`);
    const reviewed = expected.codeSha256[name];
    report(`${name} code matches reviewed build`, !!reviewed && reviewed === pin!.codeSha256,
      reviewed ? (reviewed === pin!.codeSha256 ? pin!.codeSha256 : `${pin!.codeSha256}, expected ${reviewed}`) : `no reviewed hash supplied (chain has ${pin!.codeSha256})`);
  }

  const mintAccount = await fetchAccount(expected.mint);
  const tokenPrograms: string[] = expected.mode === 'flagship' ? [TOKEN_2022, SPL_TOKEN] : [TOKEN_2022];
  const mint = mintAccount && tokenPrograms.includes(mintAccount.owner) ? decodeMint(mintAccount.data) : null;
  if (!report(expected.mode === 'flagship' ? 'mint is a token mint' : 'mint is Token-2022', !!mint && mint.initialized,
    !mintAccount ? 'account not found' : !tokenPrograms.includes(mintAccount.owner) ? `owner ${mintAccount.owner}` : mint ? 'ok' : 'malformed mint')) return results;

  const flagship = expected.mode === 'flagship';
  const allowed = flagship ? { 18: 'MetadataPointer', 19: 'TokenMetadata' } as Record<number, string> : ALLOWED_EXTENSIONS;
  const hookExtension = mint!.extensions.find(extension => extension.type === TRANSFER_HOOK);
  const unknown = mint!.extensions.filter(extension => !allowed[extension.type]).map(extension => extension.type);
  report('mint extensions allowed', unknown.length === 0,
    unknown.length ? `unexpected extension types ${unknown.join(', ')}` : mint!.extensions.map(extension => allowed[extension.type]).join(', ') || 'none');
  if (flagship) {
    report('no transfer hook (two-way token)', !hookExtension, hookExtension ? 'TransferHook extension present' : 'none');
  } else if (report('transfer hook present', !!hookExtension && hookExtension.data.length === 64, hookExtension ? 'ok' : 'no TransferHook extension')) {
    const authority = hookExtension!.data.subarray(0, 32), hookProgram = hookExtension!.data.subarray(32, 64);
    report('hook authority revoked', isZero(authority), isZero(authority) ? 'none' : `still held by ${decodeAddress(authority)}`);
    const pointsAt = isZero(hookProgram) ? null : decodeAddress(hookProgram);
    report('hook points at Counterflow hook', pointsAt === expected.hook, pointsAt ? `${pointsAt}${pointsAt === expected.hook ? '' : `, expected ${expected.hook}`}` : 'hook program cleared');
  }
  report('freeze authority revoked', mint!.freezeAuthority === null, mint!.freezeAuthority ? `held by ${mint!.freezeAuthority}` : 'none');

  const issuing = mint!.mintAuthority !== null && mint!.mintAuthority === expected.issuingAuthority;
  report('mint authority revoked', mint!.mintAuthority === null || issuing,
    mint!.mintAuthority === null ? 'none' : issuing ? `PENDING: issuance key ${mint!.mintAuthority} must be revoked before launch` : `held by ${mint!.mintAuthority}`);
  if (expected.decimals !== undefined) report('decimals', mint!.decimals === expected.decimals, `${mint!.decimals}`);
  if (expected.totalSupply !== undefined && mint!.mintAuthority === null) {
    const want = expected.totalSupply * 10n ** BigInt(mint!.decimals);
    report('total supply', mint!.supply === want, `${mint!.supply}${mint!.supply === want ? '' : `, expected ${want}`}`);
  }

  if (expected.mode === 'flagship') return results;
  const mintSeed = getAddressEncoder().encode(expected.mint) as Uint8Array;
  for (const [check, seed] of [['hook account list', 'extra-account-metas'], ['hook mint policy', 'mint-policy']] as const) {
    const at = await pda(expected.hook, [utf8(seed), mintSeed]);
    const account = await fetchAccount(at);
    report(check, !!account && account.owner === expected.hook && account.data.length > 0,
      !account ? `${at} not found` : account.owner !== expected.hook ? `${at} owned by ${account.owner}` : at);
  }
  return results;
}

/** A pending issuance authority is reported as ok but blocks launch. */
export const readyToLaunch = (results: CheckResult[]) => results.every(result => result.ok && !result.detail.startsWith('PENDING'));
