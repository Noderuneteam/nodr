// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {PaymentReceiver} from "../src/PaymentReceiver.sol";

/// Deploys PaymentReceiver with the treasury (a Safe) as its immutable owner.
///
/// Dry run first (no broadcast):
///   TREASURY=0x... forge script script/DeployPaymentReceiver.s.sol --rpc-url <rpc>
/// Then, from a hardware wallet:
///   TREASURY=0x... forge script script/DeployPaymentReceiver.s.sol --rpc-url <rpc> --broadcast --ledger
///
/// After deploying: set PAYMENT_RECEIVER_ADDRESS to the printed address and
/// WATCHER_START_BLOCK to the deployment block.
contract DeployPaymentReceiver is Script {
    function run() external returns (PaymentReceiver receiver) {
        address treasury = vm.envAddress("TREASURY");
        require(treasury != address(0), "TREASURY not set");
        require(treasury.code.length > 0, "TREASURY should be a deployed Safe, not an EOA");

        vm.startBroadcast();
        receiver = new PaymentReceiver(treasury);
        vm.stopBroadcast();

        console.log("PaymentReceiver", address(receiver));
        console.log("owner", receiver.owner());
        console.log("chainId", block.chainid);
        console.log("block", block.number);
    }
}
