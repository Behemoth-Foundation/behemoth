# Behemoth env syntax

Behemoth's **Environment Manager** edits a site's `.env` only when the site's
`.env.example` is written in this syntax. It's ordinary `.env` text. Every
other tool keeps reading the file as before. Comments above each setting
describe it with **decorators**, in the style of the open
[@env-spec](https://varlock.dev/env-spec) format. Behemoth supports a small,
strict subset of it.

## The first line

```dotenv
# @behemoth-env 1
```

It must be the first non-empty line. A `.env.example` without it is shown as
"not supported", and its `.env` can't be edited in Behemoth.

## A setting

```dotenv
# --- Database ---
# Where the app keeps its data.
# @type=url @required @sensitive
# @danger="A wrong value stops the app from starting."
MONGODB_URI=mongodb://127.0.0.1:27017/shop
```

| Line | Meaning |
| --- | --- |
| `# --- Name ---` | Starts a **section** (the Environment Manager's sidebar). |
| `# text` | **Description** of the next setting (several lines are joined). |
| `# @… @…` | **Decorators** for the next setting (one or more per line, several lines allowed). |
| `KEY=value` | The setting. Its value is the **example / default** shown in the window. |
| `KEY=value  # note` | A short note shown under the setting. |
| a blank line | Ends a comment block that doesn't belong to a setting. |

## Decorators

| Decorator | Meaning |
| --- | --- |
| `@type=string` | Any single-line text (the default). |
| `@type=number` | A number, e.g. `30` or `2.5`. |
| `@type=boolean` | `true` or `false`, shown as a switch. |
| `@type=port` | A port number, 1–65535. |
| `@type=url` | A full address with a scheme, e.g. `https://…`, `mongodb://…`. |
| `@type=email` | An email address. |
| `@type=enum(a,b,c)` | One of the listed choices, shown as a drop-down. |
| `@sensitive` | A secret. It's hidden in the window, and revealing it needs a fresh 2FA code. |
| `@required` | It can't be saved empty. |
| `@danger="text"` | A warning shown before the setting is changed. |
| `@example=value` | An example, when the line's own value is a default that differs. |
| `@docs=https://…` | A link to more documentation. |

Anything else, such as an unknown decorator, a bad `@type`, or an example
value that doesn't fit its type, is listed as a **problem** with its line
number. Behemoth never guesses. Settings without problems stay editable.

## Notes

- Values are single-line, as in the rest of the `.env` world. Quotes work as
  in dotenv.
- Settings that are in the live `.env` but **not** in the example are shown
  in a "Not in .env.example" section as plain text. They're hidden only when
  the name looks like a secret (`…_SECRET`, `…_TOKEN`, `…_PASSWORD`, …).
- When the Environment Manager saves a site's `.env`, it backs the old file
  up first (History → Restore). It doesn't restart the site yet: restarts
  come with the Behemoth agent. Restart it yourself, for example from the
  Services app.
