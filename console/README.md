# DAO Console + Backend

Browser console and read-only indexing backend for the Arizona Forestation DAO
on Arbitrum One (chain 42161). Built to fix the issues found in the on-chain
review of the deployed contract.

## Run

```shell
npm install          # once, at the repo root
npm run console      # backend + console on http://127.0.0.1:8787
```

Open http://127.0.0.1:8787, connect MetaMask (Arbitrum One), and use the panels.
The backend never holds keys and never signs: every write is sent from your
wallet in the browser.

Offline regression tests (no RPC needed):

```shell
npm run console:test
```

After any `forge build`, regenerate the canonical ABI served to the console:

```shell
npm run abi:export
```

## What was fixed (review findings → resolution)

| Review finding | Fix |
| --- | --- |
| `createProposal` selector `0xf6d47661` missing from the recovered ABI; console cannot call it | The console loads the **full compiler-generated ABI** (`console/abi/ArizonaForestationDAO.json`, exported from the forge artifact). `console/lib/selectors.js` asserts `0xf6d47661` is present at startup and fails fast otherwise. A **raw-calldata entry** (Raw calldata call panel + "Send as raw calldata" mode on the create form) can send `0xf6d47661` even without any ABI. |
| Calldata shape: bytes/string head at `0x04`, words at `0x24/0x44/0x64/0x84` | `console/lib/calldata.js` encodes via the ABI and decodes the raw layout directly; the UI shows the word table. Regression-tested in `console/test/console.test.js`. |
| `ProposalCreated` event `0x963980e3` missing from the ABI (topic decoding only) | Event is in the canonical ABI; the backend decodes it by topic into named args (`console/lib/decoder.js`) and the event feed displays it. |
| `executeProposal` / `timeoutProposal` named but status not updated in the backend | `console/lib/store.js` updates proposal status on `ProposalExecuted` → **Executed**, `ProposalTimedOut` → **TimedOut**, milestones → **Completed**, and a reconciler polls the on-chain `proposals(id)` flags so status heals even if a log is missed. |
| Join is open/free but grants no LP weight; proposing needs ≥ 50 | Documented in the Membership panel and below; the console exposes the claim and admin-grant paths and shows your live LP weight with the ≥ 50 gate. |
| Wrong/missing addresses | Contract constants, tests, deploy script and docs now bind OBS `0x57f77AeD5605Be539C055A56fB267D38d794Ec4A` and PqcWots verifier `0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588`. The backend's `/api/state` `bindings` check compares the **deployed** bytecode constants against these and raises a redeploy warning on mismatch. |

## LP weight flow (important)

1. `joinDAO()` — open and free, registers membership only. **Grants no LP weight.**
2. `issueMonthlyLp()` — selector `0x883587d3`, permissionless "claim": issues
   100 LP to every member for the current 30-day month. Anyone can call it.
3. `setMonthlyLpBalance(account, monthId, amount)` — selector `0x5aec71e3`,
   admin-only manual grant (`0xaF570ce3b32D765b1236635B0f541a7487A1fB8e`).
4. `createProposal(...)` — selector `0xf6d47661`, requires **≥ 50 LP** in the
   current month. LP expires at the month boundary; proposals snapshot the
   voting month at creation.

## Deployment

The DAO is live on Arbitrum One at
`0x2A9798212be072aC450e548D8520433DEF78aC80` (2026-12-22), bound to OBS
`0x57f77AeD5605Be539C055A56fB267D38d794Ec4A` and the PqcWots verifier
`0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588` (verified on-chain). It reuses the
already-deployed, stateless PQC libraries (`Sponge` `0x52b0…bf17`, `Sponge4`
`0xA04b…de89`, `MLDSA65` `0x016b…c391`, `Ed25519` `0xb59d…C5Bb`) to save gas.

The previous deployment `0x705e…01df` binds the old OBS token constant and is
superseded. To redeploy with library reuse:

```shell
forge build
SPONGE_ADDRESS=0x52b02A2098388e736F16fa8dF81bD39F2118bf17 \
SPONGE4_ADDRESS=0xA04bF1C68B69a5840BCeb7F7C9A636fe1CA0de89 \
MLDSA65_ADDRESS=0x016bb527355c200D67a33D9e7e20F0363146c391 \
ED25519_ADDRESS=0xb59d6323295a73598634bbcCFdC4c1912C17C5Bb \
node deploy.js
```

(Omitting the env vars deploys all 5 contracts instead.) Then set
`ARIZONA_DAO_ADDRESS` (or the DAO field in the UI) to the new address.

## Configuration (env)

| Variable | Default | Purpose |
| --- | --- | --- |
| `ARIZONA_RPC_URL` | `https://arb1.arbitrum.io/rpc` | Read-only Arbitrum RPC |
| `ARIZONA_DAO_ADDRESS` | last deployment `0x705e…01df` | DAO to index/call |
| `ARIZONA_DEPLOY_BLOCK` | auto-discovered | Skip deployment-block discovery |
| `ARIZONA_CONSOLE_HOST` / `ARIZONA_CONSOLE_PORT` | `127.0.0.1` / `8787` | Bind address |
| `ARIZONA_POLL_MS` / `ARIZONA_RECONCILE_MS` | `15000` / `30000` | Index / reconcile cadence |
| `ARIZONA_LOG_CHUNK` | `5000` | `eth_getLogs` block chunk (auto-shrinks on RPC range errors) |
| `ARIZONA_DATA_DIR` | `console/data/` | Persisted indexer state (gitignored) |

Public RPCs prune historical state. If the deployment predates the available
window, the indexer starts at the oldest reachable block and records skipped
ranges; the reconciler still reads **every** proposal's authoritative on-chain
state, so statuses are always correct.

## HTTP API

- `GET /api/config` — chain, addresses, full selector/topic maps
- `GET /api/abi` — the full canonical ABI (92 entries)
- `GET /api/state` — indexer health, last indexed block, **bindings check**
- `GET /api/proposals` / `GET /api/proposals/:id` — proposals with live status
- `GET /api/events?limit=N` — decoded event feed (incl. `ProposalCreated`)
- `GET /api/members` — indexed members
- `POST /api/call` `{to?, data}` — read-only `eth_call` proxy
- `POST /api/encode/create-proposal` `{description, requestedFunds, recipient, pqcProofHash, isEcoAndBambooMandate}` → `{calldata, layout, decoded}`
- `POST /api/decode/calldata` `{calldata}` → selector lookup + decoded args
- `POST /api/refresh` — force an immediate index + reconcile pass

## Proposal statuses

`Active` (voting open, 3 days) → `VotingEnded` (awaiting execute/timeout) →
`Executed` (milestones may follow, 3 tranches × 60 days) → `Completed`, or
`TimedOut` (abandoned). Status is event-driven and reconciled against chain
state; execute-after-timeout is allowed by the contract and resolved by block
order.
