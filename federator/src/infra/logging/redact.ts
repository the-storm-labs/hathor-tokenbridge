import { inspect } from 'node:util';

/**
 * Keeps credentials out of the log.
 *
 * The federator talks to its nodes over URLs that carry the access key in the path or the query,
 * and the libraries it uses put the full URL into the errors they raise - so any network failure
 * would otherwise write the key to disk and to wherever the log is shipped. What matters for
 * diagnosis is which host was being talked to, and that is all that is kept.
 */

const URL_PATTERN = /\bhttps?:\/\/[^\s"'`<>\\)\]}]+/gi;

/** `x-api-key: value`, `"Authorization": "value"`, `apiKey=value` - as headers or config are printed. */
const CREDENTIAL_PATTERN = /((?:x-api-key|authorization|api[-_]?key)["']?\s*[:=]\s*["']?)([^\s"',}]+)/gi;

function redactUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '[redacted url]';
  }
  const origin = `${parsed.protocol}//${parsed.host}`;
  const bare = (parsed.pathname === '/' || parsed.pathname === '') && parsed.search === '' && parsed.hash === '';
  return bare && parsed.username === '' && parsed.password === '' ? origin : `${origin}/[redacted]`;
}

/** A string with every URL cut back to its host, and every credential-looking value blanked. */
export function redactText(text: string): string {
  return text.replace(URL_PATTERN, redactUrl).replace(CREDENTIAL_PATTERN, '$1[redacted]');
}

/**
 * One log argument, safe to hand to the appenders.
 *
 * Objects - errors above all - are rendered here rather than left to the logging library: an error
 * carries its URL in the message, the stack, and often again in a nested cause or request config,
 * and the only place all of those are in reach is the rendered text.
 */
export function redactArgument(argument: unknown): unknown {
  if (typeof argument === 'string') {
    return redactText(argument);
  }
  if (argument === null || typeof argument !== 'object') {
    return argument;
  }
  return redactText(inspect(argument, { depth: 4 }));
}
