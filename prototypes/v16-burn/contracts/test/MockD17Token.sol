// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface ID17TokenGateLaunch {
    function tradingOpen() external view returns (bool);
}

/// @notice Test-only copy of D17Token's transfer, burn and trading-gate rules (contracts/contracts/D17Token.sol),
/// without metadata. Before trading opens only the launch moves or burns tokens; trading opens when the launch
/// says so. D17Token's one other pre-open exception (the liquidity vault sending to the V2 pair) is here a list of
/// sender-to-receiver moves the owner lets through (configurePoolException), so the tests can point it at today's
/// move, or at the hook's: the vault sending to the hook, and the hook sending into Uniswap's PoolManager.
contract MockD17Token {
    string public constant name = "Mock D17 Launch Token";
    string public constant symbol = "MD17";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    address public owner;
    address public launch;
    bool public tradingGateConfigured;
    bool public mintingClosed;
    mapping(address => mapping(address => bool)) public poolException;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor() {
        owner = msg.sender;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "NOT_OWNER");
        _;
    }

    function configureTradingGate(address launch_) external onlyOwner {
        require(!tradingGateConfigured, "TRADING_GATE_CONFIGURED");
        require(launch_.code.length > 0, "LAUNCH_NO_CODE");
        launch = launch_;
        tradingGateConfigured = true;
    }

    /// @notice Test-only: D17Token's vault-to-pair exception, pointed at `from` sending to `to` (one more move each call).
    function configurePoolException(address from, address to) external onlyOwner {
        require(from != address(0) && to != address(0), "ZERO");
        poolException[from][to] = true;
    }

    function tradingOpen() external view returns (bool) {
        return _launchTradingOpen();
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= amount, "ALLOWANCE");
            unchecked {
                allowance[from][msg.sender] = allowed - amount;
            }
        }
        _transfer(from, to, amount);
        return true;
    }

    /// @notice As D17Token.burn: the launch before the open, any holder after it.
    function burn(uint256 amount) external {
        require(msg.sender == launch || _launchTradingOpen(), "BURN_BEFORE_OPEN");
        require(balanceOf[msg.sender] >= amount, "BALANCE");
        unchecked {
            balanceOf[msg.sender] -= amount;
            totalSupply -= amount;
        }
        emit Transfer(msg.sender, address(0), amount);
    }

    function mint(address to, uint256 amount) external onlyOwner {
        require(!mintingClosed, "MINTING_CLOSED");
        require(to != address(0), "TO_ZERO");
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function closeMinting() external onlyOwner {
        mintingClosed = true;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        require(to != address(0), "TO_ZERO");
        require(_transferAllowedBeforeOpen(from, to), "TRADING_CLOSED");
        require(balanceOf[from] >= amount, "BALANCE");
        unchecked {
            balanceOf[from] -= amount;
            balanceOf[to] += amount;
        }
        emit Transfer(from, to, amount);
    }

    function _transferAllowedBeforeOpen(address from, address to) private view returns (bool) {
        if (!tradingGateConfigured) return false;
        if (from == launch) return true;
        if (poolException[from][to]) return true;
        return _launchTradingOpen();
    }

    function _launchTradingOpen() private view returns (bool) {
        if (!tradingGateConfigured) return false;
        try ID17TokenGateLaunch(launch).tradingOpen() returns (bool open) {
            return open;
        } catch {
            return false;
        }
    }
}
