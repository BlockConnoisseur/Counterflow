import { address, getAddressEncoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder, verifySignature } from '@solana/kit';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import type { SolanaSignTransactionInput } from '@solana/wallet-standard-features';
import { LOCAL_CHAIN, type SolanaChain, NATIVE_V1_SIZE_LIMIT, STANDARD_SIZE_LIMIT } from './native-transaction.ts';

export interface TurnkeySigningBackend {
  sign(address: string, unsignedHex: string): Promise<string>;
  approve(transaction: Uint8Array, owner: string): Promise<void>;
  logout(): Promise<void>;
}
const hex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((n, i) => n === b[i]);

/** Signing-only adapter. Broadcasting always belongs to the pinned local native client. */
export class TurnkeyWallet implements Wallet {
  readonly version = '1.0.0' as const;
  readonly name = 'Counterflow · Turnkey';
  readonly icon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAUCklEQVR4nH1aXYxkV3GuqlPndvfMzszO/nq9Xu/6NyYY7MX4HwfhEEGIHGPCXzAKikA4QkJEIg+Eh0h5SpSHPECUKFFCFAkEKCACwglrjNkFx8GQXTC2scHG9nrX6117d3b+e7rPOVV5qHPOvT220w89d273zK2fr6q+qjo4v+tCAFBQVQV7tT8VFAA7NxHQfkcAQLSPyp3yIeYXESIgIpIjInLkmMk5ZiZm7z175sY3Tc+x803D3jMTIBARAKWUJKUYQ4wpxRjHIYQQQ0wpSZIUo6SYkhCAApp8mIUr8mORDboXm65fRXpAtNsKHXUgq4tgqhGSc86xY+eYHTMRIRKhqw9QBVUEBRGTcuLxqoCIrAqQba/amr9cF3NruVZQULO9qppUCDCpO5Sb5SMtPstCEplWJrpzzu6ZvqoiKgCgKiqSkkhKKYQURURU7JaIiKpwBzItgOx5mj1jvlDQDnygCyFtUdWK3poeAJCQkAqyyJEj58g5IkJE54iKVvZ0ERNeU4qSYooxiaSU8WNqmAlJs9DlZ9FHteqSAdZ+Vr+yOWo2vbT4AhEsGtp3IjLYQFYqOwUAVUFFUkopxhhTDFHqK4lKUhFRUVUAZAPFaz8eS4TAq4Fk4sLsZwGAWGIKKeOoSp/9lP1HndATSaqgoiKmQba3Xaho+7JrEc4CKNRQyIifgD8UhEzGb7lXxJrIQnZF7UemFCICEhGSObG8wKwKCiklERVRSa3hRZKqgqrmr1niVO6a3xTRTQ5B7NzSKmX9m1fk0iIuFuxQm1ih4AVahwACppRqAJhpDfFazS52W0SkA16D0ARK9JWoUcSOhDV2swu0ppts4eqV9kWOWjVqUlUFRAVIIkTVIWBpRiXbG3KuAxWxamXiW6LkNj1DFzqT+abWtPKtivYqNU4EKpVcWa6r+NTRgwhUJaUKObXUmJJqzkOqBSvZ6ohWdiUnGWqhopvl1jaNdNJ6B/oTRaq9RKSqAiERkcvAcWwZ03IoItaaIoZ71ZQsyRtcwDKS2R0znFVVKwy4Kz1gKTm1CrdFuhvG3YDOsMeaZ7LQOa+TvRwhOceOHJNz5hDTWUQRFQklFypNMWnFeo6B/NBOfOqkAnZPNZfNFv6d6+oXVGw1KSFQsntr9SI6OefYG2/IRdfVpJ8taciRDHo1B9jjRAqIID8EsSqFXKvtBBeqwnUTDii2pKDcQ8I2zxCRQ0dFDeeYXVYgUwbHmfyYarlyQcG75HRusBERNXJRDWxYQlJUBAUgLoJurlITNu94AbsowmqSDHfMRnfEjhyzZ8fM7LDytsIgnCOLgSyYqBV/EbWUbxk/+yE/GxFAdALT/Fp1uAg9WQFg01sGgYWtSV7tzd77pnHsmBmN/rDLdieyXEZGHEodlSRSZC+mq/mn2I8oUxtUUJ2IgZqkqsFrvShwyn9Xa2tBTuH8zI7Ze+97vaZpfM87x+y5xrLFIRFNsIIJjiAqIpo6OnRisHIRBVQAIjZAFD8Y5LJVClZq7rQI10IesPVBMb/3vun3kUgRogokARKH2HjfazwgWqCqGsmHzMo6jEHznTb3G7ZyklYCMvvmwmR0ukOUO4BSaOWfvMCaO0syAXTkm14UiRsbO3fuuPTAvn1798zPzQHC6vrw5YXzZ84uDDdGvaYhonEIKYioSkxJUkpJU079HaJm7UyLBUJUV2qUGmNAhjYuC0CqvJsDu1SwCfkJMRPj9Y2Nyy87cOe7fue2m667aM8F01MDz0xIMaW19eHxUy8+dPSRHzx87PzSUq9pjGvm+pVq1rcSDJ3yq1mqWvdz7BRAbd21pxuiXXE3XdbiZ3JD7nUde68A7PkD773zA3/we7t3bEsxgYJzzjPneAVovPeenz91+ovfuPd7D/6o8V5FQoiSJKYYY1RR77PCVgqgVoPSfLRkt7RvmxR4jWTaaXknYteRc04Ap7dMf/ITf3zbrTfEcRz0etvm5xrmEGKM0Tk3PTVoGj8eh5W1dc/smb9x6IF/+dLXUkpExMy9pun3PCK+9PK5lbX1Qa8nKsZ4RBWRAABEgHJjR0Ql8pCriK8pN0zohq0TEBFFwTf8sY/dfeVVl7945uzeC3YNx6P/uv/ITx994tTpM8ONMTNv37b1ikv233L9wTe87goAEJUPvftdw/Xhv3/rO1vnZpxz/X5vZnr61hsO3nTdtV//9n1f/sa93rMkMdzn57IRKmcKOOeyENkDVT6siUs7KuSfCkBIUJmlczGmu953x8233MBEu3duf/hHx77z3SOnTp9BRN80zIyIRtG897e8+dp33H7bL3/97LFHHn/p5XPDjVEIIaaEiOeXlt/wuiu//oXPbYzGf/gnf3bqzBnPbPixZ5PLNSQXEpepChu0C1Xt1Ng2JbWO6HJ9IjcejS+/6vJ9lx44v7S8ZTD4/Oe/cPSnPx9MDaYGA0JUKxCInhB7jYoeeegnhx/6saTkmD0zOweI/X5vuLGxc/u2T338jxDh6WePnzu/6JlzpIGapczqVsiZ2QztnONq+M3wQQDAnANeHWHK7A5cfunq2rrE9NUvfu25505s3TqnADEEoxWqgIQiAJgQcDDo1VxgUx1EXFxa2btn12c/dc/N1x9cXRv+3Re+tD4cTg8GokKEAFl6yvXdm/2J0Eh1Gat02VAH7VjzV8FSbWBSSnPzW13TrK8Pj9z3/WefeW5mdi7GZO52UBpGFc2dJaSYLF0YsdgYj1X17W+95aMfes8l+y9aXln7q8/908PHfj43OyNJAACpoMYoIBF7tiFAaaq0VGLsUp1SOuoEoXqlFAFAVIXe1JSIPP6zx5556tmp6akUAzmmqiMAABiKRDTGCKpI5ByGcRimjSsuO/CeO95x85uvmZmefu7Ei3/7D//6v488Njc7m5IYvyoMnDMFNBJORolVFVWVK8NpZX0FZrDtICFzOFVE8E2zeH7x6Sef8p5FJH8to5WMP8cYx6OxZUwiDOPxhsjevXtuf+stN19/cPv8nCr84EdH//HfvvrSy2fnZmfs/yBCnqI6xz6P7nJu0dz1Sx6rbKoALVZql0YdKlqbekRA59xLp86MN0a+1wAiOSZH3DS9fo+Z43i8trISxgGJnHNhHERl9+6dN974pusOvmF+6xx7Xlhc+s/7Dh964EFmntkyHWNyjpDIeofaOVjLD6pJkoFSc+useSqhqibb5vlJ1aud65hKoAiS0uryimOj+I49T8/M9AeD0cZw8ey58Whk0RZDiCHu3LXjmoNXv/7qq2ZntgBRiPHYzx6799D3T790dtDvIVJKkptQR4aZMvFFK8TG+VJKtVcwCFWxOmyhE82IUOpJLuDWEyHRaDSKMXLTsPdTMzOzc7MxjM+dOb22skpI6JzEkAC379x+5euuuOyKS7dsmR6NYxJdWFj85jcPPfLoL/r9/u5dO5aWVxAA89w390bOEUKmEEb08lwoz73yNU8wucrmVDs3TW6EPEHIbwQUx0EBpma27LloL6icPnnq/NlzKuKYRQUTzG3bevEl+y/cd2F/0F9dWyfn+k3z3w8+fOzoz4cbo+npqf6gPz2zZWl5pR23ECGiUVIQybBXLcOilJJUZVISbsMVoatHYX8WUZ3BAyIoOEcxpXNnF6694U0X7Nn561/++vjTz8YYmRnIqcKW2dkdF+zatmN7r9+srKyK6uzMzPFnn//Fo08sLJzvDwbT01Mhxl1bZwdTg1wTjOgAIqCIQNBU4laSqKqtPGw0bd2niPImGqqtmdveEWoBBgAA9ry6tt5rmve/9w70/N1DD5w7u9A0npkBodfrTc/Nbpmdcd6vrKymNJiZ3bK0sPjYsUdfOvOyYzc1NQWIIsLMF+/ft3h+UVXsQdaDpRQBIGm7hrDZaF4OiIBC6RyEN+f59iK/tTFMiIjMfPbc+euvu+aej3740P1HvvXtQ8yu3++pKjnX9HrNoE9Eo+EGAA6mBhvDjdMnTy2cXQCApvHknKoyuxjj/gP7du3ecerki6XbAgWRqKqaQ03N1pANrxn6xnyMb/MEerrSU+21oO66mHlhcekjd7/3wx+467N/+Tc/Ofqz+a1zxtSd9957ci7F5Bz7xkmMZ0+fWVtZTSKePTmy/+6YRXRu69wbD16tCisrK9YiZ/acOzKxvjNnfMl5R6tOZWbOJnHbAWfMY60GuX0gco6Wllc+/cmP3f3+d9/1oY8/f+KFnTu2hxAx0yyOKTFSv+eJcGN9uDEcGm9j3ygokiOHzF5Up6anbvutm+bn5088f3JpabnX61lSlzKU6Fo6pVQ00zqjyOqBsrVn2CHehcRAGQACIDpHy6trd/3+Oz7zp5+444MffeHU6R3bt41DAMSU0vpwg5zbf/FFSri6PqSEkpJvGuNbeSDBDhBDTDt3bL/99rdMz0ynJE//6pkUU3SxGrujg6iUSVFK1tyXuXRRBhR37L24Thy6LgDMA6usDqIoHL73yydfOP32O+/eNj8HgOxcr9fMzc5c88bX33rTm9/2lhtPvHjm8//8xSeeegZVnXMFe6AAojA16F/9m1def/1BBVXExx998nv3H+n1+2WKmIurVAUUwHCvkmdE5bMKIkYjnDVoc7cGZVwIaNN9JBB58lfP3Hrjm/780594/IlfqUJMkkRWVlffc8c777rjXadOnTz4+t/4+7/+i8P/85MfPnz0+IkXVocbItprmm3zc5dcvPeqKy+d37Z1YWmZnDv+/AtHDj+IRDHGMmZJtrozfWxDCdnWucOEOsar86ud+w4U5IDVcQVFACJXihih9b6q3vO1b7x66+zMy+cWzp47v7i8PBqFmCIifuZT93z4fXeura2FEAeDfkzp3PnF88sr4xCJsNdrAPH80srS6ip7/4snn/rKV/5juD5kdnn4k02uYIPRMpSAOqmr6DHjl0kW7rz4kknkVL6TS0vdCNmYfzgaiYhnZmb23pa8ojDc2Ljrd99+z0c+eNGe3evD4XA0sg1diHE0Ho9CHIWgAOcWl+7/3g/v++7hGBOzM+7Zgj67QvJKpSO6fQRltVH21oi79l/akbvTrucVRZnaIiKSTWdLjcsfAQA5YudW1tZ3bpt/52/f9rZbbrj4ogt7jU8iIaZRGK+srZ88dfrHRx954PBDzx0/YexNJJkR6wio6FBnosUnkEdFbQRX1Ow+cFmniJWgLczEaGb1g3Muf0RYNgBYdr3Izo1DWF/f6Pebvbt37r1g18yWaQVYWl49+cKp48+fXFxc9sxN441RooluxFfyQKsCqnsJ1QVVnxIEeMGByytsoODIBp3WE2FZoxMiFX5rIy2yRENULaCqjijGtD5cH22MQogxBhBFAOeIEPPoNo+rclHC1t5Z0Lwcg00K5DjuzD+Vy6gQAYCoZKG8ZHFIaLMALOa3jG4bLlMhD55Ay4IxAmiv12PnUoz5fEmMtngvdpRSlapkrcGziOVOsX5Wo7U9oiowtjPaeooEnZ1iKMMM9p6IiPOZDMfOsS9e6RBgkRSTSkoqkkSSxBBTjCklW3vZIFrbAH0lZioLgpr2i8k70KkGU+A85aw5pwy+kNAxs+2CPLvSoZZeKS+STAEATSGqZCareVGdzzjYFDeP0VWgZPFSqoovsk7YSZcysXXPv5RZD4CqcjddIuQ9Rd6IMrNnR1TPJzlmotywE+XCYRVUiFRDZbntAYGUNBXpa5LJKUeyUO0WzyYmdfMErTIV+LUQAAKoLT0zcLL1bSHHziR2lFddtiyyvV1WAAAAY4xQcrnYuD8msSqQeRjkvbWqilgrAlpMn21a90wFLFom60WPzrCwVY43ZcY8u8v2zhIze/MG5y0dlV4bbAKVMWMnk2LRoe5aytoCauyKVj7ZlaYVXVvgawujjg7lC1y3izZYsK0oW6X1Vms9e8fs2XNJO0hEKhpTMmikEPPJtvyWN9Wt4TNVLpq00kkbnJMqTAhdftV8uKpNRUwlHB17sgFe8YAvCnhvG1ImS+aIoBAhqkiKKYYQQkghZxsph2Q0dXTItKwEQA5QrYhpk0wVvXoBFCY07L6Uy07X0GLjHe+7CuRWixBymi3nwUREYgwpphRTjCHF2AkAm97UfVF5fBcmHU4G3Xit5KcjKJTslG8URzDlGRjX98aWQU2T8d9477h2+QbflFJKKcQYQwzBTkamFKPpIHV8oKIqoIo5I6rxe2hBniNYJ/SYhNBk+q9QsmjgjvTOOeebxjeevbcpg+V7BbU0a+OMJBLLabbxaNQq0MInZ9HMD2oUSy3AE0CYAPz/L30NY8wVg9lzHv+y9eXeN03Fjw0lkdARKQAixCQpRjuDGkMIIcaQUgwxhBRjStkDJetLlbuU3EkIa96l6mbbF8qw6Q9a/GREMFoC4pxnvM9U3yhQ7nMITYSUJIZkBGE8DmE8TjHGEGIMMcYUDVn5vECeikhlNADaZvJSndoo7lK0ST9MqFyX2rmQ5dVTqa/MmWfaAIeIVAFERSVFiTGMxyGEEEYhhhDG42z4HLjRbA+ZcdZ1u5QDVq0uxZbdA3kdoRXymYaiZZG67dztwjKjMzVcrgLO1XPAgKqSVFOMMUkMMYYYxiGEcRiHaKEgqR6R1Dx2VVOjHBmDSbrWKa4tXjp61Uhox3WQ4d8Bj2nDAJ1TMkjWW2GZFFc2ZkvfEGIYjcdhnEJMSXK5TTZ2Fam4l26Oz5m0ZvPyyWTe6dzo1jWYnNl2f9jiguvxAUAbcKORUwCIKapIsDQfwjiEMBpbAFi5FcnWr0kzC6xSOWb7Y4ICvCr0873WRTliOlPa4oiqFdsRmLK/qAAkQFCzsZ0ALjEa8wHmbqmy7G5OaLlkpyPRavd80S3AADp54KoDLKxRn5NnZ2iLoID4f9SEIuTvASTYAAAAAElFTkSuQmCC' as const;
  private chain: SolanaChain;
  get chains(): readonly SolanaChain[] { return [this.chain]; }
  private current: readonly WalletAccount[] = [];
  private revision = 0;
  private pending = false;
  private listeners = new Set<(change: { accounts: readonly WalletAccount[] }) => void>();
  private backend: TurnkeySigningBackend;
  constructor(backend: TurnkeySigningBackend, chain: SolanaChain = LOCAL_CHAIN) {
    if (!chain.startsWith('solana:')) throw new Error('Invalid Solana chain.');
    this.backend = backend; this.chain = chain;
  }
  get accounts() { return this.current; }
  /** Follows the deployment's genesis-derived chain. A change re-issues accounts, which invalidates pending approvals. */
  setChain(chain: SolanaChain) {
    if (!chain.startsWith('solana:')) throw new Error('Invalid Solana chain.');
    if (chain === this.chain) return;
    this.chain = chain;
    this.current = this.current.map(account => ({ ...account, chains: this.chains }));
    this.revision++;
    for (const listener of this.listeners) listener({ accounts: this.current });
  }
  setAccounts(accounts: readonly { address: string; label?: string }[]) {
    const unique = new Set<string>();
    const next = accounts.map(item => {
      if (unique.has(item.address)) throw new Error('Turnkey returned a duplicate Solana account.');
      unique.add(item.address);
      return { address: item.address, publicKey: Uint8Array.from(getAddressEncoder().encode(address(item.address))),
        chains: this.chains, features: ['solana:signTransaction'] as const, label: item.label };
    });
    if (next.length === this.current.length && next.every((item, i) => item.address === this.current[i].address && item.label === this.current[i].label)) return;
    this.current = next; this.revision++;
    for (const listener of this.listeners) listener({ accounts: this.current });
  }
  readonly features = {
    'standard:connect': { version: '1.0.0', connect: async () => {
      if (!this.accounts.length) throw new Error('Sign in to Turnkey and select a Solana wallet first.');
      return { accounts: this.accounts };
    } },
    'standard:disconnect': { version: '1.0.0', disconnect: async () => {
      this.setAccounts([]); await this.backend.logout();
    } },
    'standard:events': { version: '1.0.0', on: (event: string, listener: (change: { accounts: readonly WalletAccount[] }) => void) => {
      if (event !== 'change') throw new Error('Unsupported wallet event.');
      this.listeners.add(listener); return () => { this.listeners.delete(listener); };
    } },
    'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0, 1] as const,
      signTransaction: async (...inputs: SolanaSignTransactionInput[]) => {
        if (this.pending || inputs.length !== 1) throw new Error('Review one Turnkey transaction at a time.');
        this.pending = true;
        try {
          const input = inputs[0], revision = this.revision;
          const assertCurrent = () => {
            if (revision !== this.revision || !this.accounts.includes(input.account)) throw new Error('Turnkey session or account changed. Review the transaction again.');
          };
          assertCurrent();
          if (input.chain !== this.chain) throw new Error('This integration only signs for its configured cluster.');
          const original = Uint8Array.from(input.transaction), decoder = getTransactionDecoder(), encoder = getTransactionEncoder();
          const transaction = decoder.decode(original), message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
          if (original.length > (message.version === 1 ? NATIVE_V1_SIZE_LIMIT : STANDARD_SIZE_LIMIT) ||
            !same(original, encoder.encode(transaction)) || message.staticAccounts[0] !== input.account.address ||
            Object.keys(transaction.signatures).length !== 1 || transaction.signatures[address(input.account.address)] !== null) {
            throw new Error('Turnkey requires an unsigned transaction with the selected account as its only signer.');
          }
          await this.backend.approve(original, input.account.address); assertCurrent();
          const result = await this.backend.sign(input.account.address, hex(original)); assertCurrent();
          if (!/^(?:[a-f\d]{2})+$/i.test(result) || result.length !== original.length * 2) throw new Error('Turnkey returned an invalid signed transaction.');
          const signedTransaction = Uint8Array.from(result.match(/../g)!, pair => parseInt(pair, 16));
          const signed = decoder.decode(signedTransaction), signature = signed.signatures[address(input.account.address)];
          if (!same(signed.messageBytes, transaction.messageBytes) || !same(encoder.encode(signed), signedTransaction) || !signature) throw new Error('Turnkey changed the reviewed transaction.');
          const key = await crypto.subtle.importKey('raw', Uint8Array.from(input.account.publicKey), 'Ed25519', true, ['verify']);
          if (!await verifySignature(key, signature, transaction.messageBytes)) throw new Error('Turnkey returned an invalid signature.');
          assertCurrent();
          return [{ signedTransaction }];
        } finally { this.pending = false; }
      } },
  } as const;
}
