// SPDX-License-Identifier: MIT
pragma solidity >=0.8.20 <0.9.0;

import {Sponge} from "./Sponge.sol";

library SHAKE128 {
    uint256 internal constant RATE = 168;
    uint256 internal constant ROUNDS = 24;
    uint8 internal constant PAD_BYTE = 0x1F;

    function init() internal pure returns (Sponge.State memory) {
        return Sponge.init(RATE, ROUNDS);
    }

    function absorb(Sponge.State memory s, bytes memory data) internal pure returns (Sponge.State memory) {
        return Sponge.absorb(s, data);
    }

    function finalize(Sponge.State memory s) internal pure returns (Sponge.State memory) {
        return Sponge.finalize(s, PAD_BYTE);
    }

    function squeeze(Sponge.State memory s, uint256 outLen) internal pure returns (Sponge.State memory, bytes memory out) {
        return Sponge.squeeze(s, outLen);
    }

    function hash(bytes memory data, uint256 outLen) internal pure returns (bytes memory out) {
        Sponge.State memory s = init();
        s = absorb(s, data);
        s = finalize(s);
        (s, out) = squeeze(s, outLen);
    }
}
