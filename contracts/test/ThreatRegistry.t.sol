// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ThreatRegistry} from "../src/ThreatRegistry.sol";

contract ThreatRegistryTest is Test {
    ThreatRegistry reg;
    address owner = makeAddr("owner");
    address publisher = makeAddr("publisher");

    // Vectors from packages/immunity (buildThreatTree over 3 addresses and 2 domains).
    bytes32 constant ROOT = 0x515a4935f0c7bbe60d86c9b0047571b8744ac1bb3527febee512f684a2be1984;
    address constant LISTED = 0x00000000000000000000000000000000000000BA;
    bytes32 constant LEAF_A = 0x664785cac21d392560214fd2831c21ea72772379dc5e4e4509ba7683cdac7c6d;
    bytes32 constant LEAF_D = 0x2ae4bc02dd8ce1c2f91298ad8960e353cc7cd377ddcfc15049cb9973d99b8b3d;

    function setUp() public {
        reg = new ThreatRegistry(owner, publisher);
    }

    function proofA() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](3);
        p[0] = 0xe197ec08af0ab13597e8708aa7322e545f70dad88092fede0a39537c4541a7f7;
        p[1] = 0x2ec13410120b844b2fd2285756c9efcfa49ba5cb954299b6b47f3b196dd3711c;
        p[2] = 0xf732ae9d7477df891f3feb92eb733263248e281035c364de6f8f6cf42f975aa0;
    }

    function proofD() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](3);
        p[0] = 0x0b5db764f4ae2e7d6bead785e75fc919c59ffb51caa7f298b323a8a6b1ae7fe0;
        p[1] = 0xc0524efa22dfb29aa24aedc54f54d6e47ba73d2a5c4793b49be01dd0b4e3a09f;
        p[2] = 0xf732ae9d7477df891f3feb92eb733263248e281035c364de6f8f6cf42f975aa0;
    }

    function publishRoot() internal {
        vm.prank(publisher);
        reg.publish(ROOT, 1, 5, keccak256("dataset-v1"));
    }

    function test_leavesMatchTheBackend() public view {
        assertEq(reg.addressLeaf(LISTED), LEAF_A);
        assertEq(reg.domainLeaf("evil-claim.xyz"), LEAF_D);
    }

    function test_proofsFromTheBackendVerify() public {
        publishRoot();
        assertTrue(reg.isAddressListed(LISTED, proofA()));
        assertTrue(reg.isDomainListed("evil-claim.xyz", proofD()));
        // Wrong item, wrong proof, wrong kind.
        assertFalse(reg.isAddressListed(address(0xBEEF), proofA()));
        assertFalse(reg.isDomainListed("evil-claim.xyz", proofA()));
        assertFalse(reg.isDomainListed("EVIL-CLAIM.xyz", proofD()));
    }

    function test_nothingIsListedBeforeTheFirstRoot() public view {
        assertFalse(reg.isAddressListed(LISTED, proofA()));
        assertFalse(reg.isAddressListed(LISTED, new bytes32[](0)));
    }

    function test_aLeafIsNotAcceptedAsAnInnerNode() public {
        publishRoot();
        // The inner node above LEAF_A is not a listed address: double hashing keeps them apart.
        bytes32[] memory p = proofA();
        bytes32[] memory shorter = new bytes32[](2);
        shorter[0] = p[1];
        shorter[1] = p[2];
        bytes32 inner = LEAF_A < p[0] ? keccak256(abi.encode(LEAF_A, p[0])) : keccak256(abi.encode(p[0], LEAF_A));
        assertFalse(reg.isAddressListed(address(uint160(uint256(inner))), shorter));
    }

    function test_onlyPublisherPublishes_andVersionsAreSequential() public {
        vm.expectRevert(ThreatRegistry.NotPublisher.selector);
        reg.publish(ROOT, 1, 5, 0);

        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(ThreatRegistry.BadVersion.selector, uint64(1), uint64(2)));
        reg.publish(ROOT, 2, 5, 0);

        publishRoot();
        assertEq(reg.version(), 1);
        assertEq(reg.root(), ROOT);
        assertEq(reg.leafCount(), 5);
        assertEq(reg.updatedAt(), block.timestamp);

        // A replay of version 1 cannot roll the list back.
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(ThreatRegistry.BadVersion.selector, uint64(2), uint64(1)));
        reg.publish(bytes32(0), 1, 0, 0);
    }

    function test_emptyRootMustHaveNoLeaves() public {
        vm.prank(publisher);
        vm.expectRevert(ThreatRegistry.EmptyRootWithLeaves.selector);
        reg.publish(bytes32(0), 1, 3, 0);

        vm.prank(publisher);
        reg.publish(bytes32(0), 1, 0, 0);
        assertFalse(reg.isAddressListed(LISTED, proofA()));
    }

    function test_ownerRotatesPublisher_andOwnershipIsTwoStep() public {
        address next = makeAddr("next");
        vm.expectRevert(ThreatRegistry.NotOwner.selector);
        reg.setPublisher(next);

        vm.prank(owner);
        reg.setPublisher(next);
        vm.prank(publisher);
        vm.expectRevert(ThreatRegistry.NotPublisher.selector);
        reg.publish(ROOT, 1, 5, 0);

        address newOwner = makeAddr("newOwner");
        vm.prank(owner);
        reg.transferOwnership(newOwner);
        assertEq(reg.owner(), owner);
        vm.expectRevert(ThreatRegistry.NotPendingOwner.selector);
        reg.acceptOwnership();
        vm.prank(newOwner);
        reg.acceptOwnership();
        assertEq(reg.owner(), newOwner);
        assertEq(reg.pendingOwner(), address(0));
    }

    function test_constructorRejectsZeroAddresses() public {
        vm.expectRevert(ThreatRegistry.ZeroAddress.selector);
        new ThreatRegistry(address(0), publisher);
        vm.expectRevert(ThreatRegistry.ZeroAddress.selector);
        new ThreatRegistry(owner, address(0));
    }
}
