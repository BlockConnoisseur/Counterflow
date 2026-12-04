import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { graduate, initialCurve, minimumOutput, SCALE, swap } from './curve.ts';

type Bytes = Uint8Array<ArrayBuffer>;
export type Mode = 'Standard' | 'Protected' | 'Session';
type Action = 'buy' | 'sell' | 'deposit' | 'withdraw' | 'graduate';
type Balances = { quote: bigint; base: bigint };
export const LAB_MARKET = 'counterflow-local-native';

export interface Intent {
  deployment: string;
  owner: string;
  market: string;
  mode: Mode;
  action: Action;
  source: string;
  destination: string;
  nonce: number;
  expiry: number;
  amount: bigint;
  minOutput: bigint;
  maxFee: bigint;
}

export interface Receipt {
  id: string;
  time: number;
  market: string;
  owner: string;
  action: Action;
  mode: Mode;
  source: string;
  destination: string;
  input: bigint;
  output: bigint;
  fee: bigint;
  nonce: number;
  proofBytes: number;
  phase: ReturnType<typeof initialCurve>['phase'];
}

interface SessionBounds {
  expires: number;
  remaining: bigint;
  perTrade: bigint;
}

const encode = (fields: unknown[]) => new TextEncoder().encode(JSON.stringify(fields));
const hex = (bytes: Uint8Array) => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
const walletBytes = (key: CryptoKey) => crypto.subtle.exportKey('raw', key).then(b => new Uint8Array(b));
const sign = async (key: CryptoKey, bytes: Bytes) => new Uint8Array(await crypto.subtle.sign('Ed25519', key, bytes));
const verify = (key: CryptoKey, bytes: Bytes, signature: Bytes) => crypto.subtle.verify('Ed25519', key, signature, bytes);

export function intentBytes(intent: Intent): Bytes {
  return encode(['counterflow-lab.intent', 1, intent.deployment, intent.owner, intent.market, intent.mode,
    intent.action, intent.source, intent.destination, intent.nonce, intent.expiry,
    intent.amount.toString(), intent.minOutput.toString(), intent.maxFee.toString()]);
}

/** Ephemeral model. No asset, wallet credential or authority exists on-chain for this environment. */
export async function createLab() {
  const deployment = crypto.randomUUID?.() ?? hex(crypto.getRandomValues(new Uint8Array(16)));
  const wallet = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const owner = hex(await walletBytes(wallet.publicKey));
  const standard = 'sample-wallet';
  const protectedAccount = 'sample-vault';
  const balances: Record<string, Balances> = {
    [standard]: { quote: 25_000n * SCALE, base: 0n },
    [protectedAccount]: { quote: 0n, base: 0n },
  };
  let curve = initialCurve();
  let nonce = 0;
  let pqPublic: Bytes | undefined;
  let sessionKey: CryptoKeyPair | undefined;
  let session: SessionBounds | undefined;
  const history: Receipt[] = [];

  async function enroll() {
    if (pqPublic) throw new Error('The sample credential is already registered.');
    const credential = ml_dsa44.keygen();
    const enrollment = encode(['counterflow-lab.enroll', 1, deployment, owner, hex(credential.publicKey)]);
    try {
      const proof = ml_dsa44.sign(enrollment, credential.secretKey);
      const ownerSignature = await sign(wallet.privateKey, enrollment);
      if (!await verify(wallet.publicKey, enrollment, ownerSignature) || !ml_dsa44.verify(proof, enrollment, credential.publicKey)) {
        throw new Error('The sample enrollment could not be verified.');
      }
      if (pqPublic) throw new Error('The sample credential is already registered.');
      pqPublic = Uint8Array.from(credential.publicKey);
      return credential.secretKey;
    } catch (error) {
      credential.secretKey.fill(0);
      throw error;
    }
  }

  async function openSession(secret: Bytes, limit: bigint, perTrade: bigint) {
    if (!pqPublic || limit <= 0n || perTrade <= 0n || perTrade > limit || limit > 1_000n * SCALE) {
      throw new Error('Use a registered credential and limits up to 1,000 sample USDC.');
    }
    const keys = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
    const expires = Date.now() + 5 * 60_000;
    const message = encode(['counterflow-lab.session', 1, deployment, owner, LAB_MARKET, nonce,
      hex(await walletBytes(keys.publicKey)), limit.toString(), perTrade.toString(), expires, protectedAccount]);
    const approval = await sign(wallet.privateKey, message);
    const independent = ml_dsa44.sign(message, secret);
    if (!await verify(wallet.publicKey, message, approval) || !ml_dsa44.verify(independent, message, pqPublic)) {
      throw new Error('Both credentials must authorize the sample session.');
    }
    session = { expires, remaining: limit, perTrade };
    sessionKey = keys;
  }

  function preview(action: Action, amount: bigint, mode: Mode, slippageBps = 50): Intent {
    const trade = action === 'buy' || action === 'sell' ? swap(curve, action, amount) : null;
    return {
      deployment, owner, market: LAB_MARKET, action, mode,
      source: action === 'deposit' || mode === 'Standard' ? standard : protectedAccount,
      destination: action === 'withdraw' || mode === 'Standard' && action !== 'deposit' ? standard : protectedAccount,
      nonce, expiry: Date.now() + 30_000, amount,
      minOutput: trade ? minimumOutput(trade.output, slippageBps) : amount,
      maxFee: trade?.fee ?? 0n,
    };
  }

  async function authorize(intent: Intent, secret?: Bytes) {
    const bytes = intentBytes(intent);
    const signer = intent.mode === 'Session' ? sessionKey?.privateKey : wallet.privateKey;
    if (!signer) throw new Error('Start a sample session in the Vault first.');
    const signature = await sign(signer, bytes);
    const proof = secret ? ml_dsa44.sign(bytes, secret) : undefined;
    return { signature, proof };
  }

  async function execute(intent: Intent, signature: Bytes, proof?: Bytes): Promise<Receipt> {
    if (!['Standard', 'Protected', 'Session'].includes(intent.mode) ||
        !['buy', 'sell', 'deposit', 'withdraw', 'graduate'].includes(intent.action) ||
        !Number.isSafeInteger(intent.nonce) || !Number.isSafeInteger(intent.expiry) ||
        typeof intent.amount !== 'bigint' || typeof intent.minOutput !== 'bigint' || typeof intent.maxFee !== 'bigint' ||
        intent.amount < 0n || intent.minOutput < 0n || intent.maxFee < 0n) {
      throw new Error('The sample intent contains unsupported policy fields.');
    }
    const expectedSession = session;
    const signer = intent.mode === 'Session' ? sessionKey?.publicKey : wallet.publicKey;
    const bytes = intentBytes(intent);
    if (!signer || !await verify(signer, bytes, signature)) throw new Error('The signer or signed trade terms did not match.');
    if (intent.mode === 'Protected' && (!pqPublic || !proof || !ml_dsa44.verify(proof, bytes, pqPublic))) {
      throw new Error('Independent ML-DSA authorization is required.');
    }
    if (intent.deployment !== deployment || intent.owner !== owner || intent.market !== LAB_MARKET) {
      throw new Error('The intent belongs to another deployment, owner or market.');
    }
    const expectedSource = intent.action === 'deposit' || intent.mode === 'Standard' ? standard : protectedAccount;
    const expectedDestination = intent.action === 'withdraw' || intent.mode === 'Standard' && intent.action !== 'deposit' ? standard : protectedAccount;
    if (intent.source !== expectedSource || intent.destination !== expectedDestination ||
        intent.nonce !== nonce || intent.expiry <= Date.now() || intent.amount <= 0n && intent.action !== 'graduate') {
      throw new Error('The intent expired, was consumed, or names an invalid account.');
    }

    const trade = intent.action === 'buy' || intent.action === 'sell' ? swap(curve, intent.action, intent.amount) : null;
    if (intent.mode === 'Session') {
      if (!expectedSession || expectedSession !== session || Date.now() >= expectedSession.expires ||
          intent.action !== 'buy' || !trade || trade.input > expectedSession.perTrade || trade.input > expectedSession.remaining) {
        throw new Error('The session permits only capped buys into the sample vault.');
      }
    }

    const source = balances[expectedSource];
    const destination = balances[expectedDestination];
    let input = intent.amount;
    let output = intent.amount;
    let fee = 0n;
    if (trade) {
      if (trade.output < intent.minOutput || trade.fee > intent.maxFee) throw new Error('The market moved outside your signed limits.');
      const debit = intent.action === 'buy' ? 'quote' : 'base';
      const credit = debit === 'quote' ? 'base' : 'quote';
      if (source[debit] < trade.input) throw new Error('Insufficient sample balance.');
      source[debit] -= trade.input;
      destination[credit] += trade.output;
      curve = trade.next;
      ({ input, output, fee } = trade);
      if (intent.mode === 'Session' && expectedSession) expectedSession.remaining -= input;
    } else if (intent.action === 'graduate') {
      if (intent.mode !== 'Standard' || intent.amount !== 0n) throw new Error('Invalid sample graduation request.');
      curve = graduate(curve);
    } else {
      if (intent.action === 'withdraw' && intent.mode !== 'Protected') throw new Error('Withdrawals require full protected authorization.');
      if (intent.action === 'deposit' && intent.mode !== 'Protected') throw new Error('Enroll and authorize the sample vault first.');
      if (source.quote < input) throw new Error('Insufficient sample balance.');
      source.quote -= input;
      destination.quote += output;
    }
    const receipt: Receipt = {
      id: deployment.slice(0, 8) + '-' + nonce.toString().padStart(4, '0'), time: Date.now(),
      market: LAB_MARKET, owner, action: intent.action, mode: intent.mode, source: intent.source,
      destination: intent.destination, input, output, fee, nonce: nonce++, proofBytes: proof?.length ?? 0, phase: curve.phase,
    };
    history.unshift(receipt);
    return { ...receipt };
  }

  return {
    owner, enroll, openSession, preview, authorize, execute,
    revokeSession() { session = undefined; sessionKey = undefined; },
    snapshot() {
      return { curve: { ...curve }, standard: { ...balances[standard] }, protected: { ...balances[protectedAccount] },
        enrolled: Boolean(pqPublic), session: session && { ...session }, history: history.map(receipt => ({ ...receipt })) };
    },
  };
}

export type Lab = Awaited<ReturnType<typeof createLab>>;
