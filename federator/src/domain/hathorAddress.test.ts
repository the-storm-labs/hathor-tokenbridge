import { isValidHathorAddress } from './hathorAddress';

describe('isValidHathorAddress', () => {
  it('accepts an address of the network', () => {
    expect(isValidHathorAddress('HH5As5aLtzFkcbmbXZmE65wSd22GqPWq2T', 'mainnet')).toBe(true);
  });

  it('refuses an address of another network', () => {
    expect(isValidHathorAddress('WPhehTyNHTPz954CskfuSgLEfuKXbXeK3f', 'mainnet')).toBe(false);
  });

  it.each(['', 'not-an-address', 'HH5As5aLtzFkcbmbXZmE65wSd22GqPWq2U', '0xE23d59ef0c1F63B53234b00a1e1EaBEf822397D2'])(
    'refuses %p',
    (value) => {
      expect(isValidHathorAddress(value, 'mainnet')).toBe(false);
    },
  );

  it('refuses everything on a network it does not know', () => {
    expect(isValidHathorAddress('HH5As5aLtzFkcbmbXZmE65wSd22GqPWq2T', 'nowhere')).toBe(false);
  });
});
