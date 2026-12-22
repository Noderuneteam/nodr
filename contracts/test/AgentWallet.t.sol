// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {AgentWallet, AgentWalletFactory} from "../src/AgentWallet.sol";

contract Token {
    event Transfer(address indexed from, address indexed to, uint256 value);

    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external virtual returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }
}

/// Moves the tokens and answers false all the same.
contract OddToken is Token {
    function transfer(address to, uint256 amount) external override returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return false;
    }
}

contract FalseToken {
    function transfer(address, uint256) external pure returns (bool) {
        return false;
    }
}

contract SilentToken {
    uint256 public moved;

    function transfer(address, uint256 amount) external {
        moved += amount;
    }
}

/// Is the agent and the recipient at once, and tries the same payment again when paid.
contract Reenterer {
    AgentWallet wallet;
    bytes sig;
    uint256 deadline;
    bool public failedInside;

    function go(AgentWallet w, uint256 amount, uint256 d, bytes calldata s) external {
        (wallet, sig, deadline) = (w, s, d);
        w.pay(address(0), address(this), amount, d, s);
    }

    receive() external payable {
        try wallet.pay(address(0), address(this), msg.value, deadline, sig) {}
        catch {
            failedInside = true;
        }
    }
}

contract AgentWalletTest is Test {
    AgentWalletFactory factory;
    AgentWallet wallet;
    Token usd;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address shop = makeAddr("shop");
    address guard;
    uint256 guardKey;
    uint256 deadline;

    uint128 constant ONE = 5e6;
    uint128 constant DAY = 12e6;

    function setUp() public {
        vm.warp(1_800_000_000);
        (guard, guardKey) = makeAddrAndKey("guard");
        factory = new AgentWalletFactory(guard);
        vm.prank(owner);
        wallet = AgentWallet(payable(factory.create()));
        usd = new Token();
        usd.mint(address(wallet), 1000e6);
        vm.deal(address(wallet), 10 ether);
        vm.startPrank(owner);
        wallet.setAgent(agent, uint64(block.timestamp + 7 days));
        wallet.setLimit(address(usd), ONE, DAY);
        wallet.setLimit(address(0), 1 ether, 2 ether);
        vm.stopPrank();
        deadline = block.timestamp + 5 minutes;
    }

    function signAs(uint256 key, address who, address token, address to, uint256 amount, uint256 n)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, wallet.paymentDigest(who, token, to, amount, n, deadline));
        return abi.encodePacked(r, s, v);
    }

    function pay(address token, uint256 amount) internal {
        bytes memory sig = signAs(guardKey, agent, token, shop, amount, wallet.nonce());
        vm.prank(agent);
        wallet.pay(token, shop, amount, deadline, sig);
    }

    function expectPayRevert(address token, uint256 amount, bytes memory err) internal {
        bytes memory sig = signAs(guardKey, agent, token, shop, amount, wallet.nonce());
        vm.expectRevert(err);
        vm.prank(agent);
        wallet.pay(token, shop, amount, deadline, sig);
    }

    // ------------------------------------------------------------------ factory

    function test_factory_one_wallet_each() public {
        assertEq(factory.walletOf(owner), address(wallet));
        assertTrue(factory.isWallet(address(wallet)));
        assertFalse(factory.isWallet(address(this)));
        assertEq(wallet.owner(), owner);
        assertEq(wallet.guard(), guard);
        vm.expectRevert(abi.encodeWithSelector(AgentWalletFactory.AlreadyCreated.selector, address(wallet)));
        vm.prank(owner);
        factory.create();
        vm.prank(shop);
        assertTrue(factory.create() != address(wallet));
    }

    function test_zero_guard_refused() public {
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        new AgentWalletFactory(address(0));
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        new AgentWallet(owner, address(0));
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        new AgentWallet(address(0), guard);
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        vm.prank(owner);
        wallet.setGuard(address(0));
    }

    // ------------------------------------------------------------------ payments

    function test_pays_token_and_eth() public {
        vm.expectEmit(address(wallet));
        emit AgentWallet.Paid(address(usd), shop, 3e6, 0);
        pay(address(usd), 3e6);
        pay(address(0), 0.5 ether);
        assertEq(usd.balanceOf(shop), 3e6);
        assertEq(shop.balance, 0.5 ether);
        assertEq(wallet.nonce(), 2);
        assertEq(wallet.leftToday(address(usd)), DAY - 3e6);
        assertEq(wallet.leftToday(address(0)), 1.5 ether);
    }

    function test_silent_token_is_paid_and_false_token_reverts() public {
        SilentToken silent = new SilentToken();
        FalseToken no = new FalseToken();
        vm.startPrank(owner);
        wallet.setLimit(address(silent), 5, 5);
        wallet.setLimit(address(no), 5, 5);
        wallet.setLimit(address(0xdead), 5, 5);
        vm.stopPrank();
        pay(address(silent), 5);
        assertEq(silent.moved(), 5);
        expectPayRevert(address(no), 5, abi.encodeWithSelector(AgentWallet.TransferFailed.selector));
        expectPayRevert(address(0xdead), 5, abi.encodeWithSelector(AgentWallet.TransferFailed.selector));
        assertEq(wallet.leftToday(address(no)), 5);
    }

    function test_limits() public {
        address t = address(usd);
        expectPayRevert(t, ONE + 1, abi.encodeWithSelector(AgentWallet.OverPaymentLimit.selector, ONE));
        pay(t, ONE);
        pay(t, ONE);
        expectPayRevert(t, 2e6 + 1, abi.encodeWithSelector(AgentWallet.OverDailyLimit.selector, 2e6));
        pay(t, 2e6);
        expectPayRevert(t, 1, abi.encodeWithSelector(AgentWallet.OverDailyLimit.selector, 0));
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        deadline = block.timestamp + 60;
        pay(t, ONE);
        assertEq(wallet.leftToday(t), DAY - ONE);
    }

    function test_token_without_limit_cannot_be_paid() public {
        Token other = new Token();
        other.mint(address(wallet), 5);
        expectPayRevert(address(other), 1, abi.encodeWithSelector(AgentWallet.OverPaymentLimit.selector, 0));
    }

    function test_lowering_the_daily_limit_below_spent_leaves_nothing() public {
        pay(address(usd), ONE);
        vm.prank(owner);
        wallet.setLimit(address(usd), 1e6, 1e6);
        assertEq(wallet.leftToday(address(usd)), 0);
        expectPayRevert(address(usd), 1, abi.encodeWithSelector(AgentWallet.OverDailyLimit.selector, 0));
    }

    function test_zero_amount_and_zero_recipient() public {
        expectPayRevert(address(usd), 0, abi.encodeWithSelector(AgentWallet.ZeroAmount.selector));
        shop = address(0);
        expectPayRevert(address(usd), 1, abi.encodeWithSelector(AgentWallet.ZeroAddress.selector));
    }

    function test_only_the_agent_pays_even_with_a_guard_signature() public {
        bytes memory sig = signAs(guardKey, agent, address(usd), shop, 1, 0);
        address[3] memory others = [owner, guard, shop];
        for (uint256 i; i < 3; ++i) {
            vm.expectRevert(AgentWallet.NotAgent.selector);
            vm.prank(others[i]);
            wallet.pay(address(usd), shop, 1, deadline, sig);
        }
    }

    function test_stopped_and_expired_agent() public {
        vm.warp(wallet.agentUntil());
        deadline = block.timestamp + 60;
        expectPayRevert(address(usd), 1, abi.encodeWithSelector(AgentWallet.AgentExpired.selector));
        vm.prank(owner);
        wallet.setAgent(address(0), 0);
        expectPayRevert(address(usd), 1, abi.encodeWithSelector(AgentWallet.NotAgent.selector));
    }

    function test_guard_signature_works_once() public {
        bytes memory sig = signAs(guardKey, agent, address(usd), shop, 1e6, 0);
        vm.startPrank(agent);
        wallet.pay(address(usd), shop, 1e6, deadline, sig);
        vm.expectRevert(AgentWallet.BadGuardSignature.selector);
        wallet.pay(address(usd), shop, 1e6, deadline, sig);
        vm.stopPrank();
    }

    function test_guard_signature_is_for_one_payment_only() public {
        Token other = new Token();
        vm.prank(owner);
        wallet.setLimit(address(other), 5e6, 5e6);
        bytes memory sig = signAs(guardKey, agent, address(usd), shop, 1e6, 0);
        bytes4 bad = AgentWallet.BadGuardSignature.selector;
        vm.startPrank(agent);
        vm.expectRevert(bad);
        wallet.pay(address(usd), shop, 1e6 + 1, deadline, sig);
        vm.expectRevert(bad);
        wallet.pay(address(usd), owner, 1e6, deadline, sig);
        vm.expectRevert(bad);
        wallet.pay(address(other), shop, 1e6, deadline, sig);
        vm.expectRevert(bad);
        wallet.pay(address(usd), shop, 1e6, deadline + 1, sig);
        vm.warp(deadline + 1);
        vm.expectRevert(AgentWallet.SignatureExpired.selector);
        wallet.pay(address(usd), shop, 1e6, deadline, sig);
        vm.stopPrank();
    }

    function test_signature_does_not_work_for_a_new_agent_another_wallet_or_chain() public {
        address next = makeAddr("next");
        bytes memory sig = signAs(guardKey, agent, address(usd), shop, 1, 0);
        bytes4 bad = AgentWallet.BadGuardSignature.selector;

        vm.prank(shop);
        AgentWallet second = AgentWallet(payable(factory.create()));
        vm.startPrank(shop);
        second.setAgent(agent, type(uint64).max);
        second.setLimit(address(usd), 5, 5);
        vm.stopPrank();
        vm.expectRevert(bad);
        vm.prank(agent);
        second.pay(address(usd), shop, 1, deadline, sig);

        vm.chainId(999);
        vm.expectRevert(bad);
        vm.prank(agent);
        wallet.pay(address(usd), shop, 1, deadline, sig);
        vm.chainId(31337);

        vm.prank(owner);
        wallet.setAgent(next, type(uint64).max);
        vm.expectRevert(bad);
        vm.prank(next);
        wallet.pay(address(usd), shop, 1, deadline, sig);
    }

    function test_malformed_signatures() public {
        bytes memory good = signAs(guardKey, agent, address(usd), shop, 1, 0);
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(guardKey, wallet.paymentDigest(agent, address(usd), shop, 1, 0, deadline));
        uint256 order = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes[6] memory bad = [
            bytes(""),
            abi.encodePacked(good, uint8(0)),
            abi.encodePacked(r, s),
            abi.encodePacked(r, bytes32(order - uint256(s)), uint8(v == 27 ? 28 : 27)),
            abi.encodePacked(bytes32(0), bytes32(0), uint8(27)),
            abi.encodePacked(r, s, uint8(2))
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(AgentWallet.BadGuardSignature.selector);
            vm.prank(agent);
            wallet.pay(address(usd), shop, 1, deadline, bad[i]);
        }
    }

    function test_listed_recipients_only() public {
        vm.prank(owner);
        wallet.setListedOnly(true);
        expectPayRevert(address(usd), 1, abi.encodeWithSelector(AgentWallet.RecipientNotListed.selector));
        vm.prank(owner);
        wallet.setRecipient(shop, true);
        pay(address(usd), 1);
        vm.prank(owner);
        wallet.setRecipient(shop, false);
        expectPayRevert(address(usd), 1, abi.encodeWithSelector(AgentWallet.RecipientNotListed.selector));
    }

    function test_calling_back_cannot_pay_twice() public {
        Reenterer r = new Reenterer();
        vm.prank(owner);
        wallet.setAgent(address(r), type(uint64).max);
        bytes memory sig = signAs(guardKey, address(r), address(0), address(r), 1 ether, 0);
        r.go(wallet, 1 ether, deadline, sig);
        assertTrue(r.failedInside());
        assertEq(address(r).balance, 1 ether);
        assertEq(wallet.leftToday(address(0)), 1 ether);
    }

    function test_replaced_guard() public {
        bytes memory old = signAs(guardKey, agent, address(usd), shop, 1, 0);
        (address g2, uint256 k2) = makeAddrAndKey("guard2");
        vm.prank(owner);
        wallet.setGuard(g2);
        vm.expectRevert(AgentWallet.BadGuardSignature.selector);
        vm.prank(agent);
        wallet.pay(address(usd), shop, 1, deadline, old);
        bytes memory sig = signAs(k2, agent, address(usd), shop, 1, 0);
        vm.prank(agent);
        wallet.pay(address(usd), shop, 1, deadline, sig);
    }

    /// The same vector as in apps/api/src/agent-wallet-routes.test.ts.
    function test_digest_matches_the_guard_service() public {
        address payable at = payable(0x1111111111111111111111111111111111111111);
        vm.chainId(4663);
        deployCodeTo("AgentWallet.sol:AgentWallet", abi.encode(owner, guard), at);
        bytes32 digest = AgentWallet(at)
            .paymentDigest(
                0x3333333333333333333333333333333333333333,
                0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168,
                0x4444444444444444444444444444444444444444,
                2_000_000,
                7,
                1_800_000_000
            );
        assertEq(digest, 0x0c08004a65703043ce08d3fda41f6f34582c17af7f5b09ec77a3d52114cde8f6);
    }

    // ------------------------------------------------------------------ the owner

    function test_set_up_in_one_transaction() public {
        address next = makeAddr("next");
        address[] memory tokens = new address[](2);
        AgentWallet.Limit[] memory l = new AgentWallet.Limit[](2);
        (tokens[0], tokens[1]) = (address(0), address(usd));
        (l[0], l[1]) = (AgentWallet.Limit(1, 2), AgentWallet.Limit(3, 4));
        vm.deal(owner, 1 ether);
        vm.prank(owner);
        wallet.setUp{value: 1 ether}(next, 1_900_000_000, 0.1 ether, tokens, l);
        assertEq(next.balance, 0.1 ether);
        assertEq(address(wallet).balance, 10.9 ether);
        assertEq(wallet.agent(), next);
        assertEq(wallet.leftToday(address(0)), 2);
        assertEq(wallet.leftToday(address(usd)), 4);

        vm.startPrank(owner);
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        wallet.setUp(address(0), 0, 1, tokens, l);
        vm.expectRevert(AgentWallet.BadLimit.selector);
        wallet.setUp(next, 0, 0, new address[](1), l);
        l[0] = AgentWallet.Limit(3, 2);
        vm.expectRevert(AgentWallet.BadLimit.selector);
        wallet.setUp(next, 0, 0, tokens, l);
        vm.stopPrank();
    }

    function test_owner_takes_everything_out_alone() public {
        vm.startPrank(owner);
        wallet.withdraw(address(usd), owner, 1000e6);
        wallet.withdraw(address(0), owner, 10 ether);
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        wallet.withdraw(address(0), address(0), 0);
        vm.expectRevert(AgentWallet.TransferFailed.selector);
        wallet.withdraw(address(0), owner, 1);
        vm.stopPrank();
        assertEq(usd.balanceOf(owner), 1000e6);
        assertEq(owner.balance, 10 ether);
    }

    function testFuzz_nobody_else_controls_it(address who) public {
        vm.assume(who != owner);
        bytes4 no = AgentWallet.NotOwner.selector;
        address[] memory t;
        AgentWallet.Limit[] memory l;
        vm.startPrank(who);
        vm.expectRevert(no);
        wallet.setUp(who, 1, 0, t, l);
        vm.expectRevert(no);
        wallet.setAgent(who, 1);
        vm.expectRevert(no);
        wallet.setLimit(address(usd), 1, 1);
        vm.expectRevert(no);
        wallet.setListedOnly(true);
        vm.expectRevert(no);
        wallet.setRecipient(who, true);
        vm.expectRevert(no);
        wallet.setGuard(who);
        vm.expectRevert(no);
        wallet.withdraw(address(usd), who, 1);
        vm.expectRevert(no);
        wallet.execute(address(usd), 0, "");
        vm.stopPrank();
    }

    function test_owner_can_take_out_what_withdraw_cannot() public {
        OddToken odd = new OddToken();
        odd.mint(address(wallet), 7);
        vm.startPrank(owner);
        vm.expectRevert(AgentWallet.TransferFailed.selector);
        wallet.withdraw(address(odd), owner, 7);
        wallet.execute(address(odd), 0, abi.encodeCall(Token.transfer, (owner, 7)));
        assertEq(odd.balanceOf(owner), 7);
        vm.expectRevert(AgentWallet.TransferFailed.selector);
        wallet.execute(address(odd), 0, abi.encodeCall(Token.transfer, (owner, 1)));
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        wallet.execute(address(wallet), 0, "");
        vm.stopPrank();
    }

    function test_wallet_address_depends_on_its_owner_alone() public {
        uint256 state = vm.snapshotState();
        vm.prank(shop);
        address first = factory.create();
        vm.revertToState(state);
        vm.prank(agent);
        factory.create();
        vm.prank(shop);
        assertEq(factory.create(), first);
    }

    /// The agent and the guard's key in one pair of hands: the day's limit still holds.
    function testFuzz_stolen_agent_and_guard_never_pass_the_daily_limit(uint128[8] memory amounts) public {
        for (uint256 i; i < amounts.length; ++i) {
            uint256 amount = bound(amounts[i], 1, ONE * 2);
            bytes memory sig = signAs(guardKey, agent, address(usd), shop, amount, wallet.nonce());
            vm.prank(agent);
            try wallet.pay(address(usd), shop, amount, deadline, sig) {} catch {}
        }
        assertLe(usd.balanceOf(shop), DAY);
        assertEq(usd.balanceOf(shop) + wallet.leftToday(address(usd)), DAY);
    }

    function testFuzz_wrong_key_never_works(uint256 key) public {
        key = bound(key, 1, 1e70);
        vm.assume(key != guardKey);
        bytes memory sig = signAs(key, agent, address(usd), shop, 1, 0);
        vm.expectRevert(AgentWallet.BadGuardSignature.selector);
        vm.prank(agent);
        wallet.pay(address(usd), shop, 1, deadline, sig);
    }
}
