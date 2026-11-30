// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IHookOpen {
    function open() external payable;
}

/// @notice Test-only stand-in for D17Launch (and, where a test says so, for D17's liquidity vault, the address that
/// creates the pool). As in D17Launch, trading is open when the launch's own flag says so (D17Launch.tradingOpen()
/// returns liquidityPoolCreated), not when the hook has opened.
/// - openPool(): D17's order today: the pool first, then trading counted open (markLiquidityPoolCreated), in one
///   transaction. The hook's send into Uniswap then needs the token's pre-open exception.
/// - openTradingThenPool(): the flag first, then the pool, in one transaction: needs no exception.
/// - openPoolThen(): D17's order, then a call to anything, in one transaction (whoever opens the pool trades first).
/// The controller (the test) can make it call anything, as a real launch or vault would at finalization.
contract MockLaunch {
    address public immutable controller;
    address public hook;
    bool public tradingOpen;

    constructor() {
        controller = msg.sender;
    }

    modifier onlyController() {
        require(msg.sender == controller, "NOT_CONTROLLER");
        _;
    }

    function setHook(address hook_) external onlyController {
        require(hook == address(0), "SET");
        hook = hook_;
    }

    function openPool() external payable onlyController {
        IHookOpen(hook).open{value: msg.value}();
        tradingOpen = true;
    }

    function openTradingThenPool() external payable onlyController {
        tradingOpen = true;
        IHookOpen(hook).open{value: msg.value}();
    }

    /// @notice D17's order, then `target` is called with `data` in the same transaction. D17's liquidity vault opens the
    /// pool for any caller (createOfficialPool has no caller check), so a contract can open it and trade right after.
    function openPoolThen(address target, bytes calldata data) external payable onlyController {
        IHookOpen(hook).open{value: msg.value}();
        tradingOpen = true;
        (bool ok, bytes memory r) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(r, 32), mload(r))
            }
        }
    }

    /// @notice Test-only: counts trading as open without opening a hook (for the hookless reference pools, and for a
    /// separate vault stand-in that opens the hook).
    function openTrading() external onlyController {
        tradingOpen = true;
    }

    function exec(address target, bytes calldata data) external payable onlyController returns (bytes memory r) {
        bool ok;
        (ok, r) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(r, 32), mload(r))
            }
        }
    }

    receive() external payable {}
}
