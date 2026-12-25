// The site's public origin, checked the same way by the server and the build.

/**
 * @param {unknown} value such as "https://marque.example", without a path or a final slash
 * @param {string} name what to call it in the error
 * @returns {string} the same value
 */
export function exactOrigin(value, name) {
  if (typeof value !== "string" || !URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol) || new URL(value).origin !== value) {
    throw new TypeError(`site: ${name} must be an exact origin, such as https://marque.example`);
  }
  return value;
}

/** Whether only this machine can reach a server that listens on `host`. */
export const isLoopback = host => host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
