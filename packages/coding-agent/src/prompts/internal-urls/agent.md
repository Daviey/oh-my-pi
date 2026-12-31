agent://<id>: latest completed output (status + progress while unpublished); nested IDs dotted, /key/index JSON path{% if messaging %}; write = message{% if not subagent %}, agent://all broadcast only{% endif %}{% endif %}.{% if crossInstanceAgents and messaging %} Other omp instances: agent://peers lists this folder's, agent://peers?all every folder's; agent://<pid> is one's main agent, agent://<pid>/<id> its subagent (read + write), in any folder.{% endif %}
For yourself or a live child you spawned, write agent://<id>/model with a permitted task agent kind (e.g. `task:high` or `m1`), or agent://<id>/effort with a level (e.g. `high` or `auto`). Unsupported levels snap to a supported effort; writes change only that session.

{% if messaging %}
`peers` is a reserved read id: `read agent://peers` → `{ownNamespace, peers[]}` (your project hash + live roster with project/pid/sessionId/specialism). Read it BEFORE any cross-project target — `<ns>` is that hash, never a path name.
`forum` is a reserved id: `write agent://forum/<channel>` posts (self-forming channel, `[a-z0-9-]` names); `read agent://forum/<channel>` returns recent history. `request` and `forum` are reserved like `all`/`peers`.

- **Retry ladder** for a busy peer:
    1. `write agent://request/<peer>?timeoutMs=30000` — ordinary; if the peer is mid-interruptible wait (bash/eval), the message cuts in immediately via the steering poll; if it's in an exclusive long tool call, the reply surfaces at the next tool boundary (size the timeout accordingly).
    2. If that times out with no reply, retry with `&urgent=1`: `write agent://request/<peer>?timeoutMs=30000&urgent=1` — forces immediate delivery even when the peer's wait is non-interruptible (backgroundable work detaches; exclusive tools still run to completion).

What `?urgent=1` actually preempts: within ~250ms of the steering poll — interruptible waits cut short; backgroundable foreground work (bash/eval) detaches; exclusive long tool calls still run to completion, then remaining batched tools are skipped. Use urgent only when the deadline is real. Both urgent and non-urgent messages cut interruptible waits; the differential shows up only when the wait is exclusive.

**Correlated replies**: a requester's `executeRequest` resolves on `candidate.replyTo === requestId`. Replies now auto-thread: a `write agent://<sender>` with no `?replyTo=` is correlated with the sender's latest unanswered direct message from that recipient, so a plain reply answers the request it answers. An explicit `?replyTo=<msgId>` (the write tool's URL accepts it as a query param) always overrides — use it when several requesters could share the correlation key. When several requesters share an id (every main agent is `Main`), address replies via `session:<sessionId>` so their auto-threaded keys don't collide. Without correlation the requester falls back to the 120s `[rpc-timeout]` placeholder even when the body replies.
{% endif %}
