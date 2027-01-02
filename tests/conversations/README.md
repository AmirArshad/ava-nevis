# Recorded conversations

What the window asks and what it is told, step by step. Every owner of these requests has to pass them: `src/main.js` as Electron answers the page, the helper of the new window, and later the Rust code. `tests/js/conversations.test.js` runs the first two.

A file starts with an empty profile. `recordings` names fixtures that are copied into its library before the app starts. A step is `{ "call", "args" }` and one of:

- `"value"`: the answer. In it `"*"` is any text or number, and `{ "has": { … } }` names only some fields of an object.
- `"missing": true`: the request succeeds and gives nothing, which is not the same as `null`.
- `"until"`: asks again until the answer fits, for work that goes on by itself, such as the failing transcription of a found recording.
- `"error"`: the text of the refusal.

`"keep": { "$id": ["0", "id"] }` keeps a part of the answer. `"$id"` stands for it in later arguments and answers.
