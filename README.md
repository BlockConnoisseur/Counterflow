# Counterflow

**A Solana token launchpad with independent transaction authorization.**

Counterflow brings token creation, bonding-curve trading, protected custody, and fee distribution into one application. Its native market programs connect a token's launch and graduation lifecycle, while an independent ML-DSA-44 credential authorizes covered vault operations alongside the wallet signature.

[Website](https://counterflow.tech) · [Application documentation](https://counterflow.tech/docs) · [Issues](https://github.com/BlockConnoisseur/Counterflow/issues) · [Security reporting](https://github.com/BlockConnoisseur/Counterflow/security/advisories/new)

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Using Counterflow](#using-counterflow)
- [Market mechanics](#market-mechanics)
- [Authorization and custody](#authorization-and-custody)
- [Data and receipts](#data-and-receipts)
- [Development commands](#development-commands)
- [Building the Solana programs](#building-the-solana-programs)
- [Deployment](#deployment)
- [Contributing](#contributing)
- [Security reporting](#security-reporting)
- [License](#license)

## Features

- **Token launches:** fixed-supply Token-2022 mint creation, immutable launch configuration, creator attribution, and canonical market accounts.
- **Market lifecycle:** integer bonding-curve pricing, bounded trade quotes, and same-mint graduation into a constant-product AMM.
- **Protected vaults:** credential enrollment, canonical token-account setup, deposits, and independently authorized withdrawals.
- **Wallet connections:** Wallet Standard discovery and account lifecycle handling, plus a Turnkey signing adapter.
- **Creator and holder rewards:** separate fee accounting, creator claims, and time-weighted holder distributions verified against published Merkle roots.
- **Trading interface:** lifecycle discovery, watchlists, searchable pools, buy/sell review, candlestick and line charts, volume, moving averages, price-level tools, and a right-click chart menu. Native charts support 1s, 5s, 15s, 1m, 5m, 15m, 1h, and 1d candles, with price or market cap in the quote currency based on indexed token supply. External feeds expose their supported intervals.
- **Transaction evidence:** persistent receipts with distinct submission, confirmation, finalization, failure, and uncertain-outcome states.
- **Finalized indexing:** an append-only local archive, validated projections, market data, holdings, and reward proposals.

## Architecture

The blockchain is the authority for ownership and settlement. The browser prepares and reviews operations; programs enforce their conditions; the indexer produces queryable views of finalized activity.

```text
React application
  ├── Wallet Standard / Turnkey → conventional wallet signature
  ├── Independent credential   → intent authorization
  └── Native client           → verified RPC and receipt reconciliation
                                    │
                              Solana programs
                              ├── Vault and launch
                              ├── Transfer hook
                              ├── Authorization
                              └── Curve / AMM accounting
                                    │
                              Finalized indexer
                                    │
                              Read API → application
```

### Repository layout

| Path                                 | Responsibility                                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `apps/web`                           | React/Vite application, public configuration, and site assets                                      |
| `apps/web/src/content/handbook.json` | Structured content for the searchable `/docs` handbook                                             |
| `packages/solana`                    | Instruction codecs, account derivation, credentials, wallet adapters, RPC validation, and receipts |
| `packages/protocol`                  | Integer pricing, fee allocation, launch rules, and reward calculations                             |
| `packages/indexer`                   | Finalized ingestion, archive storage, projections, reward proposals, and HTTP API                  |
| `programs/vault`                     | Custody, funding, launches, markets, graduation, and reward settlement                             |
| `programs/transfer-hook`             | Token-2022 transfer enforcement                                                                    |
| `programs/authorization`             | Independent-signature authorization                                                                |
| `programs/bonding-curve`             | Shared Rust market mathematics and fee accounting                                                  |
| `programs/runtime-common`            | Shared program types and runtime helpers                                                           |
| `scripts/development`                | Program-build, runtime-test, indexing, and parity commands                                         |
| `tests`                              | Protocol, client, indexer, browser, and compiled-program tests                                     |
| `assets/brand`                       | Counterflow's application branding and color tokens                                                |

The frontend uses React, TypeScript, Vite, Lightweight Charts, Lucide, and Sonner. Solana programs are written in Rust. JavaScript and Rust dependencies are pinned through the committed lockfiles.

## Getting started

### Prerequisites

- Node.js **24.x** and npm.
- Git.
- Rust/Cargo and the Solana SBF tools when building or testing programs.
- A supported Chromium installation for the browser test runner.

### Install and run

```bash
git clone https://github.com/BlockConnoisseur/Counterflow.git
cd Counterflow
npm ci
npm run dev -- --host 127.0.0.1
```

Open `http://localhost:3000`. The development server uses a strict port, so stop any existing listener on port 3000 or select another port explicitly.

Start the native read API in a second terminal:

```bash
npm run index:native
```

The API binds to `127.0.0.1:8788`. Vite forwards `/api/native` requests to it. The indexer reads its source configuration from the native deployment manifest.

### Build and preview

```bash
npm run build
npx vite preview --host 127.0.0.1 --port 4173 --strictPort
```

The build performs TypeScript validation and writes the application to `dist/`. The handbook is bundled as structured content; its renderer does not execute raw HTML or load a Markdown parser in the browser.

## Configuration

Configuration files under `apps/web/public` are served to browsers. They contain public identifiers and feature configuration, never private keys or service credentials.

### Native deployment

[apps/web/public/native-deployment.json](apps/web/public/native-deployment.json) controls the native client and reward-market configuration. The checked-in file keeps execution disabled until an operator supplies a verified deployment.

A configured native client binds to:

- An explicit loopback RPC endpoint.
- The validator's genesis hash.
- Program identities and their expected deployment state.
- Supported transaction versions and the corresponding runtime evidence.
- The base/quote mints and market configuration used by the application.

Use the types and validation functions in [native-client.ts](packages/solana/native-client.ts) and [rewards-data.ts](apps/web/src/rewards-data.ts) as the configuration contract. Values must come from the deployed accounts and runtime, rather than from example addresses. The native transaction path deliberately enforces its local-network boundary.

The indexer additionally requires a verified archive anchor. Its configuration validator lives in [source.mjs](packages/indexer/source.mjs). To select a separate manifest, storage directory, or port:

```bash
npm run index:native -- --config /path/to/native-deployment.json --data /path/to/indexer-data --port 8788
```

Keep indexer storage outside the repository. Treat it as persistent service data and back it up independently of source control.

### Turnkey

[apps/web/public/turnkey-config.json](apps/web/public/turnkey-config.json) accepts a public organization ID and Auth Proxy configuration ID:

```json
{
  "version": 1,
  "enabled": false,
  "organizationId": "",
  "authProxyConfigId": ""
}
```

Create the application's organization and Auth Proxy configuration in Turnkey, configure the exact allowed origins, then supply their public IDs and enable the integration. Keep API credentials and recovery material out of this file.

Turnkey supplies the conventional Solana signature. It does not replace the independent vault credential. The signing adapter verifies the returned transaction against the approved transaction bytes before the native client broadcasts it.

### Browser tests

The browser runner accepts:

| Variable                     | Purpose                                              |
| ---------------------------- | ---------------------------------------------------- |
| `COUNTERFLOW_BROWSER_URL`    | Application URL; defaults to `http://localhost:3000` |
| `COUNTERFLOW_CHROMIUM`       | Absolute path to a Chromium executable               |
| `COUNTERFLOW_BROWSER_OUTPUT` | Directory for screenshots and test output            |

Set these variables in your shell. The application does not require an environment file for its frontend build.

## Using Counterflow

### Discover and inspect a market

Open **Discover** to browse New pairs, Final stretch, and Graduated markets. Search by symbol, mint, or market address. Select a token row to open its terminal; the watch control adds it to your watchlist without opening the chart.

The terminal combines token identity, market statistics, chart controls, activity, and an order ticket. Review the source and denomination of a displayed price before using it. External Meteora DLMM pools are available as indexed market views, separate from the native execution path.

### Create a token

Open **Launch**, enter the token's identity and metadata URI, and review its supply, authorities, fees, and account costs. The native launch instruction creates the mint and market together. Initial purchase and later trades are separate operations.

Interrupted launches retain their review identity. Reconcile any recorded signature before attempting another launch with the same intent.

### Enroll and fund a vault

1. Connect a wallet supported by the configured runtime.
2. Open **Vault** and create or unlock the independent credential.
3. Save its encrypted backup securely.
4. Complete enrollment and verify activation against the configured profile.
5. Create the canonical token accounts, review the amount and asset, and deposit funds.

Withdrawals bind the amount and destination to independent authorization. Keep the credential backup and its passphrase separate from the wallet's recovery material.

### Trade and inspect the receipt

Choose **Buy** or **Sell**, enter an amount, and review the output bound, fees, destination, and authorization mode. Wallet approval signs the transaction; the receipt tracks what happens afterward.

If submission has an uncertain outcome, reconcile its existing signature before trying again. An approval or preflight result is not a finalized balance change.

### Claim fees

Creator claims use the market's recorded creator identity. Holder claims verify the wallet's allocation against an immutable epoch root and enforce single-claim settlement. Claims credit the configured protected custody accounts.

## Market mechanics

The native launch path creates a fixed supply of one billion tokens with six decimals. Trading begins on the bonding curve and uses integer arithmetic for amounts, fees, and output limits.

At graduation, the native market transitions to its AMM while retaining the mint and transfer hook. Reserve accounting separates trading liquidity from fee liabilities.

The native trading fee is **1.5%**, allocated as follows:

| Recipient        | Share of trade amount |
| ---------------- | --------------------: |
| Creator          |                  0.3% |
| Eligible holders |                  0.6% |
| Protocol         |                  0.6% |

Holder distributions use recorded balances over an eligibility interval. The indexer produces unsigned proposals; publication and claims are distinct on-chain actions. Amounts already paid or reserved remain separately accounted for.

The Rust and TypeScript implementations are compared by the fee-parity runner. Changes to rounding, fee denomination, graduation, or reserve updates should preserve parity and conservation invariants.

## Authorization and custody

A protected action combines two different roles:

- The wallet signs the Solana transaction.
- The independent credential authorizes the exact covered intent.

Intent fields bind the deployment, owner, operation, accounts, amounts, nonce, expiry, and output/fee bounds. The transfer hook checks the corresponding admitted transfer context. Reusing an authorization for another destination or replaying a consumed intent is rejected.

Protection applies to operations enforced by these programs and their custody rules. Ordinary balances outside protected custody do not inherit those rules. Browser credential encryption protects stored material; it is not a substitute for an uncompromised signing environment.

Encrypted credential backups, wallet recovery phrases, RPC credentials, and deployment keys belong outside source control. No public manifest should contain them.

## Data and receipts

The indexer ingests finalized blocks from a pinned source and records their provenance. Its projections expose markets, trades, candles, holdings, and reward data through `/api/native/v1`.

Receipt storage preserves transaction signatures and status across reloads. The client distinguishes submission failures, submitted transactions, uncertain submissions, confirmation, finalization, expiry, and non-submission. It reconciles previously recorded outcomes before another conflicting operation proceeds.

Source freshness and commitment are separate from a displayed balance or chart. Application views retain this distinction when presenting indexed activity.

## Development commands

| Command                      | Purpose                                                              |
| ---------------------------- | -------------------------------------------------------------------- |
| `npm run dev`                | Start the Vite development server                                    |
| `npm run build`              | Typecheck and build the web application                              |
| `npm run preview`            | Serve the production build on port 3000                              |
| `npm test`                   | Run protocol and accounting tests                                    |
| `npm run test:wallet-client` | Run wallet lifecycle and native transaction tests                    |
| `npm run test:turnkey`       | Run Turnkey adapter tests                                            |
| `npm run test:native-client` | Run the full native client suite, including LiteSVM tests            |
| `npm run test:indexer`       | Test ingestion, projections, rewards, and API behavior               |
| `npm run test:fee-parity`    | Compare Rust and TypeScript financial calculations                   |
| `npm run test:browser`       | Run browser layout and accessibility checks against a running server |
| `npm run index:native`       | Start the finalized indexer and read API                             |

Focused credential and enrollment tests can also run directly:

```bash
node --test tests/native-client/credential-storage.test.mjs tests/native-client/credential-native-state.test.mjs
```

The full native client suite requires a platform supported by its LiteSVM native binding. Browser checks require an installed Chromium executable. Rust parity and compiled-program tests require their respective toolchains.

## Building the Solana programs

Install Rust/Cargo and `cargo-build-sbf`. The supplied runtime runner builds the vault and transfer-hook programs as SBPFv3, then executes the compiled artifacts with Mollusk:

```bash
bash scripts/development/test-native-runtime.sh
```

On Windows, the PowerShell runner accepts an installed compatible Solana platform-tools directory:

```powershell
pwsh -File scripts/development/test-native-runtime.ps1 -PlatformTools C:\path\to\platform-tools
```

Artifacts are written under `target/sbf-runtime` by default. The Unix runner accepts `COUNTERFLOW_SBF_DIR`; the Windows runner accepts `-OutputDirectory`.

These tests execute program instructions and CPIs against fixture accounts. Validator packet handling, wallet approval, and network settlement are separate integration concerns and should be tested against the selected deployment.

## Deployment

The frontend builds to a static Vite application. [vercel.json](vercel.json) configures the build, output directory, client-side routing, and the native API response for the static deployment.

The finalized indexer is a separate Node service with persistent storage. Configure its RPC source, storage, and application routing explicitly; do not expose the development loopback service as a public endpoint without an appropriate deployment boundary.

Turnkey allowed origins must match the deployed application's origins. Public configuration should contain only the identifiers required by the client. Store service credentials in the hosting platform's secret management system.

For another hosting provider, serve `dist/`, fall back to `index.html` for application routes, and route native API requests to the configured read service.

## Contributing

1. Fork the repository and create a focused branch.
2. Install dependencies with `npm ci`.
3. Make the change using the existing component, type, and formatting conventions.
4. Run the build and tests relevant to the change.
5. Open a pull request describing behavior, validation, and any configuration changes.

For protocol changes, include boundary and rejection cases as well as successful execution. Preserve integer accounting, replay protection, destination binding, fee conservation, and receipt reconciliation. For UI changes, check keyboard interaction and layouts at 375px, 768px, and 1440px.

Keep repository-level documentation in this README. The application's handbook is structured content in `apps/web/src/content/handbook.json`; edits should preserve topic IDs, navigation, and accessible rendering.

Do not commit private credentials, validator ledgers, generated binaries, local session material, or installed dependencies. Retain relevant third-party notices when modifying a dependency-derived component.

## Security reporting

Report vulnerabilities privately through [GitHub's security advisory form](https://github.com/BlockConnoisseur/Counterflow/security/advisories/new).

Include the affected component, reproduction steps, impact, and a minimal demonstration using disposable local accounts. Do not put private keys, recovery phrases, access tokens, or real user funds in a report. Avoid public issues for exploitable findings until maintainers have reviewed them.

For ordinary bugs and feature requests, use [GitHub Issues](https://github.com/BlockConnoisseur/Counterflow/issues).

## License

Original Counterflow code is available under the [MIT License](LICENSE). Third-party components retain their respective terms; see [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES), including the React Bits component's separate license. Counterflow's name and logo remain project identifiers; the software license does not grant trademark rights.
