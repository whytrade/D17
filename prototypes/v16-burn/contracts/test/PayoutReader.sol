// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IReadHook {
    function burn(uint256 amount, uint256 minOut) external returns (uint256);
    function quoteBurn(uint256 amount) external view returns (uint256);
    function poolEth() external view returns (uint256);
    function holders() external view returns (uint256);
}

interface IReadToken {
    function approve(address spender, uint256 amount) external returns (bool);
}

/// @notice Test-only: a holder contract that reads the hook's views from inside its own burn's ETH payout, as any
/// contract reading quoteBurn on chain (a lender pricing the token, say) would see them at that moment.
contract PayoutReader {
    IReadHook public immutable hook;
    IReadToken public immutable token;
    uint256 public probe;
    uint256 public quoteInside;
    uint256 public poolEthInside;
    uint256 public holdersInside;
    bool private reading;

    constructor(address hook_, address token_) {
        hook = IReadHook(hook_);
        token = IReadToken(token_);
    }

    function burnAndRead(uint256 amount, uint256 probe_) external returns (uint256 out) {
        probe = probe_;
        token.approve(address(hook), amount);
        reading = true;
        out = hook.burn(amount, 0);
        reading = false;
    }

    receive() external payable {
        if (!reading || msg.sender != address(hook)) return;
        quoteInside = hook.quoteBurn(probe);
        poolEthInside = hook.poolEth();
        holdersInside = hook.holders();
    }
}
