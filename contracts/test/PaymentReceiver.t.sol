// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {PaymentReceiver} from "../src/PaymentReceiver.sol";

/// Sends ETH the old way, with only the 2300-gas stipend.
contract StipendSender {
    function sendWithTransfer(address payable to) external payable {
        to.transfer(msg.value);
    }

    function sendWithSend(address payable to) external payable returns (bool) {
        return to.send(msg.value);
    }
}

/// Minimal ERC-20 whose transfer returns false on insufficient balance.
contract MockToken {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (balanceOf[msg.sender] < amount) return false;
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract RejectingReceiver {
    receive() external payable {
        revert("no");
    }
}

contract PaymentReceiverTest is Test {
    event EthReceived(address indexed payer, address indexed beneficiary, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);

    address internal constant OWNER = address(0xB0B);
    address internal constant ALICE = address(0xA11CE);
    PaymentReceiver internal receiver;

    function setUp() public {
        receiver = new PaymentReceiver(OWNER);
        vm.deal(ALICE, 100 ether);
    }

    function test_constructorRejectsZeroOwner() public {
        vm.expectRevert(PaymentReceiver.ZeroAddress.selector);
        new PaymentReceiver(address(0));
    }

    function test_plainTransferCreditsSender() public {
        vm.expectEmit(true, true, false, true, address(receiver));
        emit EthReceived(ALICE, ALICE, 1 ether);
        vm.prank(ALICE);
        (bool ok,) = address(receiver).call{value: 1 ether}("");
        assertTrue(ok);
        assertEq(address(receiver).balance, 1 ether);
    }

    function test_stipendTransferSucceeds() public {
        StipendSender sender = new StipendSender();
        vm.deal(address(sender), 0);
        vm.prank(ALICE);
        sender.sendWithTransfer{value: 0.5 ether}(payable(address(receiver)));
        assertEq(address(receiver).balance, 0.5 ether);

        vm.prank(ALICE);
        assertTrue(sender.sendWithSend{value: 0.25 ether}(payable(address(receiver))));
        assertEq(address(receiver).balance, 0.75 ether);
    }

    function test_payForCreditsBeneficiary() public {
        address beneficiary = address(0xBEEF);
        vm.expectEmit(true, true, false, true, address(receiver));
        emit EthReceived(ALICE, beneficiary, 2 ether);
        vm.prank(ALICE);
        receiver.payFor{value: 2 ether}(beneficiary);
    }

    function test_payForRejectsZeroBeneficiaryAndZeroValue() public {
        vm.startPrank(ALICE);
        vm.expectRevert(PaymentReceiver.ZeroAddress.selector);
        receiver.payFor{value: 1 ether}(address(0));
        vm.expectRevert(PaymentReceiver.ZeroAmount.selector);
        receiver.payFor{value: 0}(address(0xBEEF));
        vm.stopPrank();
    }

    function test_onlyOwnerWithdraws() public {
        vm.prank(ALICE);
        (bool ok,) = address(receiver).call{value: 3 ether}("");
        assertTrue(ok);

        vm.prank(ALICE);
        vm.expectRevert(PaymentReceiver.NotOwner.selector);
        receiver.withdraw(payable(ALICE), 1 ether);

        vm.expectEmit(true, false, false, true, address(receiver));
        emit Withdrawn(OWNER, 3 ether);
        vm.prank(OWNER);
        receiver.withdraw(payable(OWNER), 3 ether);
        assertEq(OWNER.balance, 3 ether);
        assertEq(address(receiver).balance, 0);
    }

    function test_withdrawRejectsZeroAddressAndFailedTransfer() public {
        vm.prank(ALICE);
        (bool ok,) = address(receiver).call{value: 1 ether}("");
        assertTrue(ok);

        vm.startPrank(OWNER);
        vm.expectRevert(PaymentReceiver.ZeroAddress.selector);
        receiver.withdraw(payable(address(0)), 1 ether);

        RejectingReceiver rejecting = new RejectingReceiver();
        vm.expectRevert(PaymentReceiver.TransferFailed.selector);
        receiver.withdraw(payable(address(rejecting)), 1 ether);
        vm.stopPrank();
    }

    function test_withdrawToken() public {
        MockToken token = new MockToken();
        token.mint(address(receiver), 500e6);

        vm.prank(ALICE);
        vm.expectRevert(PaymentReceiver.NotOwner.selector);
        receiver.withdrawToken(address(token), ALICE, 1);

        vm.startPrank(OWNER);
        receiver.withdrawToken(address(token), OWNER, 500e6);
        assertEq(token.balanceOf(OWNER), 500e6);

        vm.expectRevert(PaymentReceiver.TransferFailed.selector);
        receiver.withdrawToken(address(token), OWNER, 1); // insufficient balance -> returns false

        vm.expectRevert(PaymentReceiver.TransferFailed.selector);
        receiver.withdrawToken(address(0x1234), OWNER, 1); // not a contract
        vm.stopPrank();
    }

    function test_plainTransferRejectsZeroValue() public {
        vm.prank(ALICE);
        (bool ok,) = address(receiver).call{value: 0}("");
        assertFalse(ok);
    }

    function test_reenteringRecipientIsNotOwner() public {
        Reenterer r = new Reenterer(receiver);
        vm.deal(address(receiver), 2 ether);
        vm.prank(OWNER);
        vm.expectRevert(PaymentReceiver.TransferFailed.selector);
        receiver.withdraw(payable(address(r)), 1 ether);
        assertEq(address(receiver).balance, 2 ether);
    }

    function testFuzz_anyAmountIsAccounted(uint96 amount) public {
        vm.assume(amount > 0);
        vm.deal(ALICE, amount);
        vm.prank(ALICE);
        receiver.payFor{value: amount}(ALICE);
        assertEq(address(receiver).balance, amount);
    }
}

/// Tries to pull the rest of the balance from inside the withdrawal callback.
contract Reenterer {
    PaymentReceiver internal immutable target;

    constructor(PaymentReceiver t) {
        target = t;
    }

    receive() external payable {
        target.withdraw(payable(address(this)), address(target).balance);
    }
}
