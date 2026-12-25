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

contract ArizonaForestationDAOComprehensiveTest is Test {
    ArizonaForestationDAO public dao;
    MockObscuraToken public mockObs;
    address constant ADMIN = 0xaF570ce3b32D765b1236635B0f541a7487A1fB8e;
    address constant RELAYER = address(0x456);
    address constant VOTER = address(0x789);
    address constant RECIPIENT = address(0x111);

    function setUp() public {
        mockObs = new MockObscuraToken();
        dao = new ArizonaForestationDAO();
        vm.etch(dao.OBS_TOKEN_ADDRESS(), address(mockObs).code);

        // Fund the DAO vault through the etched OBS token storage.
        MockObscuraToken obs = MockObscuraToken(dao.OBS_TOKEN_ADDRESS());
        obs.setRaisedDAI(6_000_000_000 * 10**18);
        obs.mint(address(dao), 10_000_000 * 10**18);
        obs.mint(VOTER, 1000 * 10**18);
    }

    function testFullLifecycleAndRoomieRobotAutomation() public {
        // 1. Setup Roomie Robot as Admin (hybrid ECDSA+PQC config)
        vm.prank(ADMIN);
        dao.setupRoomieRobotAndLock(RELAYER, hex"01");
        assertEq(dao.roomieRobot(), RELAYER);
        assertTrue(dao.robotConfigured());

        // 2. Voter joins DAO and receives monthly LP
        vm.prank(VOTER);
        dao.joinDAO();

        dao.issueMonthlyLp();

        uint256 currentMonth = block.timestamp / dao.EPOCH_DURATION();
        assertEq(dao.getVotingWeight(VOTER, currentMonth), 100);

        // 3. Revoke config update permissions to make immutable
        vm.prank(ADMIN);
        dao.revokeAndUpdatePermissions();
        assertTrue(dao.isImmutable());

        // 4. Attempt to update after revocation should fail
        vm.prank(ADMIN);
        vm.expectRevert();
        dao.setupRoomieRobotAndLock(address(0x999), hex"02");
    }

    function testAdminOnlyRobotSetup() public {
        // Non-admin cannot configure robot
        vm.prank(VOTER);
        vm.expectRevert("Not robot admin");
        dao.setupRoomieRobotAndLock(RELAYER, hex"01");

        // Admin can configure robot
        vm.prank(ADMIN);
        dao.setupRoomieRobotAndLock(RELAYER, hex"01");
        assertEq(dao.roomieRobot(), RELAYER);
    }

    function testAdminOnlyRevoke() public {
        vm.prank(ADMIN);
        dao.setupRoomieRobotAndLock(RELAYER, hex"01");

        // Non-admin cannot revoke
        vm.prank(VOTER);
        vm.expectRevert("Not robot admin");
        dao.revokeAndUpdatePermissions();

        // Admin can revoke and lock
        vm.prank(ADMIN);
        dao.revokeAndUpdatePermissions();
        assertTrue(dao.isImmutable());
    }
}
