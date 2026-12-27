/**
 * Preloaded before every test file (`bunfig.toml`). bird reaches the network only through
 * `fetch`, so replacing it makes the suite unable to send a request: a test that doesn't install
 * its own fake gets this one, which throws. The live tests under `tests/live/` are the exception
 * and run only with `BIRD_LIVE=1`.
 */
if (process.env["BIRD_LIVE"] !== "1") {
  const refuse = (input: Parameters<typeof fetch>[0]): Promise<Response> => {
    const target = input instanceof Request ? input.url : String(input);
    return Promise.reject(new Error(`a test reached for the network: ${new URL(target).host}`));
  };
  globalThis.fetch = Object.assign(refuse, { preconnect: (): void => undefined });
}
