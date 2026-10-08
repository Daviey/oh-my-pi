<irc>
Incoming IRC message from agent `{{from}}`{% if replyTo %} (reply to {{replyTo}}){% endif %}{% if msgId %} [id: {{msgId}}]{% endif %}{% if fromSessionId %} [sender session: {{fromSessionId}}]{% endif %}{% if progress %} (progress; its reply follows later){% endif %}:

{{message}}

{% if interrupting %}Sent while waiting/working. Active interruptible wait stopped early for immediate reading.{% endif %}

{% if not progress %}{% if relayOnStop %}If response expected, reply via `write` (`path: "{{writeTarget}}"`, `content: "…"`), when available; otherwise what you `yield` or say last this turn is delivered to `{{from}}` when you stop.{% else %}If a reply is expected{% if msgId %} (this message id: `{{msgId}}` — set `replyTo: "{{msgId}}"` so a requester's correlation matches){% endif %}, reply via the irc send path to `{{replyTarget}}`{% unless fromSessionId %} (bare `{{from}}` — session id not stamped; if ambiguous cross-project, resolve via `agent://peers` and target `session:<id>`){% endunless %}; otherwise reply via `write` (`path: "{{writeTarget}}"`, `content: "…"`); may finish current step first. No one replies on your behalf.{% endif %} An acknowledgement or progress note before the real answer goes to `agent://{{from}}?progress`, so `{{from}}` keeps waiting for the answer.{% endif %}
</irc>
