import type { CliContext } from "../src/cli/shared.js";

/** Identity color functions: output under test reads as plain text. */
export const plainColors: CliContext["colors"] = {
  banner: (text) => text,
  subtitle: (text) => text,
  section: (text) => text,
  bullet: (text) => text,
  command: (text) => text,
  option: (text) => text,
  argument: (text) => text,
  description: (text) => text,
  muted: (text) => text,
  accent: (text) => text,
};

/**
 * A CliContext holding only the members a test stubs. The commands under test read no others,
 * so the rest stay absent rather than faked.
 */
export function cliContext(stubs: Partial<CliContext>): CliContext {
  return stubs as CliContext;
}
