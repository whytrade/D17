// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Test-only CREATE2 deployer, like the deterministic deployment proxy on mainnet: deploys `initCode` at
/// CREATE2(this, salt, keccak256(initCode)). The hook's address must carry its hook flags, so its salt is mined first
/// (scripts/mine-salt.mjs). In D17 the liquidity vault would deploy the hook this way (README, "Where it plugs into D17").
/// A constructor's revert is passed on as it is, so a test reads why the deploy at that address failed.
contract Create2Deployer {
    event Deployed(address addr, bytes32 salt);

    function deploy(bytes32 salt, bytes calldata initCode) external returns (address addr) {
        bytes memory code = initCode;
        assembly {
            addr := create2(0, add(code, 32), mload(code), salt)
            if and(iszero(addr), gt(returndatasize(), 0)) {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
        }
        require(addr != address(0), "CREATE2_FAILED");
        emit Deployed(addr, salt);
    }
}
