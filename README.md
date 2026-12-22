# Arizona Forestation DAO

On-chain DAO for the Arizona forestation and off-grid ecosystem project, deployed on **Arbitrum One (chain 42161)**.

## Contract

`contracts/ArizonaForestationDAO.sol`

- OBS token: `0x57f77AeD5605Be539C055A56fB267D38d794Ec4A`
- External Pqcwots verifier: `0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588`
- Admin / robot MCU relayer wallet: `0xaF570ce3b32D765b1236635B0f541a7487A1fB8e`

> **Live deployment:** DAO `0x2A9798212be072aC450e548D8520433DEF78aC80` on Arbitrum One
> (2026-12-22), verified on-chain to bind the OBS token and verifier above. It reuses
> the already-deployed PQC libraries, so only the DAO itself was deployed. The prior
> deployment `0x705e…01df` is superseded (it binds the old OBS constant).
- Bonding curve unlock: 5,000,000,000 DAI
- Monthly LP issuance: 100 LP (expires at the end of the month)
- Proposal threshold: 50 LP; quorum: 100 LP; 1 LP = 1 vote; 3-day voting period
- Milestones: 3 tranches, 60 days apart

### Hybrid PQC security

Robot authorizations require a valid **ML-DSA-65 (FIPS 204)** *and* **Ed25519 (RFC 8032)**
signature over a domain-separated message hash, verified natively on-chain. The full crypto
stack is larger than the 24KB EVM contract limit, so it is deployed as linked library
contracts (`Sponge`, `Sponge4`, `MLDSA65`, `Ed25519`) and `deploy.js` links them
automatically. Biometric templates never touch the chain: only the robot MCU public keys are
stored, and the biometric check happens on the MCU.

### Robot setup and revocable immutability

1. `setupRoomieRobotAndLock(relayer, mlDsaPk, ed25519Pk)` can be called right after
   deployment and re-called when the Roomie robot / MCU hardware arrives.
2. `revokeRelayerPermissionAndLock()` permanently freezes the relayer and its keys,
   making the contract fully immutable once the hardware is finalized.

## Build and test

```shell
forge build
forge test
```

`run_tests.sh` runs the full suite offline (`forge test --offline -vvv`).

## Deploy

```shell
npm install
node deploy.js
```

`deploy.js` connects through WalletConnect (MetaMask Mobile QR), then deploys and links,
in order: `Sponge`, `Sponge4`, `MLDSA65`, `Ed25519`, `ArizonaForestationDAO`.
No addresses or arguments are needed - everything comes from the compiled artifacts in
`out/` and the constants in the contract. You only scan the QR and approve the
transactions in MetaMask.

The WalletConnect pairing QR expires quickly (~45 seconds). If it expires, re-run
`node deploy.js` for a fresh one.

## DAO console + backend

```shell
npm run console        # http://127.0.0.1:8787
npm run console:test   # offline regression tests
npm run abi:export     # regenerate the canonical ABI after forge build
```

`console/` contains a browser console and a read-only indexing backend that fix
the issues found in the on-chain review:

- **Full canonical ABI** (from the forge artifact) including `createProposal`
  `0xf6d47661` and the `ProposalCreated` event topic `0x963980e3` — no more
  lossy "recovered" ABI. A raw-calldata entry can send any selector regardless.
- **Backend status updates** on `executeProposal` / `timeoutProposal`
  (`Executed` / `TimedOut`), milestones (`Completed`), plus reconciliation
  against the on-chain `proposals(id)` flags so status never stays stale.
- **LP flow surfaced in the UI**: join is free but grants no weight; claim
  monthly LP via `issueMonthlyLp()` `0x883587d3` or admin
  `setMonthlyLpBalance()` `0x5aec71e3`; proposing requires ≥ 50 LP.
- **Bindings check**: warns when the deployed DAO still binds the old OBS
  token / verifier constants (redeploy required).

See `console/README.md` for the API, configuration, and the full fix matrix.
