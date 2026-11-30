// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {V4Router} from "@uniswap/v4-periphery/src/V4Router.sol";
import {ReentrancyLock} from "@uniswap/v4-periphery/src/base/ReentrancyLock.sol";
// v4-periphery builds against its own copy of v4-core (same 1.0.2 sources); use its types here.
import {IPoolManager} from "@uniswap/v4-periphery/lib/v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "@uniswap/v4-periphery/lib/v4-core/src/types/Currency.sol";

interface IERC20TransferFrom {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @notice Uniswap's V4Router (v4-periphery 1.0.3), the V4 swap code the Universal Router runs, made concrete
/// the way v4-periphery's own MockV4Router does: the caller pays with a plain ERC20 approval instead of Permit2.
/// It hardcodes the price limit to the end of the price range, as the Universal Router does.
contract TestV4Router is V4Router, ReentrancyLock {
    constructor(IPoolManager poolManager_) V4Router(poolManager_) {}

    function executeActions(bytes calldata params) external payable isNotLocked {
        _executeActions(params);
    }

    function _pay(Currency token, address payer, uint256 amount) internal override {
        require(IERC20TransferFrom(Currency.unwrap(token)).transferFrom(payer, address(poolManager), amount), "PAY");
    }

    function msgSender() public view override returns (address) {
        return _getLocker();
    }

    receive() external payable {}
}
