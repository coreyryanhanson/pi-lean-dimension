/**
 * `/api bootstrap oauth <domain> <spec>` — agent-driven OAuth2 bootstrap.
 * Composes the research brief and injects it as a follow-up turn; the
 * handler stays out of api-toggle so the toggle module owns only toolset
 * state and registration.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { resolveProvisionedParentDomain } from "./auth.js";
import { guardSafeDomain } from "./command-args.js";
import { listNames } from "./secrets-store.js";

/**
 * The research brief injected via `pi.sendUserMessage(brief, {deliverAs:
 * "followUp"})`, with {domain} / {spec} filled from the command args, plus
 * the conditional provisioned-secrets sentence when the store has names for
 * the domain. Inject-and-exit: the
 * command's entire output is this one message.
 */
function composeBootstrapBrief(
	domain: string,
	spec: string,
	provisionedSecrets?: string[],
): string {
	// Names only (audit rule, same as /api secrets) — lets the agent skip the
	// failed oauth-mint precheck call when credentials are already provisioned.
	const provisionedNote = provisionedSecrets?.length
		? `\nProvisioned secret names for this domain: ${provisionedSecrets.map((n) => `\`${n}\``).join(", ")} — use these store names (pick the ones matching the provider's client-id/secret semantics).`
		: "";
	return `**OAuth2 bootstrap for \`${domain}\` — research then mint.**

Your task: bootstrap OAuth2 access for the API at domain \`${domain}\`. The
user has pointed you at the provider's documentation as the starting source.
Learn mode is on — you'll need it to author the
guide afterwards.

**Step 1 — Research.** Read \`${spec}\` (a URL or file path; if it references
other pages or files, follow them as needed). From the docs, determine:

- the OAuth2 **grant type** this provider expects for a read-only CLI client
  (\`client_credentials\` or \`authorization_code\`),
- the **token URL** (the endpoint that exchanges credentials/codes for
  tokens),
- the **authorize URL** (authorization_code only),
- the **scopes** the provider defines and what each one grants — you'll
  offer these to the user as a selectable list with short descriptions, so
  research what each scope means, not just its name. Request the narrowest
  set that covers read operations: prefer a read-only variant
  (\`*:readonly\` or equivalent) when one exists, omit write-only scopes
  entirely, and include a write-capable scope only when no read-only
  variant grants the needed access — and say so in that scope's
  description.

**Step 2 — Mint.** Call the \`oauth-mint\` tool with what you found: \`domain\`,
\`grant\`, \`tokenUrl\`, \`authorizeUrl\` (auth-code only), \`clientId\` and
optional \`clientSecret\` as **secrets-store names** (never literal values —
if the needed names aren't provisioned, the tool will tell you and the user
will provision via \`/api secrets ${domain} <secret>\`), the optional
\`tokenEndpointAuthMethod\` (\`client_secret_post\` is the default; some
providers require \`client_secret_basic\` — research which), and \`scopes\` as
\`{name, description}\` pairs for the human to pick from.${provisionedNote}

**Boundaries.** Do not fetch or mint anything yourself — \`oauth-mint\`
performs the consent flow with the user. Do not author the guide yet; that
comes after a successful mint. If the user cancels a prompt, stop and ask them how to proceed — never
auto-re-prompt a human who just declined. Ask the user to re-run the
interactive wizard: \`/api oauth init ${domain}\`.
Before calling \`oauth-mint\`,
**verify that both the authorize URL and the token URL belong to
\`${domain}\`'s provider** — the token URL is where the client secret is sent,
so if the docs point either endpoint somewhere that doesn't match, stop and
ask the user rather than proceeding. (The tool also asks the human to
confirm the token URL before the exchange — that check is yours, this is a
second pair of eyes, not a substitute.)

When the mint succeeds, report the granted scopes and store domain to the
user.`;
}

/**
 * `/api bootstrap oauth <domain> <spec>` — inject-and-exit.
 * Hooks close over the toolsets created in initApiToggle.
 */
export async function handleBootstrapOauth(
	domain: string,
	spec: string,
	hooks: { learnEnabled: () => boolean; enableLearn: () => boolean },
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
): Promise<void> {
	// The downstream oauth-mint prompts all need ctx.hasUI, so injecting a
	// brief into a headless session would dead-end at the first prompt.
	if (!ctx.hasUI) {
		ctx.ui.notify(
			"/api bootstrap requires an interactive session — the downstream oauth-mint prompts need one. " +
				"Use the headless flags instead: /api oauth init <grant> <domain> --token-url=<tokenUrl>",
			"warning",
		);
		return;
	}

	if (guardSafeDomain(ctx, domain) === undefined) return;
	if (!spec.trim()) {
		ctx.ui.notify(
			"Missing <spec> — usage: /api bootstrap oauth <domain> <spec> (quote <spec> when it contains spaces).",
			"warning",
		);
		return;
	}

	// Auto-enable learn when off (same as the user running /api learn); a
	// refused enable (allowlist focus) leaves learn off and returns after the
	// hook's own refusal notify.
	if (!hooks.learnEnabled()) {
		if (!hooks.enableLearn()) return;
		// A mode flip the user didn't ask for must not be silent (inject-and-exit
		// otherwise produces no output).
		ctx.ui.notify(
			"📖 Learn mode enabled (bootstrap needs api-learn to author the guide afterwards).",
			"info",
		);
	}

	const brief = composeBootstrapBrief(
		domain,
		spec,
		// Parent-domain normalization shared with probe/oauth-mint store
		// resolution — names only, never values.
		listNames(resolveProvisionedParentDomain(domain)),
	);
	pi.sendUserMessage(brief, { deliverAs: "followUp" });
}
