/**
 * Shared error-formatting utilities — the one unknown → message formatter
 * for catch blocks across the package.
 *
 * @module errors
 */

/** Extract a human-readable message from an unknown thrown value. */
export function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
