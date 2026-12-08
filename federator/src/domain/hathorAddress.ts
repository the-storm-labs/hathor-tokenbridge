import { Address, Network } from '@hathor/wallet-lib';

/**
 * Whether a string is an address on the given Hathor network: base58, right length, right
 * checksum, and one of that network's version bytes.
 *
 * The EVM side accepts any string as a transfer's Hathor destination, so this is the first point
 * at which a destination nobody can be paid at is recognised as such - before a transaction is
 * built around it.
 */
export function isValidHathorAddress(address: string, network: string): boolean {
  try {
    return new Address(address, { network: new Network(network) }).isValid();
  } catch {
    return false;
  }
}
