import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { AcpClient } from "../src/agent/antigravity/acp-client.ts";
import { stopAntigravity } from "../src/agent/antigravity/shutdown.ts";

// A child that ignores SIGTERM and records every signal it is sent, so the
// assertion depends on the client's own shutdown listener, not on an agent run.
function stubbornChild() {
	const signals: NodeJS.Signals[] = [];
	const child = Object.assign(new EventEmitter(), {
		pid: 4242,
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: (signal: NodeJS.Signals = "SIGTERM") => { signals.push(signal); return true; },
	});
	return { child: child as unknown as ChildProcessWithoutNullStreams, signals };
}

test("server shutdown sends SIGKILL to a live agy child that ignores SIGTERM", () => {
	const { child, signals } = stubbornChild();
	const client = new AcpClient(child);
	assert.equal(signals.length, 0);
	stopAntigravity();
	assert.ok(client.isClosed);
	assert.ok(signals.includes("SIGKILL"), `signals sent: ${signals.join(", ") || "none"}`);
});

test("a client created after shutdown kills its child at once", () => {
	const { child, signals } = stubbornChild();
	new AcpClient(child);
	assert.ok(signals.includes("SIGKILL"));
});
