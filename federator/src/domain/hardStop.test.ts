import { describeHardStop, exceededHardStop, hardStopLimitFor } from './hardStop';

const HTR = { hathorToken: '00', evmTokenContract: '0xE3f0Ae350EE09657933CD8202A4dd563c5af941F' };
const USDC = { hathorToken: 'hUSDCuid', evmTokenContract: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' };
const OTHER = { hathorToken: 'otheruid', evmTokenContract: '0x0000000000000000000000000000000000000001' };

describe('hard stop', () => {
  it('caps HTR at 400,000 by its Hathor uid, whatever the EVM side token', () => {
    expect(hardStopLimitFor(HTR)).toEqual({ symbol: 'HTR', maxHathorAmount: 40_000_000n });
    expect(hardStopLimitFor({ ...HTR, evmTokenContract: '0xTestnetSideToken' })?.symbol).toBe('HTR');
  });

  it('caps USDC at 1,000 by its Arbitrum contract, in any letter case', () => {
    expect(hardStopLimitFor(USDC)).toEqual({ symbol: 'USDC', maxHathorAmount: 100_000n });
    expect(
      hardStopLimitFor({ ...USDC, evmTokenContract: USDC.evmTokenContract.toUpperCase().replace('0X', '0x') })?.symbol,
    ).toBe('USDC');
  });

  it('allows the limit itself and refuses one hundredth above it', () => {
    expect(exceededHardStop(HTR, 40_000_000n)).toBeUndefined();
    expect(exceededHardStop(HTR, 40_000_001n)?.symbol).toBe('HTR');
    expect(exceededHardStop(USDC, 100_000n)).toBeUndefined();
    expect(exceededHardStop(USDC, 100_001n)?.symbol).toBe('USDC');
  });

  it('leaves other tokens alone', () => {
    expect(hardStopLimitFor(OTHER)).toBeUndefined();
    expect(exceededHardStop(OTHER, 10n ** 30n)).toBeUndefined();
  });

  it('describes the limit in whole tokens', () => {
    expect(describeHardStop({ symbol: 'HTR', maxHathorAmount: 40_000_000n })).toBe('400000 HTR');
  });
});
