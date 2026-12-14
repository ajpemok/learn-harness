# Context, caching, and costs

Click the context/cost row beneath the composer to open **Session stats**. The context measurement, cache-hit rate, and dollar estimate answer different questions; none is a provider invoice or a guarantee about the next request.

## Conversation meter

The numerator is the latest qualifying completed conversation response's native Pi **input + output + cache read + cache write** tokens. Reasoning is already included in output. Partial updates, errors, aborts, invalid counts, and all-zero usage do not replace the last measurement. Summarizer usage never supplies this meter.

Antigravity is the exception: ACP prompt usage can be cumulative across many tool steps. Its numerator uses the separately reported `usage_update.used` context occupancy, recorded as optional `cliContextUsed` message metadata. Cumulative usage remains intact for accounting. An absent or invalid occupancy report does not supply a new measurement, including on older saved records.

The denominator follows the selected model's catalog limit. Custom models use their pinned/reported/fallback budget. Claude Code and Antigravity instead use a valid CLI-reported effective budget for this session's matching model, which may be lower because of CLI auto-compaction. Missing limits remain unknown, not invented.

Changing models keeps the numerator but does not borrow another model's CLI budget. Successful compaction invalidates earlier measurements: `? / maximum` remains until a new qualifying response; CLI budget metadata is invalidated too.

### Observed cache-hit rate

Expanded Session stats shows **Cache hit rate** only after positive cache reads are recorded and inputs are valid. It is a session-wide, prompt-token-weighted ratio, not an average of per-call percentages:

```text
sum(cache read) / sum(fresh input + cache read + cache write)
```

Output is excluded; one-hour writes are a subset of writes and are not counted twice. Missing cache counts mean no recorded reuse, not proven misses. This describes observed usage, not cache warmth, future hits, savings, or retention duration. See [`sessionCacheHitRate`](../src/core/prices.ts).

### Cold Cache Turns and Cache Refreshes

Expanded Session stats shows three further rows below **Cache hit rate**. The server derives them from the turn log in [`sessionCost`](../src/core/prices.ts). Each row has its own visibility rule, so each can appear without the cache hit rate row and the cache hit rate row can appear without them.

The fold reads the log in order and sorts it into four kinds of entry. A refresh entry has `kind: "cache-refresh"` and records one call that replays the session's last request to keep the provider's prompt cache alive. A compaction attempt entry has `kind: "compaction-attempt"` and records the billed calls of a compaction that saved no marker, or of a cached-prefix reply that another model served; see [Compaction Summary Requests](#compaction-summary-requests). A compaction entry belongs to a compaction marker. Every other entry is a real turn.

**Cold cache turns** reads `cold of eligible`. A real turn is eligible when all of the following hold:

- It is not the first real turn.
- It uses the same model as the previous real turn.
- No compaction entry sits between the previous real turn and it.
- Its first call reports fresh input, cache reads and cache writes as valid counts.
- An earlier real turn recorded a finite cache read or cache write above zero. Cache activity in a compaction, compaction attempt or refresh entry does not count.

An eligible turn is cold when its first call read nothing from the cache. Refresh and compaction attempt entries between two real turns do not affect eligibility. The row appears once a session has an eligible turn.

**Extra cost** estimates what the cold turns cost beyond a warm start. For each cold turn, the shared prompt is the smaller of the previous real turn's last request and this turn's first request, each counted as fresh input plus cache reads plus cache writes. The fold reprices the first call as if the shared prompt had been read from the cache. Those tokens come out of cache writes first and then out of fresh input, and the one-hour write share shrinks in proportion. The extra cost is the actual price minus that price, and never below zero. The row appears when at least one cold turn exists and every cold turn could be priced. The value starts with `~` because it is an estimate, for example `~$0.1234` on direct API turns and `~$0.1234 at API rates` on subscription and CLI turns.

A cold turn stays counted but has no extra cost in any of these cases, and the row is then hidden:

- The previous real turn has no calls.
- The previous real turn's last request is missing its fresh input, cache read or cache write count. A missing count is unknown, not zero.
- A count used in the calculation is not a whole number. This covers the three counts of the previous request and the fresh input, cache read, cache write and one-hour write counts of the cold first call. With whole numbers the repriced call has exactly the same prompt total as the actual call, so both prices use the same rate tier.
- Neither the ordinary pricer nor the API-rate pricer can price both versions of the first call.

Subscription and CLI models have no API dollar estimate. For this row only, the fold prices them at the same model id under the API provider: ChatGPT as OpenAI, Claude Code as Anthropic and Grok as xAI. The row then reads `at API rates`. GitHub Copilot and custom providers have no such mapping. A mapped id that is missing from the catalogue stays unpriced. This estimate does not change the session total, the unpriced count or the subscription labels.

Claude Code records short names such as `opus`, `sonnet`, `haiku` and `fable`. When the recorded name is not an Anthropic catalogue id, the fold reads it as a family name and uses the newest Anthropic catalogue model of that family. Only ids shaped `claude-<family>-<major>` or `claude-<family>-<major>-<minor>` count, so dated ids are skipped, and a missing minor version counts as 0. The highest major and minor pair wins. A family with no matching id stays unpriced. The CLI may run an older model than the newest one in the catalogue, so this estimate can be wrong.

**Cache refreshes** reads the number of refresh entries and, when all are priced, their summed cost. Priced refresh and compaction attempt entries add to the session total, and the total shows dollars when at least one real turn, refresh entry or compaction attempt entry is priced. Neither kind counts as a turn, an unpriced turn or subscription usage, and both are left out of the cache hit rate, the context meter and the Turns list. Compaction attempt entries have no row of their own and never count toward **Cache refreshes**.

**Cold cache turns** and **Cache refreshes** report recorded usage. **Extra cost** is a counterfactual estimate, not a recorded charge. On subscription and CLI turns it uses API rates although no API charge was recorded. A cold first call can have causes other than cache expiry, such as a changed system prompt or tool list, or a request routed to another provider server. The extra cost assumes the whole shared prompt was reusable, so it can overstate what a warm cache would have saved. Subscription and CLI providers can also report a cache counter they did not measure as zero, so a turn can count as cold when it was not. The **Cache refreshes** amount is the recorded cost of the refresh calls and has no `~`.

## Prompt-cache retention

Under **Settings → Agent → Models → Show advanced settings**, each Strong/Cheap/Vision slot has a **Cache** dropdown. Hiding advanced settings does not reset it.

| Choice | Request behavior |
| --- | --- |
| Pi default | Leave `cacheRetention` unset, preserving Pi behavior, including `PI_CACHE_RETENTION=long` where honored. |
| Don’t request caching | Pass Pi's `none` preference; providers may still cache automatically. |
| Short retention | Pass Pi's `short` preference. |
| Long retention | Pass Pi's `long` preference; cache writes may cost more. |

These are **provider-dependent preferences**, not fixed-duration or cache-hit promises. Some adapters ignore them, subscription transports may omit them, and custom endpoints may reject unsupported parameters. LearnHarness does not retry with a different preference.

Sessions inherit Strong's retention preference while keeping their own model choices. Background roles inherit their assigned slot's preference, even with a model override. A compaction summary sent on the conversation's cached prefix uses the conversation preference. A compaction summary sent as text uses `none`; see [Compaction Summary Requests](#compaction-summary-requests). Changes apply at the next model request, including an existing loop, without altering an in-flight call. A session whose last request used another retention is not warmed while idle; see [Idle Cache Policy](#idle-cache-policy). Both comparisons resolve Pi default as Pi does: long when `PI_CACHE_RETENTION=long`, otherwise short. Explicit choices override Pi's retention environment preference; Pi default removes the explicit choice.

For supported Anthropic routes, Short/Long map to five minutes/one hour, with cache writes costing 1.25×/2× ordinary input; reads use discounted cache-read pricing. Longer retention can help across pauses but cost more for a single call or short job. Other providers differ. Consult [Anthropic caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) and [OpenAI caching](https://developers.openai.com/api/docs/guides/prompt-caching) for current mappings/prices.

## Spending

The server uses Pi AI's catalog and public `calculateCost`; the browser receives derived estimates, not a separate rate table. Catalog updates can reprice history without mutating saved usage.

| Route | Meaning |
| --- | --- |
| API providers | Dollar estimates when catalog model and required usage detail are available. |
| Built-in subscription connections | Labelled plan usage through explicit logical provider IDs, not API dollars. |
| [Claude Code](claude-code.md) | CLI tokens retained; dollar costs unpriced. CLI result-line dollar totals are not imported; routing/billing belongs to the CLI. |
| [Antigravity](antigravity-acp.md) | Native ACP prompt usage retained; dollar costs unpriced. Antigravity manages subscription allowances. |
| [Custom/local endpoints](custom-providers.md) | Tokens retained; unknown/unpriced costs, not $0. No rate editor. |

Mixed sessions sum known API estimates and retain subscription/CLI labels. Unpriced turns remain unpriced, not free. Summarizer spending counts under the same rules but does not populate the conversation meter.

Saved input counts are Pi-normalized **fresh input**, disjoint from cache buckets; do not subtract cached reads again. Old records missing a cache-write retention split, or tier-priced multi-call jobs missing per-call detail, stay unpriced where that detail could change the result. They are not reconstructed from aggregates. Flat-rate historical jobs can remain priceable with sufficient counts.

## Compaction and maintainer references

Compaction summarizes older context for future requests; original messages remain stored. The next-request estimate is separate from the displayed last-call measurement: it anchors on reported usage, estimates later messages, and falls back to active-transcript/system-prompt heuristics. Antigravity anchors on context occupancy rather than cumulative tool-turn usage; without occupancy the estimator falls back to an earlier valid anchor or the existing transcript heuristic. The trigger is the smaller of the configured threshold and catalog window minus reserve. Unknown catalog windows use the configured threshold alone; CLI display metadata does not change that trigger.

[`src/core/compaction.ts`](../src/core/compaction.ts) ports cutoff selection and default sizing heuristics from **@earendil-works/pi-coding-agent 1.4.0**, without a coding-agent dependency. It walks backward to an approximate **20,000-token retained tail**, selecting a valid user/assistant boundary and preserving preceding calls when trailing results require them. Text/thinking/tool names/arguments use characters ÷ 4; images get a fixed 1,200-token allowance. Whole messages can overshoot; this is not an exact size guarantee, and encrypted signatures are not measured or stripped.

LearnHarness retains its own educational summary prompt, plan continuity, scheduling, authorization, and persistence. A cut dropping no history does not summarize. Requests include the latest summary once, then the retained transcript; later summaries receive the prior summary once plus newly superseded material. Unresolved cutoffs retain the existing full-history fallback. Output-limit (`length`) summaries fail rather than checkpointing incomplete output.

### Compaction Summary Requests

The session's conversation model writes the summary in one of two ways.
The cut, the kept tail, the marker and its position are the same for both.
The cached-prefix request repeats the conversation's last request, followed by the messages saved since it and one final user message holding the summary instruction.
On a warm cache the provider bills that prefix as a cache read.
On a miss the provider bills the whole context as a cache write, which costs more than the text request, so LearnHarness sends the cached-prefix request only when the conditions below hold.

| Setting | Key | Default | Effect |
| --- | --- | --- | --- |
| Reuse Prompt Cache for Compaction Summaries | `compaction.prefixSummary` | Off | A compaction triggered by context size (the turn-start gate and the settle kick) tries the cached-prefix request. Off, it always sends the text request. |

The switch sits under **Settings → Agent → Context**, below the reasoning estimate switch.
Idle compaction ignores it and always tries the cached-prefix request; see [Idle Cache Policy](#idle-cache-policy).

#### The Captured Request

[`server/last-request.ts`](../src/server/last-request.ts) keeps at most one request per chat: the latest one the teaching agent sent.
Sub-agents, side chats and image preparation are not recorded.
It keeps only requests to the direct Anthropic provider (`anthropic`) on the Anthropic Messages API, the route `cacheReplayRoute` accepts.
A request on any other route deletes the chat's entry, so other API providers, OpenRouter's Claude models, subscription connections, the Claude Code CLI and custom endpoints always use the text request.

The capture runs only while at least one of `compaction.prefixSummary`, `cacheWarming.enabled` and `compaction.idleCompaction` is on.
Each turn decides this once, from the settings it resolves before its compaction gate.
When all three are off, the turn deletes the chat's entry and sends its requests without the capture on every route.
It creates no entry, sweeps nothing, reads no settings and clones no options per request, makes no credential lookup or hash for a capture, and sets no idle timer at settle.
A switch turned on applies from the first request of the next turn.

Each new request deletes the chat's entry before it is handed to the provider stream, so a request that throws at dispatch leaves nothing readable.
At dispatch the capture reads the retention and thinking level the conversation engine applies.
An unset retention setting resolves as Pi resolves it: `long` when `PI_CACHE_RETENTION` is `long`, otherwise `short`.
The entry stores that resolved retention, and every later comparison resolves the current setting the same way.
The capture asks Pi's `getPromptCacheTtlMs` for the cache lifetime of that retention.
With no lifetime (an unknown lifetime, or retention `none`) it keeps nothing for the chat.

The entry keeps these request options, each as a structured clone: `sessionId`, `transport`, `identity`, `maxTokens` and `temperature`.
A request that carries `headers`, `metadata`, `toolChoice`, `samplingParams`, `thinkingBudgets` or `disableContinuation`, or a kept option that cannot be cloned, stores no entry.
The engine supplies authentication, cache retention and reasoning again.
The turn's abort signal, API key, callbacks and agent loop hooks are dropped.

A stored request is pending, and nothing can read it.
It becomes readable only when its reply shows the provider cached the request up to its message breakpoint:

- The reply stops with neither `error` nor `aborted`.
- It reports cache read or cache write tokens.
- Its fresh input is at most 10% of the prompt, where the prompt is fresh input plus cache read plus cache write.
- No other model served it: a reply whose `responseModel` differs from the requested model id does not publish.

Any other reply deletes the entry.
An older reply cannot publish over a newer request.

Each entry is bound to the credential that made it.
At dispatch the capture asks Pi's `Models.getAuth` for the credential it resolves for the provider, and stores a SHA-256 hash of the resolved auth values and provider configuration, never the secret.
The hash sorts the header and configuration keys, so the same credential always gives the same hash.
For Anthropic, Pi resolves a stored credential first, then `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` and the workload identity federation settings, in that order.
A key saved under **Settings → Providers** reaches Pi through the process environment.
When Pi resolves no credential, the entry is never published.
Before a refresh and before a cached-prefix request, the server computes the fingerprint again.
When it differs or cannot be computed, the server deletes the entry and sends nothing, so a learner who replaces the key during a pause is not charged for the old conversation under the new key.
This check and the provider's own credential lookup for the request are separate steps, so a key replaced in the instant between them is not caught.

Each entry also has a generation number, and each new request takes a higher one.
A refresh extends, deletes or reschedules an entry only while the chat's current entry has the generation it replayed.

The capture measures the cache lifetime on a monotonic clock (`performance.now()`), so a wall clock change cannot extend it.
The entry keeps two monotonic send times: the conversation request's (`requestSentAt`) and the last send that used the entry (`sentAt`).
It also records the wall clock time of the last send, for records only.
An entry expires at its last send time plus the cache lifetime.
A successful idle cache refresh moves the last send times to the refresh's and the expiry to the new send time plus the same lifetime.
It never changes the conversation request's send time.
Each entry, pending or readable, has a timer that deletes it when it expires, whether or not a window is open and whether or not another request is sent.
A successful refresh moves that timer with the expiry.
The timer is unref'd, so it never keeps the server process alive.
Replacing, reading after expiry or clearing the entry clears its timer, and server shutdown clears every one.
A draining server sets no timer for a new entry.
A read also deletes an expired entry, every new request deletes all expired entries, and deleting a session deletes its entry.
An idle cache refresh holds its entry from the send until it settles.
The refresh was sent before the expiry, so a hit that returns after the old expiry still extends the entry.
While held, an expired entry is not readable, and the timer, a read and a new request for another session leave it in place.
When the refresh settles, the entry is deleted if it is still expired.

#### When the Cached-Prefix Request Runs

The cached-prefix request runs only when all of these hold:

1. A readable entry exists and came from the session's current model.
2. The resolved retention the engine would apply now is the retention the entry's request used.
3. The thinking level the engine would apply now is the level the entry's request used.
4. Pi's `isCacheWarmingReplayable` accepts the options the engine would send, so the thinking budget cannot change the cached prefix.
5. More than 10 seconds of the cache lifetime remain.
6. Pi's `evaluateCacheWarming` has prices for the model.
7. The saved record's last model-facing assistant message is the entry's reply: the same content blocks, tool call IDs, thinking signatures, stop reason, response ID, start time, API, provider and model.
8. After its leading system message, the entry's request equals the saved record's model-facing projection before that reply, message for message, including content, tool IDs, signatures and image data.
9. The projected messages from that reply onward, plus the instruction, count at most 12 blocks. A tool result counts one for its wrapper, one per content block and one more per image block, because Pi's conversion can wrap the result and move its images. Every other message counts its content blocks, and string content counts one. The instruction counts one. Anthropic looks back about 20 block positions from a cache breakpoint for an earlier entry, and the request moves the breakpoint from the end of the recorded request to the instruction.
10. The appended messages do not add the request's first image block. When the recorded request has no image block and the messages after it have one, counting images inside tool results, a size-triggered compaction sends the text request instead and idle compaction sends nothing.
11. The credential Pi resolves now has the fingerprint the entry stored. Otherwise the server also deletes the entry.

When any condition fails, a size-triggered compaction sends the text request, and idle compaction sends nothing.
The text request serialises the span as labelled text below the summary prompt ([`buildCompactionPrompt`](../src/core/compaction.ts)) and sends it as a one-shot request with `cacheRetention: "none"`, because nothing reads that prompt again.

A question or plugin question that ends a turn leaves its call unanswered in the saved record, because persistence drops the tool acknowledgement.
For an ordinary turn, the model-facing projection supplies a result saying the question was interrupted.
In the cached-prefix request only, a call that the pending-question rules still treat as waiting for the learner gets this result text instead: `This question is still waiting for the learner's answer.`
The recorded request and the projection of ordinary turns do not change.

#### Sending and Validating the Request

Sending the cached-prefix request deletes the chat's entry, whatever the outcome, so a failed attempt is never sent again.
The request goes through the conversation engine, so it carries the shared writing guidance, the conversation's retention preference and its reasoning.
LearnHarness never executes a tool from the reply.
The request has its own deadline: an abort signal fires after 180 seconds.

A cached-prefix reply is usable only when all of these hold:

- Its stop reason is not `error`, `aborted` or `length`, and it has no tool call.
- No other model served it: its `responseModel`, when Pi reports one, is the requested model id.
- Its text, read as CommonMark by `mdast-util-from-markdown` (the parser [`core/content-reader.ts`](../src/core/content-reader.ts) uses), starts with the first section heading as the document's first node.
- The four section headings are root-level level-2 headings, in order, and the document has no other root-level level-2 heading, before, between or after them.
- Each section holds at least one node with non-blank readable text after its heading: text, inline code or a code block's contents. An empty code block or a bare fence holds no text, and raw HTML, such as an HTML comment, does not count.

A heading that uses the typographic apostrophe (U+2019) in place of `'` matches the required heading.
A heading inside a fenced or indented code block or a block quote is not a root-level heading.
Anything else, such as tutor chatter, a refusal written as text, a partial summary, headings quoted inside a code block or an extra section, makes the reply unusable.
An unusable, failed, timed-out or aborted reply sends a size-triggered compaction to the text request, so that compaction sends two requests.
Idle compaction sends no text request: it ends without a marker, so it sends one request at most.
The text request's own validation is unchanged.

#### Cache Evidence and Misses

Positive cache counts do not prove a full hit.
A provider can read part of a prefix and write the rest, and the reply still reports cache read tokens above zero.
After a cached-prefix reply, the server compares its cache read tokens with the prompt size of the recorded reply: fresh input plus cache read plus cache write.
Below 90% is a miss, and the server logs a warning naming the chat with both numbers.
A valid reply is still saved as the summary; the warning only makes the miss visible in the server log.

#### Usage

A call is a step only when it reports input, output, cache read or cache write tokens above zero, on success or failure.
The marker's usage entry records the cached-prefix request as a step when its reply reports tokens, whatever its stop reason.
A request that throws adds no step, so a call the provider billed without returning usage is not recorded.
The text request's step follows when it ran and reported tokens.
With no step, the marker gets no usage entry.
After the marker is saved, the chat's entry is cleared, because the next conversation request starts from the summary.

A compaction can bill calls and save no marker: the text request fails or returns a blank summary, the text request stops at the output limit, or an idle compaction's prefix reply is unusable, fails or reaches its deadline.
When at least one of its calls reported tokens, the server appends one `compaction-attempt` entry keyed to the saved record's last assistant message.
Its steps are the cached-prefix request, then the text request when that reported tokens.
The text summariser reads the runner's usage callback, which fires before the runner throws on an error reply.
So an error reply with usage, an output-limit stop and a blank summary each keep their usage, and the step is recorded.
When no call reported usage, nothing is recorded.

A cached-prefix reply that another model served is unusable, and its usage is not a step of the marker's entry.
The server records it as a `compaction-attempt` entry of its own, under `<provider>:<responseModel>`.

### Idle Cache Policy

A prompt cache entry expires a fixed time after its last use: five minutes or one hour on Anthropic.
When a learner pauses for longer, the next turn writes the whole context to the cache again at cache-write price.
Two optional behaviours act shortly before expiry while a session is idle.
Both are off by default, and both sit under **Settings → Agent → Context**, below the reasoning estimate switch.

| Setting | Key | Default | Effect |
| --- | --- | --- | --- |
| Keep Prompt Cache Warm While Idle | `cacheWarming.enabled` | Off | Replays the session's last request with a one-token output cap, so the provider refreshes the entry. Each refresh costs a cache read of the context. |
| Keep Warm for (Minutes) | `cacheWarming.windowMinutes` | 30 | Warming stops this many minutes after the last real conversation request. A refresh does not extend the window. Whole minutes from 5 to 120. |
| Compact Before Cache Expires | `compaction.idleCompaction` | Off | Summarises the session on the cached prefix while the entry is alive, so a later cold resume starts from a small context. |
| Idle Compaction Threshold | `compaction.idleThresholdTokens` | 80,000 | Idle compaction runs only when the projected context is above the smaller of this many tokens and the effective compaction threshold. At least 32,000. |

With both on, a session is warmed until the window ends and is then compacted once.
Idle compaction always tries the cached-prefix request, whatever **Reuse Prompt Cache for Compaction Summaries** says.
The sanitiser clamps a stored window to 5 to 120 and rounds it, and floors a stored threshold at 32,000.
The settings PUT rejects values outside those bounds.

Both behaviours read the capture described under [Compaction Summary Requests](#compaction-summary-requests), so they run only on the direct Anthropic Messages route.
[`server/cache-idle.ts`](../src/server/cache-idle.ts) holds one record per chat: its timer and the refresh in flight.
Its timing uses the capture's monotonic clock, so a wall clock change cannot move a timer or extend the warm window.
The warm window runs from the capture's conversation request send time (`requestSentAt`).
A refresh never moves that time, and a turn that settles without sending a request does not restart the window.

#### When the Timer Fires

A turn that ran with all three cache switches off captured nothing, reads no capture at settle and sets no timer; see [The Captured Request](#the-captured-request).
When any other turn settles, the server reads the chat's capture.
Otherwise the server sets one timer at Pi's refresh moment (`getCacheWarmingDelayMs`): 90% of the cache lifetime after the capture's last send, at least ten seconds before expiry.
That is 270 seconds for a five-minute entry and 54 minutes for a one-hour entry.
With no capture, or when that moment has already passed, it sets no timer.
While a turn runs for the chat or the server drains for shutdown, settling schedules nothing.

When a turn's input arrives, the server holds the chat's idle policy until the turn is admitted or the input is refused.
While the chat is held, the policy sends no refresh and starts no idle compaction, so neither runs beside the turn's preflight or its compaction gate.
Two inputs for the same chat each take and release their own hold.
The turn waits for a refresh in flight to settle before the turn-start compaction gate, and leaves the timer in place.
Once the turn is admitted and owns the chat, the server clears the timer, aborts a refresh in flight and waits until that refresh has settled and recorded its usage.
Then it releases the hold, and the turn's first request goes out only after that.
An input refused before admission, such as a stale answer or a second turn for the same chat, releases the hold and leaves the timer in place for the rest of the pause.
Either wait ends 5 seconds after the refresh is aborted, by the cancel or by the refresh's 60-second deadline, even when the refresh has not settled by then.
The server then logs a warning naming the chat, and the turn goes ahead.
A refresh that settles later still records its usage under the message it noted before it was sent, and changes neither the capture nor the timer.
Deleting the session clears the timer and aborts a refresh in flight, and server shutdown clears every timer and aborts every refresh.

When the timer fires, the server first reads the chat's capture and stops when none is alive.
It then reads the settings.
When warming and idle compaction are both off, it stops before the credential lookup, the chat reread and the engine build.
In that case it also deletes the capture when **Reuse Prompt Cache for Compaction Summaries** is off, because nothing else reads it.
It leaves the capture in place while a turn runs or a compaction is in flight, because either may still read it.
Otherwise the server computes the fingerprint of the credential Pi resolves now.
The switches can change during that lookup, so the server tests them again after it, with the same result.
Then each of these stops the policy for the session until the next turn settles:

1. The capture is gone or is not the one the timer was set for.
2. A turn is running, a compaction is in flight or the server drains.
3. No window has the app open, counted as open `/api/events` subscriptions.
4. The conversation no longer resolves, resolves to a model other than the captured one, or its connection does not allow background use.

Immediately before it sends a refresh or starts an idle compaction, the server checks the hold.
No await separates these checks from that send.
When the chat is held, the server sends nothing and checks again 5 seconds later, provided the capture is still alive at that time; otherwise it stops.

#### The Refresh Request

The server reads the settings again and sends a refresh when all of these hold:

- Warming is on.
- The conversation request was sent less than the window ago.
- The engine would apply the resolved retention and the thinking level the captured request used.
- Pi's `isCacheWarmingReplayable` accepts the options the engine would send.
- Pi's `evaluateCacheWarming` has prices for the model at the reply's prompt size: fresh input plus cache read plus cache write.

When those hold but the credential fingerprint differs from the capture's or cannot be computed, the server logs a warning, deletes the capture, sends nothing and stops.
The policy does not use Pi's warm-or-stop estimate of expected savings.

The refresh sends the captured model and context unchanged through the conversation engine, with Pi's `getCacheWarmingRequestOptions`: the captured options with `maxTokens: 1`, `disableContinuation: true` and no retries.
The engine adds authentication, the retention preference and reasoning, as it does for the cached-prefix summary request.
Before it sends the refresh, the server notes the saved record's last assistant message.
When the reply reports any input, output, cache read or cache write tokens, the server saves its usage as a `cache-refresh` entry keyed to that message, so a turn that starts meanwhile never takes the refresh's cost.
Session stats counts these entries under **Cache refreshes**.

A refresh succeeds when its reply stops with neither `error` nor `aborted`, the requested model served it, and its cache read tokens are at least 90% of the captured reply's prompt size: fresh input plus cache read plus cache write.
Positive cache reads alone do not prove a full hit, because a provider can read part of the prefix and write the rest.
On success the capture's last send times move to the refresh's, its expiry moves to the new send time plus the same lifetime, and the next timer is set from the refresh.
Any other outcome is a miss: the provider wrote some or all of the context to the cache again at full price, another model served the request, or the request failed.
On a miss the server logs a warning naming the chat, with both numbers when the reply finished, deletes the capture and stops, and no idle compaction follows.
A reply whose `responseModel` differs from the requested model id records its usage under `<provider>:<responseModel>`.
A refresh that a new turn aborts records its usage when it reported any, and stops without a warning.
A refresh has its own 60-second deadline.
When it has not settled by then, the server aborts it and treats it as a miss: it logs a warning naming the chat, deletes the capture and stops.
Usage the aborted request reports is still recorded.

A refresh acts only on the capture it replayed.
When a newer conversation request has replaced that capture, the refresh neither extends nor deletes the newer one and schedules nothing.

#### Idle Compaction

When a refresh condition fails and idle compaction is on, the server compacts once if the projected context is above the smaller of the idle threshold and the effective compaction threshold.
The estimate is the one the settle kick uses.
The compaction uses the settle kick's dependencies with that smaller trigger and `requirePrefix` set.
With `requirePrefix`, compaction summarises only on the cached-prefix request, which runs when conditions 1 to 11 above hold.
Otherwise nothing is summarised, no compaction status is announced and the record is unchanged.
Idle compaction never sends the text request, so it sends one request at most.
When the server starts draining for shutdown before the request is sent, idle compaction sends nothing and saves no marker.
An unusable, failed, timed-out or aborted prefix reply ends the compaction without a marker, and its reported usage becomes a `compaction-attempt` entry.
Idle compaction joins the in-flight registry the settle kick uses, so the next turn-start gate waits for it.
Nothing is scheduled after it.

#### Limits

Nothing here guarantees a cache hit.
A provider can evict an entry early or send a request to another server, and the refresh or the summary request then misses at cache-write price.
Warming spends money while the learner is away.
Each refresh costs a cache read of the context plus one output token.
The warm window caps that spending.
A miss ends the chain of refreshes until the next turn settles.
Warming also stops at the first check after the last app window closes.
Idle compaction spends one summary request on a session that may never resume.

For example, take a 30-minute warm window.
On five-minute retention, the checks fall 4.5, 9, 13.5, 18, 22.5 and 27 minutes after the conversation request, so a pause that outlasts the window costs 6 refreshes.
The check at 31.5 minutes is past the window and sends nothing.
On one-hour retention, the first check falls at 54 minutes, past the window, so the pause costs no refresh.

### Optional reasoning-aware estimates (OpenAI Responses only)

Under **Settings → Agent → Context**, immediately below the compaction threshold,
**Include Reasoning in Token Estimates (OpenAI Responses Only)** enables a
reasoning-aware extension to the native heuristic. It defaults **off**, including
for existing settings without `compaction.includeReasoning`. Changes apply to
future compaction checks, not a compaction already in progress, and do not recut
existing summaries.

The readable-content heuristic can substantially undercount a retained tail
containing opaque reasoning, even when provider usage correctly triggers
compaction. With the option on, saved response-level output usage supplies a
**floor** on the readable-content estimate for assistant responses that:

- use `openai-responses` and match the selected model's API, provider, and model ID;
- contain at least one thinking block with a nonempty `thinkingSignature`, even
  when readable thinking is empty;
- have valid positive safe-integer output usage and are not errored or aborted.

Output usage already includes reasoning: it is charged **once per response**, not
per thinking block, and is not added to the readable estimate. The estimator
never converts ciphertext length to tokens or uses context-wide input/total
usage as a per-message size. Other models, APIs (including OpenRouter's Chat
Completions route), unsigned messages, and unusable output readings retain the
original heuristic.

The option affects retained-tail cutoff selection and next-request estimates in
both the turn-start gate and background settle check, including the fallback
immediately after compaction invalidates the previous provider-usage anchor.
Provider-reported usage anchors otherwise remain unchanged. Saved output usage
is a replay-size proxy, not an exact measurement of the next request: neither
mode guarantees a measured 20k tail. The threshold, recent-tail budget, and
assistant/tool/question boundary rules are unchanged.

This option does **not** add thinking text to the summarizer's input, strip
signatures, rewrite saved history, or change the conversation meter. Regression
coverage: [reasoning accounting](../tests/compaction-reasoning.test.ts),
[both service entrypoints and an identical-snapshot on/off comparison](../tests/compaction-service.test.ts),
[settings persistence/defaults](../tests/settings-store.test.ts), and
[Settings toggle](../tests/render-settings.test.tsx). The comparison uses a fixed
synthetic summary and saved usage; it does not measure real provider input.

### Implementation references

Implementation: [`server/compaction.ts`](../src/server/compaction.ts), [`server/last-request.ts`](../src/server/last-request.ts), [`server/cache-idle.ts`](../src/server/cache-idle.ts), [`context-usage.ts`](../src/core/context-usage.ts), [`server/pricing.ts`](../src/server/pricing.ts). Regressions: `cache-idle`, `compaction-native-parity`, `compaction-prefix`, `context-usage`, `pricing-native-parity`, `subscription-usage`, and `session-cache-hit-rate` under `tests/`, plus CLI/custom-provider suites.

## Upstream attribution

The cutoff/estimator port adapts MIT-licensed code from
`@earendil-works/pi-coding-agent` 1.4.0, author Mario Zechner (published package
metadata). The inspected `dist/core/compaction/compaction.js` SHA-256 is
`f51e78ef1da66b5803fc91e185f07b968f8f989ab9326b7744958416aad3f6f6`.

MIT License

Copyright (c) Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
