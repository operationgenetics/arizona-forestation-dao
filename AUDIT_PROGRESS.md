AUDIT PROGRESS TRACKER
=======================

STATUS: IN PROGRESS

PHASE 1: Repository discovery - COMPLETE
- Explored all contract files, tests, scripts, and configuration
- Identified 1 main contract: ArizonaForestationDAO.sol
- Identified 3 test files: ArizonaForestationDAO.t.sol, ArizonaForestationDAOAdvanced.t.sol, ArizonaForestationDAOComprehensive.t.sol
- Foundry config: solc 0.8.24, optimizer 200 runs

PHASE 2: Requirement matrix - IN PROGRESS
- OBS token: 0x57f77AeD5605Be539C055A56fB267D38d794Ec4A, 18 decimals
- PQC verifier: 0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588
- Admin: 0xaF570ce3b32D765b1236635B0f541a7487A1fB8e
- Bonding curve goal: 5 Billion DAI threshold
- Monthly LP issuance: 100 LP tokens
- Proposal threshold: 50 LP
- Quorum threshold: 100 LP
- Voting period: 3 days
- Milestones: 3 tranches, 60-day intervals

PHASE 3: OBS token integration - PENDING
- IObscuraToken interface integration verified
- totalRaisedDAI() call in checkAndUnlockBondingCurveFunds() needs investigation
- verifyHybridSignature() delegates to token contract

PHASE 4: Bonding curve and 5B DAI threshold - PENDING
- Tests failing: BondingCurveNotUnlocked()
- Root cause: totalRaisedDAI() returning 0 from etched mock

PHASE 5: LP and governance - PENDING
- Tests failing: VotingPeriodEnded() (3-day voting period too short)
- LP expiration behavior working per design
- Quorum/majority requirements need verification

PHASE 6: PQC and robot authorization - PENDING
- verifyHybridSignature() delegates to token contract
- Robot relayer setup and revocation working

PHASE 7: Biometric and MCU security - PENDING
- Biometric templates not stored on-chain (design verified)
- Only MCU public key configured on-chain

PHASE 8: Vault security - PENDING
- receiveObsTokens() safe transfer working
- getVaultBalance() accounting discrepancy detection
- Milestone execution with reentrancy protection

PHASE 9: Project lifecycle - PENDING
- Full lifecycle tested in Comprehensive test
- Creation, voting, execution, milestones, timeout

PHASE 10: General Solidity security - PENDING
- Access control (onlyAdmin modifier)
- Reentrancy protection (safeTransfer before balance update)
- Overflow/underflow (solidity 0.8.20 built-in protection)

PHASE 11: Remediation and regression testing - IN PROGRESS
- Fix all failing tests
- Add boundary tests

PHASE 12: Final audit and final report - PENDING
- CREATE FINAL_AUDIT_REPORT.md
- Verify: forge build --offline passes
- Verify: forge test --offline -vvv passes
- Verify: AUDIT_PROGRESS.md says STATUS: COMPLETE

POST-DEPLOY REVIEW FIXES (2026-12-22)
-------------------------------------
New production addresses wired everywhere (contract constants + doc comment,
testConstants, deploy.js, README, audit prompts):
- OBS token: 0x57f77AeD5605Be539C055A56fB267D38d794Ec4A
- Pqcwots verifier: 0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588
- forge build --offline: PASS; forge test --offline: 22/22 PASS
- NOTE: deployed DAO 0x705e75701a014e23e43f4349D50497f4d78901df still binds the
  OLD constants (immutable in bytecode) -> redeploy via deploy.js required.

On-chain review findings fixed in new console/ package (see console/README.md):
- createProposal 0xf6d47661 missing from recovered ABI -> full canonical ABI
  exported from forge artifact (console/abi/ArizonaForestationDAO.json),
  startup assertion, plus raw-calldata entry (head 0x04, words 0x24/0x44/0x64/0x84).
- ProposalCreated event 0x963980e3 missing -> decoded by topic via full ABI.
- executeProposal/timeoutProposal status not updated in backend -> event-driven
  status (Executed/TimedOut/Completed) + on-chain proposals(id) reconciliation.
- Join grants no LP weight; proposing needs >=50 -> UI exposes claim
  issueMonthlyLp() 0x883587d3 and admin setMonthlyLpBalance() 0x5aec71e3.
- console/test/console.test.js: 14/14 offline regression tests PASS.
- Backend smoke-tested live against Arbitrum One: indexer live, bindings check
  correctly flags redeployRequired on the old deployment.

BONDING-CURVE API MISMATCH (found by live read-only probe, fixed 2026-12-22)
---------------------------------------------------------------------------
- The real OBS token (0x57f7...Ec4A, verified live: OBS / 18 decimals / 100M supply)
  does NOT implement totalRaisedDAI() (selector 0xe93ed224 absent from bytecode;
  call reverts). The old token behaves the same, so executeProposal() would have
  ALWAYS reverted against the real token despite tests passing (mocks implemented
  the wrong interface).
- Real API: totalDaiCollected() 0x57d0e873 (cumulative DAI raised) and
  daiReserve() 0xe2771ec8 (current reserve). Both live-call to 0 without revert.
- Fix: IObscuraToken now declares totalDaiCollected() + daiReserve();
  checkAndUnlockBondingCurveFunds() uses totalDaiCollected() with daiReserve()
  fallback (try/catch). Test mocks updated. forge test --offline: 22/22 PASS.
- ECONOMICS (corrected, measured live): supply 1e11 OBS minted of a 1e12 cap,
  price 0.100001 DAI/OBS with slope 1e-12. Filling the remaining 900B OBS costs
  495B DAI (quoteBuy), so the 5B DAI unlock goal is reached after ~41.5B OBS of
  purchases. The goal is comfortably reachable; earlier "unreachable" notes were
  unit errors (1e30 wei = 1e12 tokens, not 1e9).

DEPLOYMENT 2026-12-22 (gas-saving library reuse)
------------------------------------------------
- deploy.js now accepts SPONGE_ADDRESS / SPONGE4_ADDRESS / MLDSA65_ADDRESS /
  ED25519_ADDRESS to reuse already-deployed stateless PQC libraries.
- All 4 production libraries verified byte-identical to current source before
  reuse (metadata hash aside).
- New DAO deployed in a single tx:
  DAO 0x2A9798212be072aC450e548D8520433DEF78aC80
  tx  0x5be8ae66d215e8d2632fadc64c75171719305598221e483ff74760d65a7eba04
- On-chain verification: OBS_TOKEN_ADDRESS = 0x57f7...Ec4A,
  PQC_VERIFIER_ADDRESS = 0x5158...4588, INITIAL_ADMIN = 0xaF57...fB8e,
  BONDING_CURVE_GOAL = 5e9 DAI, proposalCount 0.
- All-in-one deployment is impossible: full PQC stack ~58KB > 24KB EIP-170 limit.