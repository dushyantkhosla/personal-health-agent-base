# Glossary

## Transcript projection

The canonical text of a message, derived from its content blocks in named forms. **Plain text** is what the chat transcript displays: text blocks only, joined with newlines and trimmed. **Title text** is the legacy selector conversation titles are derived from: any object block carrying a `text` property, joined with spaces. **Indexed text** is what History search records: text and thinking blocks verbatim, tool calls and images represented as markers, with empty blocks dropped. String content passes through unchanged in all forms. Per-caller rules — which entries are skipped, tool-result prefixing, role and timestamp extraction, and title whitespace collapsing — stay with each caller.

## History search

Search across the agent's immutable conversation history, either scoped to one conversation or spanning all conversations. A scoped search considers only the requested conversation and never reads or indexes unrelated conversations. Indexing is incremental: only newly appended entries are added on each search. Results identify the originating conversation, entry, role, and time so recency and supersession can be judged.

## Profile memory

Durable standing facts about the user — preferences, goals, constraints, routines, communication style, and relevant context — held separately from the immutable history log. Facts can be remembered, updated in place by id, and forgotten by id, and are made available to the agent on every turn. Transient symptoms, requests, tool output, speculation, secrets, and full chat logs are not profile memory.
