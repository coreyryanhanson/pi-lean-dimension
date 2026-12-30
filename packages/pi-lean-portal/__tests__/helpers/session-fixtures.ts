import { contextKeyFor } from "../../core/shared/context-key.js";
import { sessionManager } from "../../core/shared/session-manager.js";
import type { BrowserSession } from "../../core/shared/session-manager.js";

/** Seed an active session record for tests using production record operations. */
export function seedSession(
	taskId: string,
	pluginName: string,
	contextKey: string = contextKeyFor(taskId, pluginName),
): BrowserSession {
	const existing = sessionManager.getSessionByContextKey(contextKey);
	const session =
		existing ??
		sessionManager.ensureSessionRecord(taskId, pluginName, contextKey);
	session.pluginName = pluginName;
	session.crashed = false;
	if (existing) {
		delete session.currentUrl;
		delete session.currentTitle;
		delete session.origin;
	}
	sessionManager.setActiveSession(taskId, contextKey);
	return session;
}
