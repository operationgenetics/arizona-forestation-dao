# Arizona Forestation DAO

On-chain DAO for the Arizona forestation and off-grid ecosystem project, deployed on **Arbitrum One (chain 42161)**.

## Contract

`contracts/ArizonaForestationDAO.sol`

- OBS token: `0x0EBa7906FbEF9cba9B18A25e407A004A7dd9eAc8`
- External Pqcwots verifier: `0x13C5E242e0dE4edB17Eba6eB466Fb8Cda6440c92`
- Admin / robot MCU relayer wallet: `0xaF570ce3b32D765b1236635B0f541a7487A1fB8e`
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
