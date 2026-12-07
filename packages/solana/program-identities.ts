/** Fixed local template identities (byte patterns 71 and 72, matching the Rust fixtures). */
export const FIXTURE_VAULT_PROGRAM_ID = '5oEzAP4izB65uRm2yDAEf9oALGwHpWkDfyKb8zBY3euC';
export const FIXTURE_HOOK_PROGRAM_ID = '5sAHJgXjaUPK3X1YQWV9x2ZvaS9VVaS3ENzFCNE8nzDu';

/**
 * A deployment names its program pair at build time, as the programs themselves do
 * (`COUNTERFLOW_VAULT_ID`, `COUNTERFLOW_HOOK_ID`): Vite injects `__COUNTERFLOW_PROGRAMS__`
 * for the web build, and Node reads the environment. Both must be set together.
 * Naming an identity authorizes nothing: execution still requires pinned code verification.
 */
declare const __COUNTERFLOW_PROGRAMS__: { vault?: string; hook?: string } | undefined;
const injected = typeof __COUNTERFLOW_PROGRAMS__ === 'undefined' ? undefined : __COUNTERFLOW_PROGRAMS__;
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
const vault = injected?.vault ?? env?.COUNTERFLOW_VAULT_ID;
const hook = injected?.hook ?? env?.COUNTERFLOW_HOOK_ID;
if (!vault !== !hook) throw new Error('Set both COUNTERFLOW_VAULT_ID and COUNTERFLOW_HOOK_ID, or neither.');

export const VAULT_PROGRAM_ID = vault || FIXTURE_VAULT_PROGRAM_ID;
export const HOOK_PROGRAM_ID = hook || FIXTURE_HOOK_PROGRAM_ID;
