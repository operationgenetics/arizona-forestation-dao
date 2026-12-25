// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/ArizonaForestationDAO.sol";

contract MockObscuraToken is IObscuraToken {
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

/// @dev Mock PQC verifier that always approves (used only to exercise robot gate wiring in tests).
contract MockPQCVerifier {
    function verify(bytes32, bytes calldata, bytes calldata) external pure returns (bool) {
        return true;
    }
    function verify(bytes32, bytes calldata, bytes32) external pure returns (bool) {
        return true;
    }
}

contract ArizonaForestationDAOTest is Test {
    ArizonaForestationDAO public dao;
    MockObscuraToken public mockObs;
    address constant ADMIN = 0xaF570ce3b32D765b1236635B0f541a7487A1fB8e;
    address constant RELAYER = address(0x456);
    address constant MEMBER1 = address(0x789);
    address constant MEMBER2 = address(0x999);
    address constant RECIPIENT = address(0x111);

    function setUp() public {
        mockObs = new MockObscuraToken();
        dao = new ArizonaForestationDAO();
        // Etch mock bytecode to the hardcoded OBS_TOKEN_ADDRESS
        vm.etch(dao.OBS_TOKEN_ADDRESS(), address(mockObs).code);

        // IMPORTANT: The etched address has its OWN independent storage from the
        // `mockObs` object. All token operations (vault funding, raised DAI, balances)
        // must be performed THROUGH the etched address so the DAO reads consistent state.
        MockObscuraToken obs = MockObscuraToken(dao.OBS_TOKEN_ADDRESS());
        obs.mint(address(dao), 1_000_000 * 10**18);
        obs.mint(MEMBER1, 1000 * 10**18);
        obs.mint(MEMBER2, 1000 * 10**18);

        // Mock the hardcoded PQC verifier for robot-gated spend tests.
        MockPQCVerifier verifier = new MockPQCVerifier();
        vm.etch(dao.PQC_VERIFIER_ADDRESS(), address(verifier).code);
    }

    function currentMonth() internal view returns (uint256) {
        return block.timestamp / dao.EPOCH_DURATION();
    }

    function testConstants() public view {
        assertEq(dao.OBS_TOKEN_ADDRESS(), 0x57f77AeD5605Be539C055A56fB267D38d794Ec4A);
        assertEq(dao.PQC_VERIFIER_ADDRESS(), 0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588);
        assertEq(dao.ROBOT_ADMIN(), ADMIN);
        // Spec: quorum 100 LP, 100 LP/month, 50 LP proposal cost, 1:1 vote weight (LP units)
        assertEq(dao.QUORUM_THRESHOLD_LP(), 100);
        assertEq(dao.LP_MONTHLY_AMOUNT(), 100);
        assertEq(dao.PROPOSAL_COST_LP(), 50);
        assertEq(dao.BONDING_CURVE_THRESHOLD_DAI(), 5_000_000_000 * 10**18);
        // Spec: 60-day milestone/tranche gating
        assertEq(dao.BIMONTHLY_INTERVAL(), 60 days);
        assertEq(dao.MIN_TRANCHE_INTERVAL(), 60 days);
    }

    function testMemberJoinAndMonthlyLpIssuance() public {
        // Member joins DAO
        vm.prank(MEMBER1);
        dao.joinDAO();
        assertTrue(dao.isMember(MEMBER1));

        // Issue monthly LP (permissionless)
        dao.issueMonthlyLp();

        uint256 month = currentMonth();
        assertEq(dao.getVotingWeight(MEMBER1, month), 100);

        // Second member joins and gets LP
        vm.prank(MEMBER2);
        dao.joinDAO();
        dao.issueMonthlyLp();
        assertEq(dao.getVotingWeight(MEMBER2, month), 100);
    }

    function testMonthlyLpExpiration() public {
        vm.prank(MEMBER1);
        dao.joinDAO();
        dao.issueMonthlyLp();

        uint256 month = currentMonth();
        assertEq(dao.getVotingWeight(MEMBER1, month), 100);

        // Warp to next epoch (31 days) - LP expires at epoch boundary (no carryover)
        vm.warp(block.timestamp + 31 days);

        // New epoch has no LP until claimed (old epoch does not carry over)
        uint256 newMonth = currentMonth();
        assertEq(dao.getVotingWeight(MEMBER1, newMonth), 0);

        // New epoch LP issuance
        dao.issueMonthlyLp();
        assertEq(dao.getVotingWeight(MEMBER1, newMonth), 100);
    }

    function testProposalCreationRequires50Lp() public {
        vm.prank(MEMBER1);
        dao.joinDAO();
        dao.issueMonthlyLp();

        // Should succeed with 100 LP (>= 50 threshold). Funded proposal path.
        vm.prank(MEMBER1);
        uint256 proposalId = dao.createProposal(
            "Test proposal",
            RECIPIENT,
            1000 * 10**18,
            1,
            7
        );
        assertEq(proposalId, 1);
        assertTrue(dao.proposalExists(proposalId));
        // 50 LP cost deducted (100 - 50 = 50 remaining)
        assertEq(dao.getVotingWeight(MEMBER1, currentMonth()), 50);
    }

    function testProposalCreationFailsWithInsufficientLp() public {
        vm.prank(MEMBER1);
        dao.joinDAO();
        // Don't issue LP - member has 0 LP

        vm.prank(MEMBER1);
        vm.expectRevert();
        dao.createProposal("Test proposal", RECIPIENT, 1000 * 10**18, 1, 7);
    }

    function testProposalCreationRequiresValidParams() public {
        vm.prank(MEMBER1);
        dao.joinDAO();
        dao.issueMonthlyLp();

        // Empty description rejected (preserves proposal-validation intent)
        vm.prank(MEMBER1);
        vm.expectRevert();
        dao.createProposal("", RECIPIENT, 1000 * 10**18, 1, 7);

        // Bad voting days rejected
        vm.prank(MEMBER1);
        vm.expectRevert();
        dao.createProposal("Test proposal", RECIPIENT, 1000 * 10**18, 1, 0);
    }

    function testVotingWeightCountsOneToOne() public {
        vm.prank(MEMBER1);
        dao.joinDAO();
        dao.issueMonthlyLp();

        vm.prank(MEMBER1);
        uint256 proposalId = dao.createProposal("Test proposal", RECIPIENT, 1000 * 10**18, 1, 3);

        // Vote uses current-epoch LP weight (1:1). 100 issued - 50 proposal cost = 50 voting LP.
        vm.prank(MEMBER1);
        dao.vote(proposalId, true);

        (,,,,,, bool finalized, bool passed, uint256 forVotes, uint256 againstVotes) = dao.proposals(proposalId);
        assertEq(forVotes, 50);
        assertEq(againstVotes, 0);
        assertFalse(finalized);
        assertFalse(passed);
    }

    function testDoubleVotePrevented() public {
        vm.prank(MEMBER1);
        dao.joinDAO();
        dao.issueMonthlyLp();

        vm.prank(MEMBER1);
        uint256 proposalId = dao.createProposal("Test", RECIPIENT, 1000 * 10**18, 1, 3);

        vm.prank(MEMBER1);
        dao.vote(proposalId, true);

        vm.prank(MEMBER1);
        vm.expectRevert();
        dao.vote(proposalId, true);
    }

    function testBondingCurveGate() public {
        // Spec: 5B DAI unlock via OBS totalDaiCollected()/daiReserve() fallback (no fake DAI deposit)
        MockObscuraToken obs = MockObscuraToken(dao.OBS_TOKEN_ADDRESS());

        // Below 5B DAI - should not be unlocked
        obs.setRaisedDAI(1_000 * 10**18);
        assertEq(dao.bondingCurveRaised(), 1_000 * 10**18);
        assertFalse(dao.isBondingCurveUnlocked());
        assertFalse(dao.fundsUnlocked());

        // Fallback to daiReserve() when totalDaiCollected() is zero
        obs.setRaisedDAI(0);
        assertEq(dao.bondingCurveRaised(), 0);
        assertFalse(dao.isBondingCurveUnlocked());

        // At 5B DAI - unlocked
        obs.setRaisedDAI(5_000_000_000 * 10**18);
        assertEq(dao.bondingCurveRaised(), 5_000_000_000 * 10**18);
        assertTrue(dao.isBondingCurveUnlocked());
        assertTrue(dao.fundsUnlocked());

        // Spending is gated by the bonding curve: set up a passed project, then verify
        // milestone release reverts below curve and succeeds at/above curve.
        vm.prank(MEMBER1);
        dao.joinDAO();
        vm.prank(MEMBER2);
        dao.joinDAO();
        dao.issueMonthlyLp();
        vm.prank(MEMBER1);
        uint256 proposalId = dao.createProposal("Fund trees", RECIPIENT, 1000 * 10**18, 1, 3);
        vm.prank(MEMBER1);
        dao.vote(proposalId, true); // 50 LP (100 - 50 cost)
        vm.prank(MEMBER2);
        dao.vote(proposalId, true); // 100 LP
        vm.warp(block.timestamp + 4 days);
        dao.finalizeProposal(proposalId);
        (, , , , , , bool finalized, bool passed, uint256 forVotes,) = dao.proposals(proposalId);
        assertTrue(finalized);
        assertTrue(passed);
        assertEq(forVotes, 150); // quorum met (>= 100)

        // Configure robot (admin only) and activate project
        bytes memory pqcPub = hex"01";
        vm.prank(ADMIN);
        dao.setupRoomieRobotAndLock(ADMIN, pqcPub); // use ADMIN as robot signer for test simplicity
        uint256 nonce = dao.robotNonce();
        bytes memory sig = hex"";
        vm.prank(ADMIN);
        uint256 projectId = dao.robotActivateProject(proposalId, nonce, sig);
        assertEq(projectId, 1);

        // Warp past 60-day tranche/auth gate (spec: 60-day milestone/tranche gating)
        vm.warp(block.timestamp + 60 days);

        // Below curve => milestone spend blocked
        obs.setRaisedDAI(1_000 * 10**18);
        nonce = dao.robotNonce();
        vm.prank(ADMIN);
        vm.expectRevert("Bonding curve not reached");
        dao.robotCompleteMilestone(projectId, 1000 * 10**18, "ipfs://evidence-1", nonce, sig);

        // At curve => milestone spend succeeds (vault funded in setUp)
        obs.setRaisedDAI(5_000_000_000 * 10**18);
        nonce = dao.robotNonce();
        uint256 balBefore = obs.balanceOf(RECIPIENT);
        vm.prank(ADMIN);
        dao.robotCompleteMilestone(projectId, 1000 * 10**18, "ipfs://evidence-1", nonce, sig);
        assertEq(obs.balanceOf(RECIPIENT), balBefore + 1000 * 10**18);
    }

    function testProposalFinalizationAfterDeadline() public {
        vm.prank(MEMBER1);
        dao.joinDAO();
        dao.issueMonthlyLp();

        vm.prank(MEMBER1);
        uint256 proposalId = dao.createProposal("Test", RECIPIENT, 1000 * 10**18, 1, 3);

        // Don't vote, warp past voting period
        vm.warp(block.timestamp + 4 days);

        // Anyone can finalize after deadline; no quorum/votes => not passed
        dao.finalizeProposal(proposalId);

        (, , , , , , bool finalized, bool passed, uint256 forVotes, uint256 againstVotes) = dao.proposals(proposalId);
        assertTrue(finalized);
        assertFalse(passed);
        assertEq(forVotes, 0);
        assertEq(againstVotes, 0);
    }
}
