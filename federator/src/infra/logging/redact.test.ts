import { redactArgument, redactText } from './redact';

describe('redactText', () => {
  it.each([
    ['https://example.quiknode.pro/0123456789abcdef0123456789abcdef/', 'https://example.quiknode.pro/[redacted]'],
    ['https://arbitrum-mainnet.infura.io/v3/0123456789abcdef', 'https://arbitrum-mainnet.infura.io/[redacted]'],
    ['https://rpc.example.org/?apikey=secret', 'https://rpc.example.org/[redacted]'],
    ['https://user:secret@rpc.example.org', 'https://rpc.example.org/[redacted]'],
    ['http://node:8545/path#fragment', 'http://node:8545/[redacted]'],
  ])('cuts %s back to its host', (url, expected) => {
    expect(redactText(`request to ${url} failed, reason: getaddrinfo EAI_AGAIN`)).toBe(
      `request to ${expected} failed, reason: getaddrinfo EAI_AGAIN`,
    );
  });

  it('leaves a URL that is only a host as it is', () => {
    expect(redactText('listening at https://rpc.example.org and http://localhost:8545/')).toBe(
      'listening at https://rpc.example.org and http://localhost:8545',
    );
  });

  it('redacts every URL in a text, not only the first', () => {
    expect(redactText('a https://one.example/k1 b https://two.example/k2')).toBe(
      'a https://one.example/[redacted] b https://two.example/[redacted]',
    );
  });

  it('blanks a URL it cannot parse rather than letting it through', () => {
    expect(redactText('see http://[not-a-host/secret')).toBe('see [redacted url]');
  });

  it.each([
    ["headers: { 'x-api-key': 's3cr3t' }", "headers: { 'x-api-key': '[redacted]' }"],
    ['"Authorization":"Bearer-abc"', '"Authorization":"[redacted]"'],
    ['apiKey=abc123 next', 'apiKey=[redacted] next'],
  ])('blanks the credential in %s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it('leaves ordinary text alone', () => {
    const text = 'Transfer 0xabc moves 150 of htrTOKEN; 3 of 4 signatures collected.';
    expect(redactText(text)).toBe(text);
  });
});

describe('redactArgument', () => {
  it('passes values that cannot carry a secret through untouched', () => {
    for (const value of [42, 10n, true, undefined, null]) {
      expect(redactArgument(value)).toBe(value);
    }
  });

  it('redacts a string argument', () => {
    expect(redactArgument('https://rpc.example.org/key')).toBe('https://rpc.example.org/[redacted]');
  });

  it('renders an error with its message and stack, minus the URL', () => {
    const error = new Error('request to https://example.quiknode.pro/0123456789abcdef/ failed');

    const rendered = String(redactArgument(error));
    expect(rendered).toContain('request to https://example.quiknode.pro/[redacted] failed');
    expect(rendered).toContain('redact.test.ts');
    expect(rendered).not.toContain('0123456789abcdef');
  });

  it('reaches a URL nested inside the error', () => {
    const inner = Object.assign(new Error('fetch failed'), {
      config: { url: 'https://rpc.example.org/v2/deadbeefkey', headers: { 'x-api-key': 'topsecret' } },
    });
    const outer = Object.assign(new Error('could not send'), { innerError: inner, cause: inner });

    const rendered = String(redactArgument(outer));
    expect(rendered).not.toContain('deadbeefkey');
    expect(rendered).not.toContain('topsecret');
    expect(rendered).toContain('https://rpc.example.org/[redacted]');
  });

  it('renders a plain object, so a receipt is still readable', () => {
    expect(redactArgument({ status: false, transactionHash: '0xabc' })).toBe(
      "{ status: false, transactionHash: '0xabc' }",
    );
  });
});
