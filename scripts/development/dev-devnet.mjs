// Starts the site against the reviewed devnet deployment (read API on 127.0.0.1:8788 runs separately).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
const programs = JSON.parse(readFileSync('deploy/devnet/programs.json', 'utf8'));
const env = { ...process.env, COUNTERFLOW_VAULT_ID: programs.vaultProgram, COUNTERFLOW_HOOK_ID: programs.hookProgram, COUNTERFLOW_SITE_DEPLOYMENT: 'deploy/devnet/site-deployment.json' };
spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '3000', '--strictPort'], { env, stdio: 'inherit' }).on('exit', code => process.exit(code ?? 0));
