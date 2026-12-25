// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/ArizonaForestationDAO.sol";

contract AdvancedMockBindingCurveToken is IObscuraToken {
    uint256 public raisedDAI = 6_000_000_000 * 10**18;
    mapping(address => uint256) public balances;

    function totalDaiCollected() external view returns (uint256) {
        return raisedDAI;
    }

    function daiReserve() external view returns (uint256) {
        return raisedDAI;
    }

    function balanceOf(address account) external view returns (uint256) {
        return balances[account];
    }

    function transfer(address recipient, uint256 amount) external returns (bool) {
        balances[msg.sender] -= amount;
        balances[recipient] += amount;
        return true;
    }

    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool) {
        balances[sender] -= amount;
        balances[recipient] += amount;
        return true;
    }

    function mint(address to, uint256 amount) external {
        balances[to] += amount;
    }

    function setRaisedDAI(uint256 _raised) external {
        raisedDAI = _raised;
    }
}

/// @dev Mock PQC verifier that always approves (exercises robot gate wiring / replay protection path).
contract MockPQCVerifier {
    function verify(bytes32, bytes calldata, bytes calldata) external pure returns (bool) {
        return true;
    }
    function verify(bytes32, bytes calldata, bytes32) external pure returns (bool) {
        return true;
    }
}

contract ArizonaForestationDAOAdvancedTest is Test {
    ArizonaForestationDAO dao;
    AdvancedMockBindingCurveToken token;
    address constant ADMIN = 0xaF570ce3b32D765b1236635B0f541a7487A1fB8e;
    address constant RELAYER = address(0x456);
    address constant USER = address(0x789);
    address constant RECIPIENT = address(0x111);
    address constant VAULT_FUNDER = address(0xABC);

    function setUp() public {
        token = new AdvancedMockBindingCurveToken();
        dao = new ArizonaForestationDAO();
        vm.etch(dao.OBS_TOKEN_ADDRESS(), address(token).code);

        // The etched hardcoded OBS address has its OWN storage independent of `token`.
        // All token operations must be routed through the etched address so the DAO
        // observes consistent state (raised DAI >= 5B to unlock the bonding curve).
        AdvancedMockBindingCurveToken obs = AdvancedMockBindingCurveToken(dao.OBS_TOKEN_ADDRESS());
        obs.setRaisedDAI(6_000_000_000 * 10**18);
        obs.mint(VAULT_FUNDER, 10_000_000 * 10**18);
        obs.mint(USER, 1000 * 10**18);

        // Deposit vault funds through the real OBS vault deposit path.
        vm.startPrank(VAULT_FUNDER);
        // approve not required by mock transferFrom, but keep realistic flow
        dao.vaultDeposit(10_000_000 * 10**18);
        vm.stopPrank();

        // Mock PQC verifier at hardcoded address for hybrid gate tests.
        MockPQCVerifier verifier = new MockPQCVerifier();
        vm.etch(dao.PQC_VERIFIER_ADDRESS(), address(verifier).code);
    }

    function currentMonth() internal view returns (uint256) {
        return block.timestamp / dao.EPOCH_DURATION();
    }

    function testAdvancedDeploymentAndSetup() public {
        vm.startPrank(ADMIN);
        dao.setupRoomieRobotAndLock(RELAYER, hex"01");
        assertEq(dao.roomieRobot(), RELAYER);
        assertTrue(dao.robotConfigured());
        vm.stopPrank();
    }

    function testRevocableImmutability() public {
        vm.startPrank(ADMIN);
        dao.setupRoomieRobotAndLock(RELAYER, hex"01");
        dao.revokeAndUpdatePermissions();
        assertTrue(dao.isImmutable());

        vm.expectRevert();
        dao.setupRoomieRobotAndLock(address(0x999), hex"02");
        vm.stopPrank();
    }

    function testProposalCreationAndVotingWithEpochWeight() public {
        vm.prank(USER);
        dao.joinDAO();
        dao.issueMonthlyLp();

        uint256 monthAtCreation = currentMonth();

        vm.prank(USER);
        uint256 proposalId = dao.createProposal(
            "Plant native mesquite trees",
            RECIPIENT,
            3000 * 10**18,
            3,
            3
        );

        // Proposal exists and vote uses epoch LP weight (1:1) for current epoch.
        assertTrue(dao.proposalExists(proposalId));
        assertEq(dao.getVotingWeight(USER, monthAtCreation), 50); // 100 claimed - 50 proposal cost

        vm.prank(USER);
        dao.vote(proposalId, true);

        (,,,,,, bool finalized, bool passed, uint256 yesVotes, uint256 noVotes) = dao.proposals(proposalId);
        assertEq(yesVotes, 50); // 1:1 vote weight = remaining epoch LP
        assertEq(noVotes, 0);
        assertFalse(finalized);
        assertFalse(passed);
    }

    function testVotingPowerUsesCurrentEpochWeightWithinWindow() public {
        vm.prank(USER);
        dao.joinDAO();
        dao.issueMonthlyLp();

        uint256 monthAtCreation = currentMonth();
        assertEq(dao.getVotingWeight(USER, monthAtCreation), 100);

        vm.prank(USER);
        uint256 proposalId = dao.createProposal(
            "Test proposal",
            RECIPIENT,
            3000 * 10**18,
            3,
            3
        );

        // Voting within the 3-day window uses the member's current-epoch LP weight (1:1).
        vm.prank(USER);
        dao.vote(proposalId, true);

        (,,,,,, , , uint256 yesVotes,) = dao.proposals(proposalId);
        assertEq(yesVotes, 50); // 100 issued - 50 proposal cost, 1:1

        // Epoch boundary: new epoch is unclaimed (no carryover). Old epoch balance is not usable in new epoch.
        vm.warp(block.timestamp + 31 days);
        uint256 newMonth = currentMonth();
        assertEq(dao.getVotingWeight(USER, newMonth), 0);
        dao.issueMonthlyLp();
        assertEq(dao.getVotingWeight(USER, newMonth), 100);
    }

    function testQuorumAndMajorityRequirements() public {
        // Two members each hold 100 LP for the current month
        vm.prank(USER);
        dao.joinDAO();
        dao.issueMonthlyLp();

        address member2 = address(0x222);
        vm.prank(member2);
        dao.joinDAO();
        dao.issueMonthlyLp();

        // member2 creates proposal so USER keeps full 100 LP for voting.
        vm.prank(member2);
        uint256 proposalId = dao.createProposal(
            "Test proposal",
            RECIPIENT,
            3000 * 10**18,
            3,
            3
        );

        // No votes yet, advance past voting window: quorum (100 LP) not met => not passed
        vm.warp(block.timestamp + 4 days);
        dao.finalizeProposal(proposalId);
        (,,,,,, bool finalized1, bool passed1,,) = dao.proposals(proposalId);
        assertTrue(finalized1);
        assertFalse(passed1);

        // Fresh proposal; vote within window to reach quorum + majority.
        vm.prank(member2);
        uint256 proposalId2 = dao.createProposal(
            "Second proposal",
            RECIPIENT,
            3000 * 10**18,
            3,
            3
        );

        vm.prank(USER);
        dao.vote(proposalId2, true);    // yes = 100 LP
        vm.prank(member2);
        dao.vote(proposalId2, true);    // member2 has 0 LP left after creating second proposal

        vm.warp(block.timestamp + 4 days);
        dao.finalizeProposal(proposalId2);

        (,,,,,, bool finalized2, bool passed2, uint256 yesVotes2,) = dao.proposals(proposalId2);
        assertTrue(finalized2);
        assertTrue(passed2);
        assertEq(yesVotes2, 100); // quorum met (>= 100) and majority yes
    }

    function testRobotMilestoneExecutionWithReplayProtection() public {
        vm.prank(USER);
        dao.joinDAO();
        address member2 = address(0x222);
        vm.prank(member2);
        dao.joinDAO();
        dao.issueMonthlyLp();

        vm.prank(USER);
        uint256 proposalId = dao.createProposal(
            "Test proposal",
            RECIPIENT,
            3000 * 10**18,
            3,
            7
        );

        vm.prank(USER);
        dao.vote(proposalId, true); // 50 LP
        vm.prank(member2);
        dao.vote(proposalId, true); // 100 LP

        vm.warp(block.timestamp + 8 days);
        dao.finalizeProposal(proposalId);
        (,,,,,, bool finalized, bool passed, uint256 forVotes,) = dao.proposals(proposalId);
        assertTrue(finalized);
        assertTrue(passed);
        assertTrue(forVotes >= 100);

        // Setup robot (hybrid: ECDSA sender must be roomieRobot + PQC proof verified on-chain)
        vm.prank(ADMIN);
        dao.setupRoomieRobotAndLock(RELAYER, hex"01");

        // Activate project (robot-gated, nonce/replay protected)
        uint256 nonce = dao.robotNonce();
        bytes memory sig = hex""; // accepted by mocked PQC verifier
        vm.prank(RELAYER);
        uint256 projectId = dao.robotActivateProject(proposalId, nonce, sig);
        assertEq(projectId, 1);
        assertEq(dao.robotNonce(), nonce + 1);

        // Warp past 60-day tranche gate
        vm.warp(block.timestamp + 60 days);

        // Execute first milestone
        uint256 trancheAmount = 1000 * 10**18; // 3000 / 3
        nonce = dao.robotNonce();
        vm.prank(RELAYER);
        dao.robotCompleteMilestone(projectId, trancheAmount, "ipfs://milestone-1", nonce, sig);

        (, , , uint256 released, , uint8 milestonesDone, , bool completed) = dao.projects(projectId);
        assertEq(milestonesDone, 1);
        assertEq(released, trancheAmount);
        assertFalse(completed);
        assertEq(dao.robotNonce(), nonce + 1);

        // Replay protection: reusing the same (old) nonce must fail
        vm.prank(RELAYER);
        vm.expectRevert("Bad nonce");
        dao.robotCompleteMilestone(projectId, trancheAmount, "ipfs://milestone-1-replay", nonce, sig);
    }
}
