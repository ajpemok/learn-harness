import { Agent, type AgentOptions } from "@earendil-works/pi-agent-core";
import { withWritingGuidance } from "./writing-guidance.ts";
import { ANTIGRAVITY_PROVIDER } from "./antigravity/constants.ts";
import { createAcpFrontendAgent, type AcpFrontendOptions } from "./antigravity/acp-agent.ts";

/** Construct the runtime before binding application observers or queue owners.
 * The same public Pi Agent hooks (request preparation, tool policies, turn
 * completion) apply to the native ACP frontend at observable boundaries.
 * All other providers retain Pi's own loop and subscription semantics. */
export function createAppAgent(options: AgentOptions, acpOptions?: AcpFrontendOptions): Agent {
	const initialState = options.initialState;
	if (initialState?.model?.provider !== ANTIGRAVITY_PROVIDER) return new Agent(options);

	// Native ACP bypasses the Pi stream that adds writing guidance to other requests.
	const systemPrompt = withWritingGuidance(initialState.systemPrompt ?? "");
	return createAcpFrontendAgent(new Agent({ ...options, initialState: { ...initialState, systemPrompt } }), acpOptions);
}
