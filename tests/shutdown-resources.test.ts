import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAcpFrontendAgent } from "../src/agent/antigravity/acp-agent.ts";
import { rejectAntigravityStream } from "../src/agent/antigravity/provider.ts";
import { modelFromAntigravityOffer } from "../src/agent/antigravity/catalog.ts";
import { createLocalSttModel } from "../src/server/local-stt/model.ts";
import { createLocalTranscriber } from "../src/server/local-stt/runtime.ts";
import { registerServerShutdown } from "../src/server/shutdown.ts";

// Answer setup and leave the prompt pending until the host stops the child.
const cli = `
	require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
		const { id, method } = JSON.parse(line);
		if (method === "initialize" || method === "session/new") {
			const result = method === "initialize"
				? { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.28" } }
				: { sessionId: "fixture", configOptions: [{ id: "model", type: "select", currentValue: "fixture", options: [{ value: "fixture", name: "Fixture" }] }] };
			console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
		}
	});
	setInterval(() => {}, 1000);
`;

test("shutdown ends a live ACP prompt, Parakeet inference and a pending model download", { timeout: 15_000 }, async (t) => {
	registerServerShutdown();
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-drain-"));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const children: ChildProcess[] = [];
	t.after(() => { for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); });
	const model = modelFromAntigravityOffer({ id: "fixture", name: "Fixture" });
	const sent = Promise.withResolvers<void>();
	const agent = createAcpFrontendAgent(new Agent({ streamFn: rejectAntigravityStream, initialState: { model, thinkingLevel: "off" } }), {
		runAcp: (_args, { cwd }) => {
			const child = spawn(process.execPath, ["-e", cli], { cwd, windowsHide: true });
			children.push(child);
			return child;
		},
		onPromptDispatched: () => sent.resolve(),
	});
	const prompt = agent.prompt("Wait");
	await Promise.race([sent.promise, prompt.then(() => assert.fail("The ACP prompt ended before shutdown"))]);

	const transcriber = createLocalTranscriber({
		forkImpl: () => {
			const child = spawn(process.execPath, ["-e", "process.on('message', () => {})"], {
				stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
			});
			children.push(child);
			return child;
		},
	});
	const clip = () => transcriber.transcribe(directory, new Uint8Array(2), new AbortController().signal);
	const inference = assert.rejects(clip(), /stopped/);
	const download = createLocalSttModel({
		dir: path.join(directory, "model"),
		spec: { id: "fixture", label: "Fixture", repo: "fixture", revision: "fixture", files: [{ name: "tokens.txt", size: 1, sha256: "" }] },
		fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
			const signal = options!.signal!;
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		}),
	});
	const pending = assert.rejects(download.download(), /Download cancelled/);
	const exits = children.map(child => once(child, "close"));
	process.emit("SIGTERM", "SIGTERM");
	await Promise.all([prompt, inference, pending, ...exits]);
	assert.equal(children.length, 2);
	assert.deepEqual(fs.readdirSync(directory), []);
	await assert.rejects(agent.prompt("Late"), /shutting down/);
	await assert.rejects(clip(), /stopping/);
	await assert.rejects(download.download(), /Download cancelled/);
	assert.equal(children.length, 2);
});
