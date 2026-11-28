# Context, caching, and costs

Click the context/cost row beneath the composer to open **Session stats**. The context measurement, cache-hit rate, and dollar estimate answer different questions; none is a provider invoice or a guarantee about the next request.

## Conversation meter

The numerator is the latest qualifying completed conversation response's native Pi **input + output + cache read + cache write** tokens. Reasoning is already included in output. Partial updates, errors, aborts, invalid counts, and all-zero usage do not replace the last measurement. Summarizer usage never supplies this meter.

The denominator follows the selected model's catalog limit. Custom models use their pinned/reported/fallback budget. Claude Code instead uses a valid CLI-reported effective budget for this session's matching model, which may be lower because of CLI auto-compaction. Missing limits remain unknown, not invented.

Changing models keeps the numerator but does not borrow another model's CLI budget. Successful compaction invalidates earlier measurements: `? / maximum` remains until a new qualifying response; CLI budget metadata is invalidated too.

### Observed cache-hit rate

Expanded Session stats shows **Cache hit rate** only after positive cache reads are recorded and inputs are valid. It is a session-wide, prompt-token-weighted ratio, not an average of per-call percentages:

```text
sum(cache read) / sum(fresh input + cache read + cache write)
```

Output is excluded; one-hour writes are a subset of writes and are not counted twice. Missing cache counts mean no recorded reuse, not proven misses. This describes observed usage, not cache warmth, future hits, savings, or retention duration. See [`sessionCacheHitRate`](../src/core/prices.ts).

### Cold Cache Turns and Cache Refreshes

Expanded Session stats shows three further rows below **Cache hit rate**. The server derives them from the turn log in [`sessionCost`](../src/core/prices.ts). Each row has its own visibility rule, so each can appear without the cache hit rate row and the cache hit rate row can appear without them.

The fold reads the log in order and sorts it into three kinds of entry. A refresh entry has `kind: "cache-refresh"` and records one call that replays the session's last request to keep the provider's prompt cache alive. A compaction entry belongs to a compaction marker. Every other entry is a real turn.

**Cold cache turns** reads `cold of eligible`. A real turn is eligible when all of the following hold:

- It is not the first real turn.
- It uses the same model as the previous real turn.
- No compaction entry sits between the previous real turn and it.
- Its first call reports fresh input, cache reads and cache writes as valid counts.
- An earlier real turn recorded a finite cache read or cache write above zero. Cache activity in a compaction or refresh entry does not count.

An eligible turn is cold when its first call read nothing from the cache. Refresh entries between two real turns do not affect eligibility. The row appears once a session has an eligible turn.

**Extra cost** estimates what the cold turns cost beyond a warm start. For each cold turn, the shared prompt is the smaller of the previous real turn's last request and this turn's first request, each counted as fresh input plus cache reads plus cache writes. The fold reprices the first call as if the shared prompt had been read from the cache. Those tokens come out of cache writes first and then out of fresh input, and the one-hour write share shrinks in proportion. The extra cost is the actual price minus that price, and never below zero. The row appears when at least one cold turn exists and every cold turn could be priced.

A cold turn stays counted but has no extra cost in any of these cases, and the row is then hidden:

- The previous real turn has no calls.
- The previous real turn's last request is missing its fresh input, cache read or cache write count. A missing count is unknown, not zero.
- A count used in the calculation is not a whole number. This covers the three counts of the previous request and the fresh input, cache read, cache write and one-hour write counts of the cold first call. With whole numbers the repriced call has exactly the same prompt total as the actual call, so both prices use the same rate tier.
- Neither the ordinary pricer nor the API-rate pricer can price both versions of the first call.

Subscription and CLI models have no API dollar estimate. For this row only, the fold prices them at the same model id under the API provider: ChatGPT as OpenAI, Claude Code as Anthropic and Grok as xAI. The row then reads `at API rates`. GitHub Copilot and custom providers have no such mapping. A mapped id that is missing from the catalogue stays unpriced. This estimate does not change the session total, the unpriced count or the subscription labels.

Claude Code records short names such as `opus`, `sonnet`, `haiku` and `fable`. When the recorded name is not an Anthropic catalogue id, the fold reads it as a family name and uses the newest Anthropic catalogue model of that family. Only ids shaped `claude-<family>-<major>` or `claude-<family>-<major>-<minor>` count, so dated ids are skipped, and a missing minor version counts as 0. The highest major and minor pair wins. A family with no matching id stays unpriced. The CLI may run an older model than the newest one in the catalogue, so this estimate can be wrong.

**Cache refreshes** reads the number of refresh entries and, when all are priced, their summed cost. Priced refresh entries add to the session total, and the total shows dollars when at least one real turn or one refresh entry is priced. They do not count as turns, as unpriced turns or as subscription usage, and they are left out of the cache hit rate, the context meter and the Turns list.

**Cold cache turns** and **Cache refreshes** report recorded usage. **Extra cost** is a counterfactual estimate, not a recorded charge. On subscription and CLI turns it uses API rates although no API charge was recorded. A cold first call can have causes other than cache expiry, such as a changed system prompt or tool list, or a request routed to another provider server. The extra cost assumes the whole shared prompt was reusable, so it can overstate what a warm cache would have saved.

## Prompt-cache retention

Under **Settings → Agent → Models → Show advanced settings**, each Strong/Cheap/Vision slot has a **Cache** dropdown. Hiding advanced settings does not reset it.

| Choice | Request behavior |
| --- | --- |
| Pi default | Leave `cacheRetention` unset, preserving Pi behavior, including `PI_CACHE_RETENTION=long` where honored. |
| Don’t request caching | Pass Pi's `none` preference; providers may still cache automatically. |
| Short retention | Pass Pi's `short` preference. |
| Long retention | Pass Pi's `long` preference; cache writes may cost more. |

These are **provider-dependent preferences**, not fixed-duration or cache-hit promises. Some adapters ignore them, subscription transports may omit them, and custom endpoints may reject unsupported parameters. LearnHarness does not retry with a different preference.

Sessions inherit Strong's retention preference while keeping their own model choices. Background roles inherit their assigned slot's preference, even with a model override. A compaction summary sent on the conversation's cached prefix uses the conversation preference. A compaction summary sent as text uses `none`; see [Compaction Summary Requests](#compaction-summary-requests). Changes apply at the next model request, including an existing loop, without altering an in-flight call or issuing warm-up calls. Explicit choices override Pi's retention environment preference; Pi default removes the explicit choice.

For supported Anthropic routes, Short/Long map to five minutes/one hour, with cache writes costing 1.25×/2× ordinary input; reads use discounted cache-read pricing. Longer retention can help across pauses but cost more for a single call or short job. Other providers differ. Consult [Anthropic caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) and [OpenAI caching](https://developers.openai.com/api/docs/guides/prompt-caching) for current mappings/prices.

## Spending

The server uses Pi AI's catalog and public `calculateCost`; the browser receives derived estimates, not a separate rate table. Catalog updates can reprice history without mutating saved usage.

| Route | Meaning |
| --- | --- |
| API providers | Dollar estimates when catalog model and required usage detail are available. |
| Built-in subscription connections | Labelled plan usage through explicit logical provider IDs, not API dollars. |
| [Claude Code](claude-code.md) | CLI tokens retained; dollar costs unpriced. CLI result-line dollar totals are not imported; routing/billing belongs to the CLI. |
| [Custom/local endpoints](custom-providers.md) | Tokens retained; unknown/unpriced costs, not $0. No rate editor. |

Mixed sessions sum known API estimates and retain subscription/CLI labels. Unpriced turns remain unpriced, not free. Summarizer spending counts under the same rules but does not populate the conversation meter.

Saved input counts are Pi-normalized **fresh input**, disjoint from cache buckets; do not subtract cached reads again. Old records missing a cache-write retention split, or tier-priced multi-call jobs missing per-call detail, stay unpriced where that detail could change the result. They are not reconstructed from aggregates. Flat-rate historical jobs can remain priceable with sufficient counts.

## Compaction and maintainer references

Compaction summarizes older context for future requests; original messages remain stored. The next-request estimate is separate from the displayed last-call measurement: it anchors on reported usage, estimates later messages, and falls back to active-transcript/system-prompt heuristics. The trigger is the smaller of the configured threshold and catalog window minus reserve. Unknown catalog windows use the configured threshold alone; CLI display metadata does not change that trigger.

[`src/core/compaction.ts`](../src/core/compaction.ts) ports cutoff selection and default sizing heuristics from **@earendil-works/pi-coding-agent 1.4.0**, without a coding-agent dependency. It walks backward to an approximate **20,000-token retained tail**, selecting a valid user/assistant boundary and preserving preceding calls when trailing results require them. Text/thinking/tool names/arguments use characters ÷ 4; images get a fixed 1,200-token allowance. Whole messages can overshoot; this is not an exact size guarantee, and encrypted signatures are not measured or stripped.

LearnHarness retains its own educational summary prompt, plan continuity, scheduling, authorization, and persistence. A cut dropping no history does not summarize. Requests include the latest summary once, then the retained transcript; later summaries receive the prior summary once plus newly superseded material. Unresolved cutoffs retain the existing full-history fallback. Output-limit (`length`) summaries fail rather than checkpointing incomplete output.

### Compaction Summary Requests

The session's conversation model writes the summary in one of two ways.
The cut, the kept tail, the marker and its position are the same for both.
The cached-prefix request repeats the conversation's last request, followed by the messages saved since it and one final user message holding the summary instruction.
On a warm cache the provider bills that prefix as a cache read.
On a miss the provider bills the whole context as a cache write, which costs more than the text request, so LearnHarness sends the cached-prefix request only when the conditions below hold.

[`server/last-request.ts`](../src/server/last-request.ts) keeps at most one request per chat: the latest one the teaching agent sent.
Sub-agents, side chats and image preparation are not recorded.
At dispatch it reads the retention and thinking level the conversation engine applies, and asks Pi's `getPromptCacheTtlMs` for the cache lifetime.
With no lifetime (an unknown lifetime, or retention `none`) it keeps nothing for the chat.
Otherwise the request is pending, and nothing can read it.
It becomes readable only when its reply stops with neither `error` nor `aborted` and reports cache read or cache write tokens; any other reply deletes it.
A newer request replaces the chat's entry at once, so an older entry is never readable while a newer request is in flight, and an older reply cannot publish.
An entry expires at its send time plus the cache lifetime.
A read deletes an expired entry, every new request deletes all expired entries, and deleting a session deletes its entry.

The entry keeps only request options that are plain data, change the provider request, and are not supplied by the engine: `sessionId`, `transport`, `thinkingBudgets`, `identity`, `headers`, `metadata`, `maxTokens`, `temperature`, `samplingParams`, `toolChoice` and `disableContinuation`.
The engine supplies authentication, cache retention and reasoning again.
The turn's abort signal, API key, callbacks and agent loop hooks are dropped.

The cached-prefix request runs only when all of these hold:

1. A readable entry exists and came from the session's current model.
2. The retention the engine would apply now is the retention the entry's request used.
3. The thinking level the engine would apply now is the level the entry's request used.
4. Pi's `isCacheWarmingReplayable` accepts the options the engine would send, so the thinking budget cannot change the cached prefix.
5. More than 10 seconds of the cache lifetime remain.
6. Pi's `evaluateCacheWarming` has prices for the model.
7. The saved record's last model-facing assistant message is the entry's reply: the same content blocks, tool call IDs, thinking signatures, stop reason, response ID, start time, API, provider and model.
8. After its leading system message, the entry's request equals the saved record's model-facing projection before that reply, message for message, including content, tool IDs, signatures and image data.
9. The projected messages from that reply onward, plus the instruction, hold at most 12 content blocks. Anthropic looks back about 20 block positions from a cache breakpoint for an earlier entry, and the request moves the breakpoint from the end of the recorded request to the instruction.

When any condition fails, the text request runs.
It serialises the span as labelled text with the summary prompt above and sends it as a one-shot request with `cacheRetention: "none"`, because nothing reads that prompt again.

Sending the cached-prefix request deletes the chat's entry, whatever the outcome, so a failed attempt is never sent again.
The request goes through the conversation engine, so it carries the shared writing guidance, the conversation's retention preference and its reasoning.
LearnHarness never executes a tool from the reply.

A cached-prefix reply is usable only when its stop reason is not `error`, `aborted` or `length`, it has no tool call, and its text holds the four section headings of the summary prompt in order, each on its own line and followed by content before the next heading or the end.
Anything else, such as tutor chatter, a refusal written as text or a partial summary, falls back to the text request.

The marker's usage entry records the cached-prefix request as a step when its reply reports any input, output, cache read or cache write tokens, whatever its stop reason.
A request that throws adds no step, so a call the provider billed without returning usage is not recorded.
The text request's step follows when it ran.
When no marker is saved, no usage is recorded.
A cached-prefix reply that reports no cache read tokens logs a warning naming the chat, so a cache miss is visible in the server log.
After the marker is saved, the chat's entry is cleared, because the next conversation request starts from the summary.

### Optional reasoning-aware estimates (OpenAI Responses only)

Under **Settings → Agent → Context**, immediately below the compaction threshold,
**Include reasoning in token estimates (OpenAI Responses only)** enables a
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

Implementation: [`server/compaction.ts`](../src/server/compaction.ts), [`server/last-request.ts`](../src/server/last-request.ts), [`context-usage.ts`](../src/core/context-usage.ts), [`server/pricing.ts`](../src/server/pricing.ts). Regressions: `compaction-native-parity`, `compaction-prefix`, `context-usage`, `pricing-native-parity`, `subscription-usage`, and `session-cache-hit-rate` under `tests/`, plus CLI/custom-provider suites.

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
